"""
Watches psycopg 3, and holds what `psycopg2_` needs too: all that belongs to Postgres and not to one driver.

The methods of the library are changed in place, mostly inner ones that a sync and an async connection share. The app's call goes through them once, with
the arguments of the app, and everything the tool does around it stands in `quietly`. Of a result the tool sees the values that go to the app's row factory.
"""
import json
import os
import re
import sys
from collections import deque
from collections.abc import Callable, Sequence
from datetime import date, datetime, timezone
from decimal import Decimal
from functools import cache, lru_cache, partial, wraps
from hashlib import sha256
from selectors import EVENT_READ, EVENT_WRITE, DefaultSelector
from socket import SHUT_RDWR, socket
from threading import RLock
from time import monotonic
from types import ModuleType, NoneType
from typing import Any, NamedTuple
from uuid import UUID
from weakref import ref
from zoneinfo import ZoneInfo

from . import asking
from .context import tick
from .guard import is_on, quietly
from .link import announce
from .site import place_now
from .sqltext import UNKNOWN, for_collector
from .statement import MAX_ROWS, Sets, Session, Statement, begun, ended
from .values import DEEPEST, MAX_TEXT, SAFE, packed

CONNECT = 4.0                                                # s for a connection of the tool's own
LIMIT = 1.8                                                  # s for one question. `asking` gives up after 2, and our connection must not be held longer
AGAIN = 60.0                                                 # s until a connection looks again whether its database is still known
LONGEST = 20_000                                             # characters of a text that is remembered
IDLE, ACTIVE, OPEN, BROKEN, GONE = range(5)                  # the transaction of a connection, in the numbers of libpq


# ---- What the texts of queries say, as in pg.ts and search-path.ts

class Word(NamedTuple):
    state: str                                               # as in a `tx` event, 'begin', or 'unknown': it ends the transaction, and nobody is told how
    savepoint: str | None = None
    chain: bool = False                                      # the next transaction begins at once


class _Text(NamedTuple):
    statements: list[str]
    words: list[Word | None]                                 # what each of them does to the transaction
    moves: bool                                              # it may change the search path
    changes: bool                                            # it may change the tables
    hides: bool                                              # a value that the driver puts into it would stand in quotes or in a comment, and can end them


_START = r'(?:\s|--[^\n]*\n)*+'
_MARK = re.compile(rf'{_START}(savepoint|(?:rollback\s+(?:(?:work|transaction)\s+)?to|release)(?:\s+savepoint)?)\s+("(?:[^"]|"")+"|[^\s;]+)', re.I)
_NAME = re.compile(r'(?:[^\W\d]|[^\x00-\x7f])(?:[\w$]|[^\x00-\x7f])*')
_SMALL = {letter: letter + 32 for letter in range(ord('A'), ord('Z') + 1)}
_BLOCK = re.compile(rf'{_START}(begin|start\s+transaction|commit|end|rollback|abort|prepare\s+transaction)\b(?!\s+prepared\b)', re.I)
_CHAIN = re.compile(r'\band\s+chain\b', re.I)
_EDGE = re.compile(r'\b(?:begin|start|commit|end|rollback|abort|prepare|savepoint|release)\b', re.I)
_MAY_SAVE = re.compile(r'\b(?:commit|end|prepare)\b', re.I)
_CHANGES = re.compile(rf'{_START}(?:create|alter|drop)\b', re.I)
# What a text that changes the search path has in it, in small letters and with single spaces. No pattern: it would take ten times as long, and a text can be
# large and never come again, if the driver has put a value into it.
_MOVES = ('search_path', 'set_config', 'set schema', 'set local schema', 'set session schema', 'reset all', 'discard all')
# What a `;` can be hidden in, and what hides one: parentheses, and the body of a function in SQL with `begin atomic`, `case` and `end`.
_PIECE = re.compile(r"""(?<![\w$])e'(?:[^'\\]++|\\[\s\S]|'')*+'|'(?:[^']++|'')*+'|"(?:[^"]++|"")*+"|(?<![\w$])(\$(?:[^\W\d]\w*)?\$)[\s\S]*?\1|--[^\n]*|/\*"""
                    r"""|(?<![\w$])(?:begin|case|end)(?![\w$])|[;()]""", re.I)
_COMMENT = re.compile(r'/\*|\*/')
# Only what a parameter can be hidden in. Each part begins with a sign and not with a condition: a long text without them is passed over in no time.
_QUOTED = re.compile(r"""'(?:(?<=[eE]')(?<![\w$][eE]')(?:[^'\\]++|\\[\s\S]|'')*+|(?:[^']++|'')*+)'|"(?:[^"]++|"")*+"|\$(?<![\w$]\$)((?:[^\W\d]\w*)?\$)[\s\S]*?\$\1|--[^\n]*|/\*""")
_PLACE = re.compile(r'(?<!%)(?:%%)*+%(?!%)')                   # of a parameter
_MAKES = re.compile(r'\s*create\s+(?:or\s+replace\s+)?(?:function|procedure)\b', re.I)


def _name_of(written):
    """The name of a savepoint as Postgres keeps it. None: nobody knows, because of a parameter in it or an escape, or because it depends on the letters of the database."""
    if written[0] == '"':
        name = written[1:-1].replace('""', '"')
    else:
        name = written.translate(_SMALL)
        if not _NAME.fullmatch(written) or not name.isascii() and name != name.lower():
            return None
    return name if len(name.encode('utf-8', 'replace')) <= 63 else name[:63] if name.isascii() else None


def _word_of(statement):
    mark = _MARK.match(statement)
    if mark:
        how, name = mark[1].lower(), _name_of(mark[2])
        return Word('unknown') if name is None else Word('savepoint' if how[0] == 's' else 'release' if how[:2] == 're' else 'rollback-to', name)
    block = _BLOCK.match(statement)
    if not block:
        return None
    first = block[1][0].lower()
    return Word('begin' if first in 'bs' else 'commit' if first in 'ce' else 'unknown' if first == 'p' else 'rollback', None, bool(_CHAIN.search(statement)))


def statements_of(text: str) -> list[str]:
    return _split(text) if ';' in text.rstrip('; \n') or '/*' in text or '--' in text else [text]


def _pieces(text, pattern):
    """All that a pattern finds, with what stands in front of it. A comment comes whole."""
    at = 0
    while found := pattern.search(text, at):
        before, at = text[at:found.start()], found.end()
        if found[0] == '/*':
            depth = 1
            while depth and (other := _COMMENT.search(text, at)):                            # one can stand in another
                depth, at = depth + 1 if other[0] == '/*' else depth - 1, other.end()
            at = len(text) if depth else at
        yield before, text[found.start():at]
    yield text[at:], ''


def _split(text):
    """Without comments, as Postgres reads them."""
    statements, statement, inside, blocks = [], '', 0, 0
    for before, piece in _pieces(text, _PIECE):
        statement += before
        sign = piece.lower()
        if sign[:2] in ('/*', '--'):
            piece = ' '
        elif sign == '(':
            inside += 1
        elif sign == ')':
            inside -= 1
        elif sign == 'end':
            blocks = max(blocks - 1, 0)
        elif sign == 'case':
            blocks += blocks > 0
        elif sign == 'begin':
            blocks += blocks > 0 or _MAKES.match(statement) is not None
        elif sign == ';' and inside <= 0 and not blocks:
            statements.append(statement)
            statement, piece, inside = '', '', 0
        statement += piece
    statements.append(statement)
    return [one for one in statements if one.strip()] or [text]


def _read(text):
    statements = statements_of(text)
    small = ' '.join(' '.join(statements).lower().split())
    moves = any(words in small for words in _MOVES)
    hides = '%' in text and any(_PLACE.search(piece) for _, piece in _pieces(text, _QUOTED))
    return _Text(statements, [_word_of(one) for one in statements], moves, any(map(_CHANGES.match, statements)), hides)


_remembered = lru_cache(500)(_read)


def look(text: str) -> _Text:
    return (_remembered if len(text) <= LONGEST else _read)(text)

_SET = re.compile(r'\s*set\s+(?:(local|session)\s+)?(?:schema\s|"?search_path"?\s*(?:=|to\b)\s*(default\b)?)', re.I)
_RESET = re.compile(r'\s*(?:reset\s+(?:"?search_path\b|all\b)|discard\s+all\b)', re.I)
_ANY = r'(?:[^()]|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))*?'          # an argument, perhaps with calls in it, one inside another
# The first argument is the name, the third says whether it is only for this transaction. Each may be a parameter.
_SET_CONFIG = re.compile(rf"""\bset_config\s*\(\s*(?:'search_path'|\$(\d+))(?:\s*::\s*\w+)?\s*,(?:{_ANY},\s*(?:'?(\w+)'?|\$(\d+))(?:\s*::\s*\w+)?\s*\))?""", re.I)


def _change_of(statement, params):
    """What one statement, without comments, does to the search path: whether it has one of its own then, and whether only until the transaction ends."""
    if _RESET.match(statement):
        return False, False
    found = _SET.match(statement)
    if found:
        return not found[2], (found[1] or '').lower() == 'local'

    def param(number):
        given = params[int(number) - 1] if 0 < int(number) <= len(params) else ''
        return None if given is UNKNOWN else str(given).lower()
    calls = [one for one in _SET_CONFIG.finditer(statement) if not one[1] or param(one[1]) in ('search_path', None)]     # None: nobody knows, so it may be that one
    return (True, all((param(one[3]) if one[3] else (one[2] or '').lower()) in ('true', 't', 'yes', 'y', 'on', '1') for one in calls)) if calls else None


class SearchPath:
    """Whether a connection has another search path than the one it began with: then the name of a table without its schema tells nothing. As in search-path.ts."""

    def __init__(self):
        self.own = self.kept = self.before = False           # now, after a COMMIT, after a ROLLBACK
        self.savepoints: list[tuple[str | None, bool, bool]] = []                            # name, own, kept: the newest last

    def follow(self, statement: str, params: list) -> None:
        change = _change_of(statement, params)
        if change:
            self.own, is_local = change
            if not is_local:
                self.kept = self.own

    def mark(self, word: Word) -> None:
        names = [name for name, *_ in self.savepoints]
        at = len(names) - 1 - names[::-1].index(word.savepoint) if word.savepoint in names else None
        if word.state == 'savepoint' or (at is None and word.state == 'rollback-to'):
            self.savepoints.append((word.savepoint, self.own, self.kept))
        elif at is not None and word.state == 'release':
            del self.savepoints[at:]
        elif at is not None:
            del self.savepoints[at + 1:]
            _, self.own, self.kept = self.savepoints[at]

    def end(self, is_saved: bool) -> None:
        self.own = self.kept = self.before = self.kept if is_saved else self.before
        self.savepoints = []

    def lose(self, moves: bool) -> None:
        """A text of several statements has failed, and how far it came is not known. Each path may be any of those before, or a new one if the text `moves` it."""
        self.kept = self.kept or moves or self.before or any(kept for _, _, kept in self.savepoints)
        self.own = self.own or self.kept or any(own for _, own, _ in self.savepoints)
        self.before = self.before or self.kept
        self.savepoints = [(name, self.own, self.kept) for name, *_ in self.savepoints]


# ---- A connection of the app

_told: set[str] = set()                                      # the databases that the collector knows of from this process
if hasattr(os, 'register_at_fork'):
    os.register_at_fork(after_in_child=_told.clear)


def name_of(user: str, host: str, port, database: str, options: str) -> str:
    """One name for each database, user and search path that connections begin with. It begins with the language: no Node process has the same one."""
    path = f' #{sha256(options.encode()).hexdigest()[:8]}' if 'search_path' in options.lower() else ''
    return f'python {user}@{host}:{port}/{database}{path}'


class Line(Session):
    """A connection of the app to Postgres. `offer(connection, line)` tells the collector of its database."""

    def __init__(self, db: str, offer: Callable[[Any, 'Line'], None]):
        super().__init__(db)
        self.offer, self.path = offer, SearchPath()
        self.is_changed = False                              # the tables are, in the open transaction
        self.marks: list[tuple[str, str]] = []               # the savepoints of the open transaction, and under which `tx` each was set: the newest last
        self.silent = 0.0                                    # until then nothing is said of its database
        self.owed, self.answered = deque(), 0                # the commands of a pipeline: which answer is theirs, and how many have come
        self.lock = RLock()                                  # for all that follows, and the transaction. It is never held while the app waits for Postgres
        self.edges = self.running = 0                        # calls that can begin or end a transaction: how many there were, and how many are not over
        self.process = os.getpid()

    def hear(self, connection) -> None:
        """Postgres has answered. Only now it is sure that somebody is there."""
        now = monotonic()
        if now < self.silent:
            return
        is_first, self.silent = not self.silent, now + AGAIN
        if self.db not in _told or not asking.knows(self.db):
            _told.add(self.db)
            self.offer(connection, self)
        elif is_first:
            asking.try_again(self.db)


class Call:
    """
    The transaction before a call of the app, for `follow`. Another thread can use the same connection: if one begins or ends a transaction meanwhile, nobody
    knows to which one this call belonged. `may_end`: this call can do that itself. `state_of(connection)` gives the state.
    """

    def __init__(self, line: Line, state_of: Callable[[Any], int], connection, may_end: bool = False, opens: bool = False):
        self.line, self.may_end = line, may_end
        self.opens = opens                                   # all that it runs is one transaction, also if the app has begun none
        with line.lock:
            self.state = state_of(connection)
            self.begin()
            if self.state == IDLE and self.is_alone:
                line.tx, line.marks = None, []               # it was ended by something that is not watched
            if may_end:
                line.running += 1
                line.edges += 1
                self.edges += 1

    def begin(self, own: int = 0) -> None:
        """`own`: how many commands that begin or end a transaction are on their way for this call."""
        self.is_alone, self.edges = not self.line.running, self.line.edges + own

    def is_sure(self, state: int | None) -> bool:
        return self.is_alone and self.edges == self.line.edges and ACTIVE not in (self.state, state)

    def end(self) -> bool:
        """False: it was not counted before."""
        was_counted, self.may_end = self.may_end, False
        self.line.running -= was_counted
        return was_counted

    def give_up(self, is_edge: bool = False) -> None:
        """It was broken off, and Postgres may have run it or not. `is_edge`: it can begin or end a transaction, and was not counted for that."""
        with self.line.lock:
            if self.end() or is_edge:
                self.line.tx = None
                self.line.edges += is_edge


def may_end(text: str) -> bool:
    """Whether a text can begin or end a transaction, by a quick look."""
    return _EDGE.search(text) is not None


class Sent(NamedTuple):
    """A query. `is_native`: the text has `$1` already, and `params` is a list in that order."""
    text: str
    params: Any = None
    is_native: bool = False


_TAGS = {'COMMIT': 'commit', 'BEGIN': 'begin', 'START TRANSACTION': 'begin', 'ROLLBACK': 'rollback', 'SAVEPOINT': 'savepoint', 'RELEASE': 'release',
         'PREPARE TRANSACTION': 'unknown'}


def _step(tag, word):
    """What a statement did to the transaction. `tag`: the answer of Postgres, which counts more than the word that was read in the text."""
    state = _TAGS.get(tag)
    if state is None:
        return None
    if word and (word.state == state or state == 'rollback' and word.state == 'rollback-to'):
        return word
    if state in ('begin', 'commit') or word and word.state == 'commit':                     # the end of a broken transaction takes it back
        return Word(state, None, word.chain if word else False)
    return Word('unknown')                                   # the tag has no name of a savepoint, and says ROLLBACK also for a part


def _steps(words, tags, code, call, state):
    """What each statement did to the transaction. None: nobody knows that."""
    if tags is None:
        if not any(word and word.state != 'begin' for word in words):
            return [None] * len(words)
        if len(words) > 1 or code is None and state in (OPEN, BROKEN):
            return None                                      # how far it came is not known. Without a code it is an error of the app, which can come when Postgres has done all
        if state != IDLE or call.state == IDLE:
            return [None]
        return [Word('rollback')] if code and words[0].state in ('commit', 'rollback', 'unknown') else None
    if type(tags) is not str:
        if len(tags) == len(words):
            return [_step(tag, word) for tag, word in zip(tags, words)]
        return None if any(tag in _TAGS for tag in tags) else [None] * len(words)
    if len(words) == 1:
        return [_step(tags, words[0])]
    # Only the last answer is known. The words count if they lead to where the connection is now.
    steps, is_open = list(words), call.state != IDLE or call.opens
    if call.state == BROKEN and steps[0] and steps[0].state == 'commit':
        steps[0] = steps[0]._replace(state='rollback')
    for step in filter(None, steps):
        is_open = step.chain or step.state not in ('commit', 'rollback', 'unknown')
    last = steps[-1] and steps[-1].state
    return steps if is_open == (state != IDLE) and _TAGS.get(tags) == ('rollback' if last == 'rollback-to' else last) else None


def _is_older(line, step):
    """Keeps the savepoints, and says whether a step goes back to one that was set before this `tx` began: after something of which nobody knows what it did."""
    marks, name = line.marks, step.savepoint
    if name is None:
        line.marks = []
        return False
    if step.state == 'savepoint':
        marks.append((name, line.tx))
        return False
    at = next((i for i in reversed(range(len(marks))) if marks[i][0] == name), None)
    if at is None:
        return False
    is_back = step.state == 'rollback-to'
    del marks[at + is_back:]
    return is_back and marks[at][1] != line.tx


def _go(line, step):
    if step.state == 'unknown':
        line.tx = None
    elif step.state == 'begin':
        begun(line)
    else:
        if step.state not in ('commit', 'rollback'):
            begun(line)
        if _is_older(line, step):                            # all that was told under this `tx` is gone, and the collector does not know the savepoint there
            ended(line, 'rollback')
            begun(line)
        else:
            ended(line, step.state, step.savepoint)
    if step.chain:
        begun(line)


def _apart(line, report):
    """Tells a query under a transaction of its own. Its end is never told, so it is not taken for saved, nor for taken back."""
    line.tx, tx = None, line.tx
    begun(line)
    try:
        report()
    finally:
        line.tx = tx


def follow(call: Call, connection, sent: Sent, tags: list[str] | str | None, code: str | None, state: int | None, report: Callable[[], None]) -> None:
    """
    A call of the app is over. `tags`: what Postgres says that it has run, for each statement, or only for the last one: then it is a text. None: it has failed,
    with this `code` if that came from Postgres. `state`: of the transaction now, None if that cannot be known yet. `report` tells the query itself. It is not
    called for a text that did nothing but begin and end transactions: that is told by `tx` events. Where nobody can know how a transaction has ended, nothing
    is told of its end.
    """
    line, path, has_failed = call.line, call.line.path, tags is None
    text = look(sent.text)
    statements, params = text.statements, []
    if text.moves and sent.params is not None:
        plain, params, _ = (sent.text, sent.params, None) if sent.is_native else for_collector(sent.text, sent.params, None)
        statements = _split(plain)
    with line.lock:
        was_counted, is_sure = call.end(), call.is_sure(state)
        steps = _steps(text.words, tags, code, call, state)
        is_edge = steps is None or any(steps)
        has_broken = has_failed and (call.opens or call.state != IDLE or state != IDLE)     # then the COMMIT of another thread takes everything back
        line.edges += (is_edge or has_broken) and not was_counted
        is_own = path.own
        if steps is None or is_edge and not is_sure:
            path.lose(text.moves)
            is_own = is_own or path.own
        else:
            for statement, step in zip(statements, steps):
                if text.moves and not has_failed:
                    path.follow(statement, params)
                is_own = is_own or path.own
                if step and step.state in ('commit', 'rollback'):
                    path.end(step.state == 'commit')
                elif step and step.state == 'unknown':
                    path.lose(False)
                elif step and step.state != 'begin':
                    path.mark(step)
        line.temporary = {''} if is_own else set()           # an empty name is in every text: `Statement` then says `ownPath`

        if steps is None or not is_sure:
            if has_failed or not all(text.words):
                _apart(line, report)
            if is_edge:
                line.tx = None
        else:
            work = [i for i, step in enumerate(steps) if step is None]
            first = 0 if has_failed else work[0] if work else len(steps)
            for step in steps[:first]:
                _go(line, step)
            if has_failed or work:
                if state in (OPEN, BROKEN) or any(steps[first:]):
                    begun(line)                              # a text of several statements is a transaction too, and becomes a part of the one that begins in it
                # One event cannot say that one of its writes was saved and another was not.
                is_mixed = work and any(step and step.state not in ('begin', 'release') for step in steps[first:work[-1]])
                is_cut_off = has_failed and state == GONE and call.opens and not line.tx    # the first sets of an `executemany` ran, and went with the server
                _apart(line, report) if is_mixed or is_cut_off else report()
            for step in filter(None, steps[first:]):
                _go(line, step)
            if state == GONE and line.tx and not _MAY_SAVE.search(sent.text):
                ended(line, 'rollback')
        if state in (IDLE, GONE) and is_sure:
            line.tx, line.marks = None, []                   # it is over, and nobody knows how
        elif state in (OPEN, BROKEN) and (is_sure or is_edge):
            begun(line)                                      # also after `and chain`
        if not line.tx:
            path.end(not has_failed)
        line.is_changed = line.is_changed or text.changes and not has_failed
    settle(line, connection)


def _is_raw(value):
    """Whether something in a parameter, as `readable` gives it, comes into the text in a way that only the app knows. It may be SQL itself."""
    if value is UNKNOWN:
        return True
    if type(value) not in (list, tuple):
        return False
    kinds = {*map(type, value)}
    return type(UNKNOWN) in kinds or not kinds.isdisjoint((list, tuple)) and any(map(_is_raw, value))


def with_values(sent: Sent | None, ran: Callable[[], Sent | None]) -> Sent | None:
    """
    For `follow`: `sent`, or the text that Postgres got, if a value that the driver itself has put into it can be more than a value: a part of the name of a
    savepoint, or one that ends the quotes or the comment around it, or SQL.
    """
    if sent is None or sent.params is None or sent.is_native or '%' not in sent.text:
        return sent
    text, given = look(sent.text), sent.params
    is_sure = not text.hides and all(word is None or word.state in ('begin', 'commit', 'rollback') for word in text.words)
    return sent if is_sure and not _is_raw([*given.values()] if type(given) is dict else given) else ran() or sent


def settle(line: Line, connection) -> None:
    """Tells of changed tables once they are saved. Before that a connection of the tool would see the old ones."""
    if line.is_changed and not line.tx:
        line.is_changed = False
        line.offer(connection, line)


def passed(line: Line, tags: list[str]) -> None:
    """Postgres has answered statements that are not watched. They can have begun or ended a transaction."""
    steps = [step for step in (_step(tag, None) for tag in tags) if step]
    if steps:
        with line.lock:
            line.edges += 1
            for step in steps:
                _go(line, step)


def closed(call: Call, is_closed: bool) -> None:
    """The app has closed the connection: Postgres takes back what was not saved."""
    line = call.line
    with line.lock:
        call.end()
        if is_closed and line.tx and call.is_sure(None) and call.state in (OPEN, BROKEN):
            ended(line, 'rollback')
        elif is_closed:
            line.tx = None


def forgotten(line: Line, state: int) -> None:
    """The app has let go of a connection that it has not closed. Without the lock: this can come in the middle of everything, and nobody else has the connection."""
    if line.tx and state in (OPEN, BROKEN) and line.process == os.getpid():
        ended(line, 'rollback')


# ---- Values and results

WRAPPERS: dict[type, Callable[[Any], Any]] = {}              # the classes that a driver has for a parameter, and what gives the value in them
JSON = (114, 3802)
_SIMPLE = frozenset((NoneType, str, int, float, bool, Decimal, datetime, date, UUID, bytes))


def _plain(value, outer=()):
    """What `packed` does not know, because it knows no driver. `outer`: the lists and wrappers around it, as one can hold itself."""
    kind = type(value)
    if kind in _SIMPLE:
        return value
    if len(outer) >= DEEPEST or any(value is one for one in outer):
        return UNKNOWN
    for base in (list, tuple):
        if issubclass(kind, base):
            return value if _SIMPLE.issuperset(map(type, base.__iter__(value))) else base([_plain(part, (*outer, value)) for part in base.__iter__(value)])
    inner = next((WRAPPERS[base] for base in kind.__mro__ if base in WRAPPERS), None)       # Django has one of its own
    if inner:
        try:
            return _plain(inner(value), (*outer, value))
        except AttributeError:                               # a class of the app that has not called the one it is derived from
            return UNKNOWN
    if kind.__module__ == 'ipaddress' and kind is getattr(sys.modules['ipaddress'], kind.__name__, None):
        return str(value)
    return value


def ends_of(kind: type) -> Callable[[Any], list]:
    """For a class of ranges: both ends, which is what a page can show of it. `packed` leaves a list out of the history."""
    lower, upper = kind._lower.__get__, kind._upper.__get__
    return lambda value: [lower(value), upper(value)]


def as_json(value):
    """A text in JSON is not the text that the database holds, so it must not look like one."""
    return value if value is None or issubclass(type(value), (dict, list)) else [value]


def readable(params, is_own: Callable[[type], bool]):
    """
    The parameters of the app as they are now, with values that `packed` can read. `is_own`: whether the driver itself writes the values of a class for the
    database. What a class or a function of the app writes can be anything, also the encryption of what the app has given: then nothing of a value is told.
    """
    kind = type(params)
    if issubclass(kind, dict):
        return {name: _parameter(value, is_own) for name, value in dict.items(params)}
    for base in (tuple, list):
        if issubclass(kind, base):
            return [_parameter(value, is_own) for value in base.__iter__(params)]
    return params


def _parameter(value, is_own, depth=0):
    kind = type(value)
    if kind in _SIMPLE:
        return value if value is None or is_own(kind) else UNKNOWN
    if issubclass(kind, tuple):                              # `in %s`: each value in it gets a place of its own
        if depth >= DEEPEST:
            return UNKNOWN
        kinds = {*map(type, tuple.__iter__(value))}
        if not is_own(kind):
            return [*_plain(value)]
        return value if kinds <= _SIMPLE and all(map(is_own, kinds)) else tuple([_parameter(part, is_own, depth + 1) for part in tuple.__iter__(value)])
    told = _plain(value)
    # A list and JSON are only searched for secrets. Nothing of them is kept.
    return told if issubclass(type(told), (dict, list, tuple)) or is_own(kind) else UNKNOWN


def composed(query, sql: ModuleType) -> str | None:
    """The text of a query that the app has put together with `sql` of the driver. None: a value is in it, or a class of the app's own."""
    kind, inner = type(query), getattr(query, '_obj', None) or getattr(query, '_wrapped', None)
    if kind is sql.SQL:
        return inner or ''
    if kind is sql.Identifier:
        return '.'.join('"{}"'.format(part.replace('"', '""')) for part in inner)
    if kind is sql.Placeholder:
        return query.as_string(None)
    if kind is sql.Composed:
        parts = [composed(part, sql) for part in inner or ()]
        return None if None in parts else ''.join(parts)
    return None


def failure_of(error: Exception, base: type, code: str) -> tuple[str | None, str]:
    """
    The code and the message of an error of the driver. `base`: the class of all of them, `code`: where the code is. An error of the app itself, from one of
    its converters, may hold any value of it: only its kind is told.
    """
    kind = type(error)
    if not issubclass(kind, base) or kind.__module__.partition('.')[0] != base.__module__.partition('.')[0]:
        return None, kind.__name__
    code = getattr(error, code, None)
    message = getattr(getattr(error, 'diag', None), 'message_primary', None) if code else None
    return code, message or BaseException.__str__(error).strip()


def _float(value):
    return value if value - value == 0 else packed(value)


def _decimal(value):
    text = str(value)
    return packed(value) if 'E' in text or 'N' in text or 'I' in text else text


def _datetime(value):
    return value.isoformat(' ') if value.tzinfo is None or type(value.tzinfo) in (timezone, ZoneInfo) else packed(value)


# For the types that are in nearly every table: the same as `packed`, and much faster.
_WRITE = {float: _float, Decimal: _decimal, datetime: _datetime, date: date.isoformat, UUID: str}


def _written(column):
    """The values of a column as the collector takes them."""
    kinds = {*map(type, column)}
    kinds.discard(NoneType)
    if not kinds or kinds == {bool}:
        return column
    kind = kinds.pop() if len(kinds) == 1 else None
    if kind is int:
        return [value if value is None or -SAFE <= value <= SAFE else packed(value) for value in column]
    if kind is str:
        return [value if value is None or len(value) <= MAX_TEXT and value.isascii() else packed(value) for value in column]
    write = _WRITE.get(kind) or (lambda value: packed(_plain(value)))
    return [value if value is None else write(value) for value in column]


class Reading(Statement):
    """A query, and the rows of it that the app may still read. The driver has all of them already, so their count is known from the start."""
    __slots__ = ('row_count', 'expected', '_kept', '_ready', '_before')

    def __init__(self, line: Line, sent: Sent, place: tuple, row_count: int | None = None):
        self.row_count, self.expected = row_count, 0
        self._kept, self._ready, self._before = [], frozenset(), []
        super().__init__(line, sent.text, None if sent.is_native else sent.params, place)
        if sent.is_native:
            self._event['params'] = [packed(value) for value in sent.params or ()]

    def expect(self, columns: list[tuple[str, int, int]], count: int) -> bool:
        """`columns`: of each the name, and the ids of table and column. False: there is nothing to read."""
        self.fields([name for name, *_ in columns], [{'tableId': table or 0, 'columnId': column or 0} for _, table, column in columns])
        self.expected = count
        if not count:
            self.done()
        return count > 0

    def ready(self, columns: frozenset[int]) -> None:
        """The values of these columns will come as `packed` gives them. All others are values that nobody can change, and are written when the last one is there."""
        if columns != self._ready:
            self._before, self._kept, self._ready = [*self._before, *self._rows()], [], columns

    def take(self, rows: Sequence[tuple]) -> bool:
        """Rows on their way to the app. False: nothing more of them is told."""
        if self._event is None:
            return False
        room = MAX_ROWS - self.count
        self.count += len(rows)
        self._at = tick()
        if room > 0:
            self._kept += rows[:room]
        if self.count >= self.expected or self.count > MAX_ROWS:
            self.done()
            return False
        return True

    def _rows(self):
        return [list(row) for row in zip(*(column if i in self._ready else _written(column) for i, column in enumerate(zip(*self._kept))))]

    def done(self, row_count=None, new_id=None):
        event = self._event                                  # once: another thread may finish this at any moment
        if event is not None and self.count:
            event['rows'] = [*self._before, *self._rows()]
        super().done(self.row_count)


# ---- Connections of the tool's own

def conninfo(given: dict[str, str | bytes | None], **more) -> bytes:
    """The address and the name that the app uses, for a connection of the tool. It is never sent anywhere else. In bytes: a name can be in letters of another code page."""
    without = ('replication', 'service', 'connect_timeout', 'target_session_attrs', 'load_balance_hosts', 'fallback_application_name')
    given = {**given, **more, 'application_name': 'but-why', 'client_encoding': 'UTF8'}
    texts = {name: value if type(value) is bytes else str(value).encode() for name, value in given.items() if value is not None and name not in without}
    return b' '.join(name.encode() + b"='" + text.replace(b'\\', b'\\\\').replace(b"'", b"\\'") + b"'" for name, text in texts.items() if text)


class Own:
    """A connection of the tool. No call of it waits inside of the driver, so that it ends when it should, also at a pooler that has no server for it."""
    BEGIN = 'begin read only; set local statement_timeout = 1800; set local idle_in_transaction_session_timeout = 1800'

    def socket(self) -> int:
        raise NotImplementedError

    def close(self) -> None:
        raise NotImplementedError

    def stop(self) -> None:
        """
        From another thread, while the connection is open. Not with `cancel` of the driver: that waits for the server, and psycopg stops all threads of the
        app meanwhile.
        """
        same = socket(fileno=self.socket())
        try:
            same.shutdown(SHUT_RDWR)
        finally:
            same.detach()                                    # the driver closes it

    def wait(self, number: int, writes: bool, end: float) -> None:
        with DefaultSelector() as look:
            look.register(number, EVENT_WRITE if writes else EVENT_READ)
            if not look.select(max(0.0, end - monotonic())):
                raise asking.NoAnswer

    def answer(self, text: str, params: list | None, end: float) -> list[list]:
        """The rows that one text gives. Only what the tool itself sends without `params` may hold several statements. An error of Postgres is raised by `refuse`."""
        raise NotImplementedError

    def refuse(self, code: str | None, message: str | None):
        if code == '57014':                                  # its time was up
            raise asking.NoAnswer
        raise asking.Failed(code, message or 'Postgres did not say why')


def ask(own: Own, sql: str, params: list) -> list[list]:
    end = monotonic() + LIMIT
    own.answer(own.BEGIN, None, end)
    try:
        rows = own.answer(sql, params, end)
    except asking.Failed:
        own.answer('rollback', None, end)
        raise
    own.answer('commit', None, end)
    return rows


class _Own(Own):
    """With libpq as psycopg 3 gives it: none of the changed methods is in between."""

    def __init__(self, address: bytes):
        pq, end = _psycopg.pq, monotonic() + CONNECT
        self.connection = connection = pq.PGconn.connect_start(address)
        try:
            while True:
                step = connection.connect_poll()
                if step == pq.PollingStatus.OK:
                    break
                if step == pq.PollingStatus.FAILED:
                    raise _psycopg.OperationalError('no connection')
                self.wait(connection.socket, step == pq.PollingStatus.WRITING, end)
            connection.nonblocking = 1
        except BaseException:
            self.close()
            raise

    def answer(self, text, params, end):
        pq, connection, rows = _psycopg.pq, self.connection, []
        if params is None:
            connection.send_query(text.encode())
        else:                                                # this takes one statement and not more
            connection.send_query_params(text.encode(), [None if value is None else (str(value).lower() if type(value) is bool else str(value)).encode() for value in params])
        while connection.flush():
            self.wait(connection.socket, True, end)
        failure = None
        while True:
            while connection.is_busy():
                self.wait(connection.socket, False, end)
                connection.consume_input()
            result = connection.get_result()
            if result is None:
                break
            if result.status == pq.ExecStatus.FATAL_ERROR:
                failure = [(result.error_field(field) or b'').decode('utf-8', 'replace') or None for field in (pq.DiagnosticField.SQLSTATE, pq.DiagnosticField.MESSAGE_PRIMARY)]
            elif result.status not in (pq.ExecStatus.TUPLES_OK, pq.ExecStatus.COMMAND_OK):
                raise RuntimeError(pq.ExecStatus(result.status).name)                        # COPY: its rows would have to be fetched in another way
            else:
                rows = [[value if value is None else value.decode() for value in (result.get_value(i, j) for j in range(result.nfields))] for i in range(result.ntuples)]
        if failure:
            self.refuse(*failure)
        return rows

    def socket(self):
        return self.connection.socket

    def close(self):
        self.connection.finish()


# ---- psycopg 3

_psycopg: ModuleType | None = None
_Raw: type | None = None                                     # of the cursors that take `$1`
_Transformer: type | None = None                             # calls the converters
_native: Any = None                                          # the converters before the app could change them
_formats: tuple = ()                                         # of a parameter: `%s`, `%t`, `%b`


def watch(psycopg: ModuleType) -> None:
    global _psycopg, _Raw, _Transformer, _native, _formats
    name = f"psycopg {getattr(psycopg, '__version__', '')}"
    try:
        from psycopg._connection_base import BaseConnection
        from psycopg._cursor_base import BaseCursor
        from psycopg._pipeline_base import BasePipeline
        from psycopg._queries import PostgresRawQuery
        from psycopg.adapt import AdaptersMap, PyFormat, Transformer
        from psycopg.types.json import Json, Jsonb
        from psycopg.types.multirange import Multirange
        from psycopg.types.range import Range
        both, native = (psycopg.Cursor, psycopg.AsyncCursor), AdaptersMap(psycopg.adapters)
        wrappers = {**dict.fromkeys((Json, Jsonb), lambda value, inner=Json.obj.__get__: as_json(inner(value))), psycopg.Binary: lambda value: vars(value).get('obj', UNKNOWN),
                    Range: ends_of(Range), Multirange: lambda value: vars(value).get('_ranges', UNKNOWN)}
        changed = [(owner, step, change(vars(owner)[step])) for owner, step, change in [
            (BaseCursor, '_execute_gen', _execute), (BaseCursor, '_close', _close_cursor), (BaseCursor, '_scroll', _scroll),
            (BaseConnection, '_exec_command', _command), (BaseConnection, '__del__', _forget), (BasePipeline, '_process_results', _process),
            *((owner, '_make_row_maker', _make_row_maker) for owner in both), *((owner, 'row_factory', _row_factory) for owner in both),
            (psycopg.Cursor, 'executemany', _execute_many), (psycopg.AsyncCursor, 'executemany', _execute_many_async),
            (psycopg.Connection, 'close', _close), (psycopg.AsyncConnection, 'close', _close_async)]]
        for read in ('_iresult', '_query_cls', '_pos', '_results', '_make_row', '_query', '_encoding', '_conn'):
            getattr(BaseCursor, read)
        if '_pipeline' not in BaseConnection.__init__.__code__.co_names:                    # each connection gets it there
            raise AttributeError
    except (ImportError, AttributeError, KeyError):
        return announce(name, False)                         # a version that is built in another way
    _psycopg, _Raw, _Transformer, _native, _formats = psycopg, PostgresRawQuery, Transformer, native, tuple(PyFormat)
    WRAPPERS.update(wrappers)
    for owner, step, new in changed:
        setattr(owner, step, new)
    announce(name)


def watch_psycopg2(psycopg2: ModuleType) -> None:
    """Loads the part for psycopg2. Its classes are derived from those of the library, so with a library that is built in another way it cannot even be loaded."""
    try:
        from .psycopg2_ import watch
    except (ImportError, AttributeError):
        return announce(f"psycopg2 {getattr(psycopg2, '__version__', '').partition(' ')[0]}", False)
    watch(psycopg2)


def _state_of(connection):
    return connection.pgconn.transaction_status


_OWN = ('psycopg.', 'psycopg_binary.', 'psycopg_c.')
_BY_LABEL = 'psycopg.types.enum'                             # it writes the name of a member, and not the text that the member is


def _writes(adapters, kind):
    """Whether psycopg itself writes the values of this class. The app can have a class of its own for each format, and the query chooses."""
    is_own = False
    for form in _formats:
        try:
            module = adapters.get_dumper(kind, form).__module__
        except _psycopg.Error:
            continue
        if type(module) is not str or not module.startswith(_OWN) or module == _BY_LABEL:
            return False
        is_own = True
    return is_own


def _line_of(connection):
    """None: nothing of this connection is told."""
    line = vars(connection).get('_but_why')
    if line is None or line and line.process != os.getpid():                                # a copy of the process has its own transactions
        pgconn = connection.pgconn
        if connection.closed:
            return None
        if pgconn.parameter_status(b'session_authorization') == b'':                        # nobody signs in to PGlite, and it has one session for all connections
            announce('PGlite', False)
            line = False
        else:
            line = Line(name_of(*(part.decode('utf-8', 'backslashreplace') for part in (pgconn.user, pgconn.host, pgconn.port, pgconn.db, pgconn.options))), _offer)
        connection._but_why = line
    return line or None


def _offer(connection, line):
    pgconn = connection.pgconn
    given = {option.keyword.decode(): option.val for option in pgconn.info}
    try:
        address = pgconn.hostaddr                            # where the app has found it, so that the tool does not look for it again
    except _psycopg.Error:
        address = None
    asking.offer(line.db, {}, partial(_Own, conninfo({**given, 'host': pgconn.host, 'port': pgconn.port, 'hostaddr': address, 'password': pgconn.password})), ask, Own.stop)


def _failure_of(error):
    return failure_of(error, _psycopg.Error, 'sqlstate') if error else (None, '')


class _Asked:
    """What is known when the app calls, before Postgres has answered."""

    def __init__(self, cursor, query, params):
        line = _line_of(cursor._conn)
        self.call = line and Call(line, _state_of, cursor._conn)
        self.is_own = cache(partial(_writes, cursor.adapters))                              # for one call: the app can change them afterwards
        self.query, self.params = query, readable(params, self.is_own)
        self.as_written = True                               # the text that is told is the one of the app, with its own places for parameters

    def sent(self, cursor) -> Sent | None:
        """None: there was no text that Postgres could get."""
        text, kind = None, type(self.query)
        if issubclass(kind, str):
            text = str.__str__(self.query)
        elif kind is bytes:
            text = self.query.decode(cursor._encoding, 'replace')
        elif kind.__module__ == 'psycopg.sql':
            text = composed(self.query, _psycopg.sql)
        self.as_written = text is not None and not issubclass(cursor._query_cls, _Raw)
        if self.as_written:
            return Sent(text, self.params)
        return self.ran(cursor) or (Sent(text) if text else None)

    def ran(self, cursor) -> Sent | None:
        """The text that Postgres got. None: the values did not fit it."""
        made = cursor._query
        if made is None or type(made.query) not in (bytes, bytearray):
            return None
        text = bytes(made.query).decode(cursor._encoding, 'replace')
        if hasattr(made, 'template') or not made.params:
            return Sent(text)                                # its values are in the text already
        return Sent(text, self._in_order(made), True)

    def _in_order(self, made):
        """The values behind `$1`, `$2` and so on."""
        count, given = len(made.params), self.params
        if given is None:                                    # the text was a template of Python, with the values in it
            parts = getattr(self.query, 'interpolations', ())
            if all(part.format_spec in ('', 's', 't', 'b') and type(part.value).__module__ not in ('psycopg.sql', 'string.templatelib') for part in parts):
                given = [_parameter(part.value, self.is_own) for part in parts]
        elif type(given) is dict:
            given = [dict.get(given, name, UNKNOWN) for name in made._order or ()]
        return given if type(given) is list and len(given) == count else [UNKNOWN] * count


# ---- Rows

def _is_native(adapters, kind, form):
    """Whether psycopg itself makes the values of this type."""
    def of(known):
        return known.get_loader(kind, form) or known.get_loader(0, form)
    return of(adapters) is of(_native)


_PACK, _PACK_JSON = object(), object()                       # for a column whose values the app can change after it has got them


def _ways_of(cursor, result):
    """For the columns that are not simply as the library has made them: what to do with each. A converter: of psycopg, where the app has one of its own."""
    adapters, ways, native = cursor.adapters, {}, None
    for i in range(result.nfields):
        kind, form = result.ftype(i), result.fformat(i)
        about = _psycopg.adapters.types.get(kind)
        is_list = about is not None and about.oid != kind
        if kind != 2249 and _is_native(adapters, kind, form) and (not is_list or _is_native(adapters, about.oid, form)):
            if kind in JSON or is_list:
                ways[i] = _PACK_JSON if kind in JSON else _PACK
            continue
        native = native or _Transformer(_Native(cursor._conn))                              # 2249: a row, and nobody knows of what
        ways[i] = native.get_loader(kind, form)
    return ways


class _Native:
    """What a `Transformer` asks for, without the converters of the app."""

    def __init__(self, connection):
        self.adapters, self.connection = _native, connection


def _as_sent(value, raw, way, is_json, encoding):
    """What may be told of a value that a converter of the app has made: itself, if it is what Postgres has sent. It may have decrypted something."""
    try:
        if raw is None or value is None:
            return None if raw is value else packed(UNKNOWN)
        if encoding and issubclass(type(value), str) and str.__str__(value) == bytes(raw).decode(encoding):
            return packed(as_json(json.loads(value)) if is_json else value)                 # Django has one that gives the text of JSON as it is
        native = way.load(raw)
        if is_json:
            value, native = as_json(value), as_json(native)
        return packed(_plain(value)) if _is_same(value, native) else packed(UNKNOWN)
    except Exception:                                        # a number with thousands of digits, for example
        return packed(UNKNOWN)


def _is_same(value, native):
    """Without a call of the app. `native`: what the library itself has made."""
    kind, own = type(value), type(native)
    if kind is not bool and issubclass(kind, (int, float, Decimal)):
        if own not in (int, float, Decimal):
            return False
        value = int.__int__(value) if issubclass(kind, int) else float.__float__(value) if issubclass(kind, float) else Decimal(value)
        if float in (type(value), own):
            value, native = float(value), float(native)
        return value == native or value != value and native != native
    if kind is own is datetime and type(value.tzinfo) in (NoneType, timezone, ZoneInfo) and (value == native or value == native.replace(tzinfo=None)):
        return True
    return json.dumps(packed(_plain(value)), sort_keys=True) == json.dumps(packed(_plain(native)), sort_keys=True)


def _again(error):
    raise error


class _Recorder:
    """Stands where a cursor keeps the function that makes its rows, and notes what goes into it."""
    __slots__ = ('reading', 'make', 'cursor', 'results', 'index', 'is_active', 'ways', 'encoding', 'at', 'further')

    def __init__(self, reading, make, cursor, index):
        self.reading, self.make, self.results, self.index = reading, make, cursor._results, index
        self.cursor, self.is_active = ref(cursor), index == cursor._iresult
        self.ways, self.encoding = (_ways_of(cursor, self.results[index]) if self.is_active else {}), cursor._encoding
        if self.is_active:
            reading.ready(frozenset(self.ways))
        self.at, self.further = -1, 0

    def __call__(self, values):
        __traceback_hide__ = True                            # as in wsgi.py: each step that an error can pass has it, and the error pages of Werkzeug and Django leave it out
        reading = self.reading
        if reading is not None and self.is_active:
            try:                                             # as `quietly`, which is too slow for every row
                if not reading.take((self._read(values) if self.ways else tuple(values),)):
                    self.reading = None
            except Exception as error:
                self.reading = None
                quietly(_again, error)
        try:
            return self.make(values)
        except BaseException:
            self.at = -1
            raise

    def _read(self, values):
        at, self.further = self.cursor()._pos, self.further + 1                              # it stays while one call of the app gets several rows
        if at != self.at:
            self.at, self.further = at, 0
        row, result = list(values), self.results[self.index]
        for i, way in self.ways.items():
            if way is _PACK:
                row[i] = packed(row[i])
            elif way is _PACK_JSON:
                row[i] = packed(as_json(row[i]))
            else:
                row[i] = _as_sent(row[i], result.get_value(at + self.further, i), way, result.ftype(i) in JSON, None if result.fformat(i) else self.encoding)
        return tuple(row)

    def again(self, make, cursor):
        """For another function of the same cursor. Its rows are new ones after a new query."""
        return make if self.reading is None or self.results is not cursor._results else _Recorder(self.reading, make, cursor, self.index)


def _leave(cursor):
    """Nobody can read the rows of its last query any more."""
    last = getattr(cursor, '_make_row', None)
    if type(last) is _Recorder:
        cursor._make_row = last.make
        if last.reading is not None:
            last.reading.done()


def _close_cursor(own):
    @wraps(own)
    def _close(self):
        quietly(_leave, self)
        return own(self)
    return _close


def _scroll(own):
    @wraps(own)
    def _scroll(self, *args, **kwargs):
        __traceback_hide__ = True
        last = getattr(self, '_make_row', None)
        if type(last) is _Recorder:
            last.at = -1                                     # the next row is the first of a new call, also at the same place
        return own(self, *args, **kwargs)
    return _scroll


def _make_row_maker(own):
    @wraps(own)
    def _make_row_maker(self):
        __traceback_hide__ = True
        make = own(self)
        last = getattr(self, '_make_row', None)
        return quietly(last.again, make, self, default=make) if type(last) is _Recorder else make
    return _make_row_maker


def _row_factory(own):
    def choose(self, row_factory):
        __traceback_hide__ = True
        last = getattr(self, '_make_row', None)
        own.fset(self, row_factory)
        if type(last) is _Recorder and self._make_row is not last:
            self._make_row = quietly(last.again, self._make_row, self, default=self._make_row)
    return property(own.fget, choose, own.fdel, own.__doc__)


# ---- Queries

def _answered(cursor, asked, error):
    call, connection = asked.call, cursor._conn
    if call is None:
        return
    line, (code, message) = call.line, _failure_of(error)
    if error is None or code:
        line.hear(connection)
    sent = asked.sent(cursor)
    results = [] if error else cursor._results
    call.begin()                                             # the connection is locked: only the `begin` of psycopg itself has come since then

    def report():
        if sent is None:
            return
        reading = Reading(line, sent, place_now(sent.text), results[0].ntuples if len(results) == 1 and results[0].nfields else results[0].command_tuples if len(results) == 1 else None)
        if error:
            return reading.failed(code, message)
        index = max((i for i, result in enumerate(results) if result.nfields), default=None)
        if index is None:
            return reading.done()
        result = results[index]
        columns = [((result.fname(i) or b'').decode(cursor._encoding, 'replace'), result.ftable(i), result.ftablecol(i)) for i in range(result.nfields)]
        if reading.expect(columns, result.ntuples):
            cursor._make_row = _Recorder(reading, cursor._make_row, cursor, index)
    follow(call, connection, with_values(sent, partial(asked.ran, cursor)) or Sent(''), None if error else _tags_of(results), code, _state_of(connection), report)


def _tags_of(results):
    return [(result.command_status or b'').decode() for result in results]


def _execute(own):
    @wraps(own)
    def _execute_gen(self, query, params=None, **options):
        __traceback_hide__ = True
        if not is_on() or self._conn._pipeline is not None:  # in a pipeline the answer comes at any later time
            return (yield from own(self, query, params, **options))
        quietly(_leave, self)
        asked = quietly(_Asked, self, query, params)
        try:
            result = yield from own(self, query, params, **options)
        except Exception as error:
            quietly(_answered, self, asked, error)
            raise
        except BaseException:                                # Ctrl+C
            quietly(_broken_off, self, asked)
            raise
        quietly(_answered, self, asked, None)
        return result
    return _execute_gen


def _broken_off(cursor, asked):
    if asked and asked.call:
        sent = asked.sent(cursor)
        asked.call.give_up(sent is not None and may_end(sent.text))


class _ManySets(Sets):
    """It is walked through once the connection is locked, and only from then on no other thread can come in between."""

    def __init__(self, given, call, is_own):
        super().__init__(given, lambda params: readable(params, is_own))
        self._call = call
        call.opens = _psycopg.Pipeline.is_supported()        # then all sets go as one

    def __iter__(self):
        __traceback_hide__ = True
        quietly(lambda: self._call.begin(len(self._call.line.owed)))                         # the `begin` of psycopg itself
        return super().__iter__()


class _Many:
    """An `executemany`."""

    def __init__(self, cursor, query, asked, given):
        self.cursor, self.asked, self.sets = cursor, asked, _ManySets(given, asked.call, asked.is_own)

    def tell(self, error) -> None:
        cursor, asked = self.cursor, self.asked
        line, connection, (code, message) = asked.call.line, cursor._conn, _failure_of(error)
        if error is None or code:
            line.hear(connection)
        sent = asked.sent(cursor)

        def report():
            if sent is None:
                return
            place = place_now(sent.text)
            if not asked.as_written:                         # a value of the app is in the text, or it has `$1`: one event for all of them
                reading = Reading(line, sent, place)
                return reading.failed(code, message) if error else reading.done()
            if code and _psycopg.Pipeline.is_supported():
                # All sets were on their way at once. Nobody knows which one has failed, and Postgres has taken back the others with it.
                return Reading(line, Sent(sent.text, UNKNOWN), place).failed(code, message)
            self.sets.tell(line, sent.text, place, (code, message) if error else None, cursor._rowcount)
        follow(asked.call, connection, sent or Sent(''), None if error else _tags_of(cursor._results[:1]), code, _state_of(connection), report)


def _begin_many(cursor, query, given):
    """None: it is not watched."""
    if cursor._conn._pipeline is not None:
        return None
    _leave(cursor)
    asked = _Asked(cursor, query, None)
    return asked.call and _Many(cursor, query, asked, given)


def _execute_many(own):
    @wraps(own)
    def executemany(self, query, params_seq, *, returning=False):
        __traceback_hide__ = True
        many = quietly(_begin_many, self, query, params_seq)
        try:
            result = own(self, query, many.sets if many else params_seq, returning=returning)
        except Exception as error:
            if many:
                quietly(many.tell, error)
            raise
        if many:
            quietly(many.tell, None)
        return result
    return executemany


def _execute_many_async(own):
    @wraps(own)
    async def executemany(self, query, params_seq, *, returning=False):
        __traceback_hide__ = True
        many = quietly(_begin_many, self, query, params_seq)
        try:
            result = await own(self, query, many.sets if many else params_seq, returning=returning)
        except Exception as error:
            if many:
                quietly(many.tell, error)
            raise
        if many:
            quietly(many.tell, None)
        return result
    return executemany


# ---- What psycopg itself sends: `begin`, `commit`, `savepoint` and so on

def _call_of(connection, may_end=False):
    line = vars(connection).get('_but_why') if may_end else _line_of(connection)
    return Call(line, _state_of, connection, may_end) if line else None


def _commanded(connection, command, call, tags, error, in_pipeline=False):
    text = command.decode('utf-8', 'replace') if type(command) is bytes else command
    if call is None or type(text) is not str:
        return
    line, (code, message) = call.line, _failure_of(error)
    if error is None or code:
        line.hear(connection)
    word = _word_of(text)
    if word is None:
        return

    def report():
        if error and word.state == 'commit':
            Reading(line, Sent(text), place_now(text)).failed(code, message)
    follow(call, connection, Sent(text), tags, code, (IDLE if code else None) if in_pipeline else _state_of(connection), report)


def _is_edge(command):
    return may_end(command.decode('utf-8', 'replace') if type(command) is bytes else command) if type(command) in (bytes, str) else True


def _command(own):
    @wraps(own)
    def _exec_command(self, command, *args, **kwargs):
        __traceback_hide__ = True
        if not is_on():
            return (yield from own(self, command, *args, **kwargs))
        if self._pipeline is not None:
            quietly(_expect, self, command)
            return (yield from own(self, command, *args, **kwargs))
        if not quietly(_is_edge, command, default=True):     # a `DEALLOCATE` comes before the end of the app's own `rollback` is told
            return (yield from own(self, command, *args, **kwargs))
        call = quietly(_call_of, self)
        try:
            result = yield from own(self, command, *args, **kwargs)
        except Exception as error:
            quietly(_commanded, self, command, call, None, error)
            raise
        except BaseException:
            if call:
                quietly(call.give_up, True)
            raise
        quietly(lambda: _commanded(self, command, call, _tags_of([result]), None))
        return result
    return _exec_command


def _expect(connection, command):
    """A command goes into the pipeline. Its answer comes after those that wait there already."""
    line = _line_of(connection)
    if line is not None:
        line.owed.append((line.answered + len(connection._pipeline.result_queue), command))


def _came(pipeline, queued, results):
    """An answer has come. Gives the command that it belongs to, and the transaction before it. None: nobody waits for it."""
    line = vars(pipeline._conn).get('_but_why')
    if not line:
        return None
    at, line.answered = line.answered, line.answered + 1
    if line.owed and line.owed[0][0] == at:
        return line.owed.popleft()[1], Call(line, lambda _: OPEN, pipeline._conn)
    if queued is not None:
        passed(line, _tags_of(results))
    return None


def _process(own):
    @wraps(own)
    def _process_results(self, queued, results):
        __traceback_hide__ = True
        command, call = quietly(_came, self, queued, results) or (None, None)
        try:
            result = own(self, queued, results)
        except Exception as error:
            if call:
                quietly(_commanded, self._conn, command, call, None, error, True)
            raise
        if call:
            quietly(lambda: _commanded(self._conn, command, call, _tags_of(results), None, True))
        return result
    return _process_results


# ---- The end of a connection

def _dropped(connection):
    line = vars(connection).get('_but_why')
    if line:
        forgotten(line, _state_of(connection))


def _forget(own, is_over=sys.is_finalizing):
    @wraps(own)
    def __del__(self):
        if not is_over():                                    # then the threads of the tool are gone, and nothing may wait for them
            quietly(_dropped, self)
        own(self)
    return __del__


def _close(own):
    @wraps(own)
    def close(self):
        __traceback_hide__ = True
        call = quietly(_call_of, self, True)
        try:
            return own(self)
        finally:
            if call:
                quietly(closed, call, self.closed)
    return close


def _close_async(own):
    @wraps(own)
    async def close(self):
        __traceback_hide__ = True
        call = quietly(_call_of, self, True)
        try:
            return await own(self)
        finally:
            if call:
                quietly(closed, call, self.closed)
    return close
