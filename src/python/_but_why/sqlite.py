"""
Watches `sqlite3`. Subclasses take the place of its classes, under the same names: the app's calls go through them into the library's own code, once
and with the arguments of the app. Everything the tool does around such a call stands in `quietly`.
"""
import os
import re
import sys
import _sqlite3 as plain
from collections import namedtuple
from datetime import date, datetime, time
from decimal import Decimal
from functools import lru_cache, partial, wraps
from hashlib import sha256
from threading import local
from time import monotonic, sleep
from types import CodeType, FunctionType, ModuleType
from weakref import ref

from . import asking
from .context import tick
from .guard import is_on, quietly
from .link import announce
from .site import place_now
from .sqltext import UNKNOWN, changes_tables
from .statement import _is_read, _still_open, MAX_ROWS, Sets, Session, Statement, begun, ended

OLDEST = (3, 37)                                             # the questions of the collector need `pragma_table_list`
LIMIT = 1.8                                                  # s for one question. `asking` gives up after 2, and our connection must not hold the file then
HELD = 0.3                                                   # s. So long a question tries again while the app has its file for itself. The collector comes again by itself
SHORT = 4.0                                                  # s. Who waits longer for its file never fails because of one question: that lasts LIMIT, or 2.5 s with busy threads
LONGEST = 20_000                                             # characters of a text that is remembered
_library: ModuleType | None = None


def watch(sqlite3: ModuleType) -> None:
    global _library
    _library = sqlite3
    for module in (sqlite3, sqlite3.dbapi2):
        for ours in (Connection, Cursor, connect, register_adapter, register_converter):
            setattr(module, ours.__name__, ours)
    for name in ('date', 'timestamp'):                       # the library's own
        if name.upper() in plain.converters:
            plain.register_converter(name, _noted(plain.converters[name.upper()]))


# ---- The connection to a file

_told: set[str] = set()                                      # the databases that the collector knows of from this process
_logged: set[str] = set()                                    # those that had a write-ahead log when the app closed them last
if hasattr(os, 'register_at_fork'):
    os.register_at_fork(after_in_child=_told.clear)


class _File(Session):
    """A connection of the app to a file. Its name belongs to this one file: another one at the same path gets another name."""

    def __init__(self, path: str):
        path = os.path.realpath(path)
        state = os.stat(path)
        born = getattr(state, 'st_birthtime_ns', None) or getattr(state, 'st_birthtime', 0)
        name = sha256(f'{path}:{state.st_dev}:{state.st_ino}:{born}'.encode(errors='surrogatepass')).hexdigest()[:16]
        super().__init__(f'sqlite:{os.path.basename(path)}:{name}', 'sqlite')
        self.path, self.place = path, (state.st_dev, state.st_ino)
        self.is_changed = False                              # the tables are, in the open transaction
        self.ends = 0                                        # how often a transaction was over
        self.converts = False                                # `detect_types` was given: only then a converter is called
        self.is_short = False                                # SQLite does not wait long for this connection when somebody else has the file
        self.is_in = False                                   # it has read the file. If that has a write-ahead log, nobody who comes or goes is in its way any more
        self.process = os.getpid()
        self.is_open = True

    def is_there(self) -> bool:
        """On Linux and on a Mac another file can take the place of an open one. What the app does here would then count for that one."""
        if os.name == 'nt':
            return True
        try:
            state = os.stat(self.path)
        except OSError:
            return False
        return (state.st_dev, state.st_ino) == self.place

    def tell(self, again: bool = False) -> None:
        if again or self.db not in _told or not asking.knows(self.db):
            _told.add(self.db)
            asking.offer(self.db, {'dialect': 'sqlite', 'file': self.path}, partial(_Own, self.db, self.path), _ask, _Own.stop)

    def leaves(self, connection) -> None:
        if self.notes_log():                                 # without one it does not matter who closes the file last
            asking.closing(self.db, id(self), not _holds_it(connection, self))

    def notes_log(self) -> bool:
        has_log = os.path.exists(f'{self.path}-wal')
        (_logged.add if has_log else _logged.discard)(self.db)
        return has_log

    def left(self) -> None:
        self.is_open = False
        asking.closed(self.db, id(self))

    def lets_go(self) -> None:
        self.notes_log()
        asking.forgotten(self.db, id(self))

    def __del__(self, is_ending=sys.is_finalizing):
        """Runs anywhere, also inside of our own locked lines or while the app holds a lock of Python. So it waits for nobody, and takes no lock but that of the
        clock. At the very end of Python, where a lock can stay taken for ever, it does nothing."""
        if is_ending():
            return
        if getattr(self, 'is_open', False):                      # a forgotten connection is closed right after this
            quietly(self.lets_go)
        if getattr(self, 'tx', None) and self.process == os.getpid():
            quietly(ended, self, 'rollback')                 # SQLite takes back what a forgotten connection has not saved


_hears = False                                               # of the files that the app deletes and moves


def _hear():
    """Only Windows refuses to delete or to move a file that we have open. Python calls an audit hook before it does so, and nobody can take a hook back."""
    global _hears
    if os.name != 'nt' or _hears:
        return
    _hears, moves, problem = True, ref(_moves), Exception

    def before(event, args):
        if event == 'os.remove' or event == 'os.rename':
            step = moves()
            if step is not None:
                try:
                    step(args)
                except problem:                              # the modules are being taken apart
                    pass
    # It stays until the very end of Python. With this module behind it `os` would stay as well, and what the app has put there.
    sys.addaudithook(FunctionType(before.__code__, {}, None, None, before.__closure__))


def _moves(args):
    quietly(asking.moves, [name for name in args[:2] if type(name) in (str, bytes)])


class _Own(plain.Connection):
    """A connection of the tool's own, that cannot write and waits for nobody."""

    def __init__(self, db: str, path: str):
        from urllib.parse import quote
        self.path, self.still, self.is_over = path, _still(path) if db in _logged else None, False
        self.is_apart = self.still is not None               # for `asking`
        name = path.replace(os.sep, '/')
        address = f"file://{'' if name.startswith('/') else '/'}{quote(os.fsencode(name), safe='/:')}?mode=ro{'&immutable=1' if self.still else ''}"
        super().__init__(address, uri=True, timeout=0, cached_statements=0)
        self.text_factory = lambda text: text.decode('utf-8', 'replace')

    def stop(self) -> None:
        self.is_over = True                                  # SQLite forgets an interrupt that comes before the question has begun
        self.interrupt()


def _still(path):
    """Of a file with a write-ahead log that is gone since the app has closed it: what changes when somebody writes. None: the log is there. Who only reads
    makes a log too and cannot take it away again. While there is none, all that was saved is in the file, and SQLite may read it as if nobody could write.
    The file itself is never opened here: on Linux and on a Mac its close would end every lock that the app has on it."""
    try:
        state = None if os.path.exists(f'{path}-wal') else os.stat(path)
    except OSError:
        return None                                          # SQLite says what is wrong
    return state and (state.st_mtime_ns, state.st_size)


# The app is just saving, is opening a file with a write-ahead log, or has a journal that looks as if somebody had to take its transaction back.
_HELD = 'SQLITE_BUSY', 'SQLITE_BUSY_RECOVERY', 'SQLITE_READONLY_ROLLBACK'


def _ask(own, sql, params):
    began = monotonic()
    own.set_progress_handler(lambda: own.is_over or monotonic() > began + LIMIT, 1000)
    try:
        while not own.is_over:
            try:
                return own.execute(sql, params).fetchall()
            except plain.OperationalError as error:
                code = _failure_of(error)[0]
                if code == 'SQLITE_INTERRUPT':
                    break
                if code not in _HELD:
                    raise
                if monotonic() > began + HELD or not is_on():
                    raise asking.Failed('SQLITE_BUSY', 'database is locked') from None
            sleep(0.01)                                      # without a lock on the file, so the app does not wait for it
        raise asking.NoAnswer
    finally:
        if own.still and _still(own.path) != own.still:
            raise asking.Meanwhile('SQLITE_BUSY', 'database is locked') from None      # somebody has written


def _opened(connection, args, kwargs):
    _session_at.__set__(connection, None)
    try:
        # What the app has given can be a path, bytes or an address. SQLite knows what it has made of it, without a look into the file.
        [(_, _, path)] = plain.Connection.execute(connection, 'pragma database_list').fetchall()
        path = path if type(path) is str else ''
    except plain.Error:
        return
    if _library.sqlite_version_info < OLDEST:
        return announce(f'SQLite {_library.sqlite_version}', False)
    if not path:
        return announce('sqlite3 :memory:', False)
    try:
        session = _File(path)
    except OSError:
        return                                               # it has the file from somewhere else
    timeout = args[1] if len(args) > 1 else kwargs.get('timeout', 5.0)
    session.is_short = type(timeout) not in (int, float) or not timeout >= SHORT
    session.converts = bool(args[2] if len(args) > 2 else kwargs.get('detect_types'))
    _session_at.__set__(connection, session)
    _logged.discard(session.db)
    asking.opened(session.db, id(session))
    asking.try_again(session.db)
    _hear()
    announce(f'sqlite3 {_library.sqlite_version}')


# ---- What the texts of queries say

_COMMENT = r'--[^\n]*+|/\*(?:[^*]++|\*(?!/))*+\*/'
_QUOTED = r'''"(?:[^"]++|"")*+"|'(?:[^']++|'')*+'|`(?:[^`]++|``)*+`|\[[^\]]*+\]'''
_GAP = rf'(?:\s|{_COMMENT})'
_NAME = rf'''(?:{_QUOTED}|[^\s"'`.;(\[]+)'''
_MARK = re.compile(rf'{_GAP}*(savepoint|(?:rollback{_GAP}+(?:transaction{_GAP}+)?to|release)(?:{_GAP}+savepoint)?){_GAP}+({_NAME})', re.I)
_BLOCK = re.compile(rf'{_GAP}*(begin|commit|end|rollback)\b', re.I)
_ADDS = re.compile(rf'{_GAP}*(?:with\b[\s\S]*?\)\s*)?(?:insert|replace)\b', re.I)
_WRITE = re.compile(rf'{_GAP}*(?:insert|update|delete|replace)\b', re.I)                      # Python begins a transaction in front of these
_OF_DJANGO = re.compile(r'SELECT QUOTE\(\?\)(?:, QUOTE\(\?\))*')      # with DEBUG it asks this after every query, to write that one down
_MERGES = re.compile(r'\bon\s+conflict\b', re.I)
_MAKES = re.compile(rf'\bcreate{_GAP}+(?:(temp|temporary){_GAP}+)?(?:virtual{_GAP}+)?(?:table|view){_GAP}+(?:if{_GAP}+not{_GAP}+exists{_GAP}+)?'
                    rf'(?:({_NAME}){_GAP}*\.{_GAP}*)?({_NAME})', re.I)
_RENAMES = re.compile(rf'\brename{_GAP}+to{_GAP}+({_NAME})', re.I)
_TRIGGER = re.compile(rf'\bcreate{_GAP}+(?:temp\w*{_GAP}+)?trigger\b', re.I)
_START = re.compile(rf'{_GAP}*')
_PRAGMA, _VALUE = rf'''\bpragma{_GAP}+(?:{_NAME}{_GAP}*\.{_GAP}*)?["'`\[]?''', rf'''["'`\]]?{_GAP}*[=(]{_GAP}*'''
_JOURNAL = re.compile(rf'{_PRAGMA}(?:journal_mode|wal_checkpoint){_VALUE}', re.I)
_TIMEOUT = re.compile(rf'''{_PRAGMA}busy_timeout{_VALUE}["'`\[]?\+?([0-9]{{0,9}})''', re.I)               # in ms. What is no number, or less than 0, is 0
_EXCLUSIVE = re.compile(r'\bexclusive\b', re.I)
_PIECE = re.compile(rf'''{_QUOTED}|{_COMMENT}|[^'"`\[;/-]++|[\s\S]''')


def _bare(name):
    """SQLite takes a name in any letters and in four kinds of quotes."""
    sign = name[:1]
    if sign and sign in '"\'`[':
        name = name[1:-1].replace(sign * 2, sign)
    return name.lower()


def _word_of(text):
    """What a statement does to the transaction: a state as in a `tx` event or 'begin', and the name of the savepoint. None: it is no word for that."""
    mark = _MARK.match(text)
    if mark:
        how = mark[1].lower()
        return 'savepoint' if how[0] == 's' else 'release' if how[:2] == 're' else 'rollback-to', _bare(mark[2])
    block = _BLOCK.match(text)
    return block and ({'begin': 'begin', 'rollback': 'rollback'}.get(block[1].lower(), 'commit'), None)


def _words_of(script):
    """For each statement what `_word_of` says of it. (): it is no word either, but one that can take back the transaction of the script when it fails.
    False: a `pragma` or a `select` before the first word."""
    words, pieces, in_trigger, has_begun = [], [], False, False
    for piece in (*_PIECE.findall(script), ';'):
        if piece != ';':
            pieces.append(' ' if piece.startswith(('--', '/*')) else piece)
            continue
        one, pieces = ''.join(pieces).strip(), []
        if in_trigger:                                       # its body has statements of its own, and the last one is its `end`
            in_trigger = one.lower() != 'end'
        elif one:
            in_trigger = bool(_TRIGGER.match(one))
            word = _word_of(one)
            has_begun = has_begun or word is not None
            if not has_begun:
                words.append(False if one[:6].lower() in ('pragma', 'select') else None)
            else:
                words.append(word or (() if 'rollback' in one.lower() else None))
    return words


def _is_one(words, was_open, is_open):
    """Whether all that a script has done until it failed is in one transaction: in the one that is open now, or else in one that was taken back. Where that
    began and ended again on the way, or went back to a savepoint, nobody knows how far it came."""
    outer, is_over = None, False                             # outer: the savepoint that has begun it. None: this is not known, '': there is none
    for word in words:
        state = word and word[0]
        if word is False:
            continue                                         # it changes no row
        if state == 'begin' and was_open and not is_over:
            return True                                      # it came no further
        if is_over and is_open and state not in ('begin', 'savepoint'):
            continue                                         # the end before it has not come, or nothing would be open
        if is_over or not was_open and state not in ('begin', 'savepoint') or was_open and is_open and state in ('savepoint', 'rollback-to'):
            return False
        if not was_open:
            was_open, outer = True, word[1] or ''
        is_over = state in ('commit', 'rollback') or state == 'release' and outer in (None, word[1])
    return True


def _is_short(ms):
    return int(ms or 0) < SHORT * 1000


# When SQLite can run a statement only while nobody else reads the file. 'always': whatever the app has told it about waiting, for a new journal it does not.
_ALWAYS, _AT_END, _OUTSIDE = 'always', 'at the end of a transaction', 'outside of a transaction'

# What a text with one statement says: its word, whether it can add a row whose number SQLite tells, whether it changes the tables, when it needs the file for
# itself. And what is so after it, None: as before. Whether SQLite waits only shortly, and whether the connection is in the file.
_Said = namedtuple('_Said', 'word adds changes needs is_short is_in', defaults=(None, False, False, None, None, None))
_NOTHING = _Said()


def _read(text):
    word, start = _word_of(text), _START.match(text).end()
    adds, changes = bool(_ADDS.match(text)) and not _MERGES.search(text), changes_tables(text)
    if word:
        return _Said(word, adds, changes, _AT_END if word[0] in ('commit', 'release') or word[0] == 'begin' and _EXCLUSIVE.search(text) else None)
    if text[start:start + 6].lower() != 'pragma':
        return _Said(word, adds, changes, None if _is_read(text) else _OUTSIDE, None, True)
    if _JOURNAL.match(text, start):
        return _Said(word, adds, changes, _ALWAYS, None, False)
    waits = _TIMEOUT.match(text, start)
    return _Said(word, adds, changes, _OUTSIDE, _is_short(waits[1]) if waits else None)


_remembered = lru_cache(500)(_read)


def _pragmas_in(script):
    """When a script needs the file for itself, and whether SQLite waits only shortly after it. None: as before."""
    small = script.lower()                                   # the patterns need 20 ms each for a million characters
    needs = ('journal_mode' in small or 'wal_checkpoint' in small) and _JOURNAL.search(script)
    waits = _TIMEOUT.findall(script) if 'busy_timeout' in small else None
    return _ALWAYS if needs else _AT_END, _is_short(waits[-1]) if waits else None


def _hides(session, text):
    """Notes the temporary tables that a text has made, perhaps: they stand in front of others with the same name."""
    for temporary, schema, name in _MAKES.findall(text):
        if temporary or _bare(schema) == 'temp':
            session.temporary.add(_bare(name))
    if session.temporary:
        session.temporary.update(_bare(name) for name in _RENAMES.findall(text))


# ---- What the app's own adapters and converters make of a value

class _Notes(local):
    now: list | None = None                                  # what went into them and what came out, during one call of the library in this thread


_notes = _Notes()


def _noted(own):
    @wraps(own)
    def noted(value, /):
        __traceback_hide__ = True                            # each step that an error can pass has it: the error pages of Werkzeug and Django leave it out
        made = own(value)
        now = _notes.now
        if now is not None:
            now.append((value, made))
        return made
    return noted


def _stand_in(name):
    """For a function of the library that takes one from the app."""
    own = getattr(plain, name)

    @wraps(own)
    def register(*args, **kwargs):
        __traceback_hide__ = True
        if len(args) == 2 and callable(args[1]):
            args = args[0], _noted(args[1])
        return own(*args, **kwargs)
    return register


register_adapter, register_converter = _stand_in('register_adapter'), _stand_in('register_converter')

_NATIVE = (type(None), int, float, str, bytes, bytearray, memoryview)
_READABLE = frozenset((type(None), int, float, str, bytes))
_SHARED = frozenset((type(None), int, str, bytes))           # a small one is the same object wherever it comes from
_WHOLE, _REAL = re.compile(r'0|-?[1-9][0-9]*'), re.compile(r'-?(?:[0-9]+\.(?:0|[0-9]*[1-9])(?:e[+-][0-9]+)?|Inf)')      # as SQLite writes its numbers
_IN_DIGITS, _OF_A_DAY = re.compile(r'[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?'), re.compile(r'[0-9TZ\s:.,/+-]+')

_BITS = {b'0': 0, b'1': 1}


def _number_in(text):
    if _WHOLE.fullmatch(text):
        return int(text)
    if _REAL.fullmatch(text):
        return float(text)
    return text if _IN_DIGITS.fullmatch(text) else UNKNOWN   # '1.50' is a text in the table too


def _stored(raw, made):
    """What stands in the table, if the app's converter has only read it. `raw`: what it got, `made`: what it gave. What a converter has decrypted must leave a gap."""
    kind = type(made)
    try:
        if kind is bool and raw in _BITS:
            return _BITS[raw]
        if kind is bytes:
            return made if made == raw else UNKNOWN
        text = raw.decode()
        if kind is str:
            return made if made == text else UNKNOWN
        if kind in (bool, int, float, Decimal):
            return _number_in(text)
        if kind in (date, datetime, time) and _OF_A_DAY.fullmatch(text):
            return text
    except ValueError:
        pass
    return UNKNOWN                                           # also for None: a null in the table never comes to a converter


def _written(params, notes):
    """The parameters as the database has got them."""
    made = {id(value): result for value, result in notes}

    def one(value):
        value = made.get(id(value), value)
        kind = type(value)
        if kind is bool:
            return int(value)
        if kind not in _NATIVE and any('__conform__' in vars(base) for base in kind.__mro__):
            return UNKNOWN                                   # the class has made something of it that nobody else has seen
        return value
    if issubclass(type(params), dict):
        return {name: one(value) for name, value in dict.items(params)}
    for base in (list, tuple):
        if issubclass(type(params), base):
            return [one(value) for value in base.__iter__(params)]
    return params


class _WatchedSets(Sets):
    def __init__(self, given, notes):
        self._notes = notes
        super().__init__(given, lambda params: _written(params, notes))       # without `self`, or the app's own iterator would outlive the call

    def _ran(self, one):
        super()._ran(one)
        self._notes.clear()


# ---- Around every call

_connection_of, _factory_of, _description_of, _row_count_of, _last_id_of, _size_of = (
    getattr(plain.Cursor, name).__get__ for name in ('connection', 'row_factory', 'description', 'rowcount', 'lastrowid', 'arraysize'))
_set_factory = plain.Cursor.row_factory.__set__
_texts_of, _is_in, _level_of, _total_of = (getattr(plain.Connection, name).__get__ for name in ('text_factory', 'in_transaction', 'isolation_level', 'total_changes'))
_autocommit_of = plain.Connection.autocommit.__get__ if hasattr(plain.Connection, 'autocommit') else lambda _: -1       # -1: as before Python 3.12


def _held(slot, one):
    """What the tool keeps at a cursor or a connection, or None. By way of its class: a `__getattr__` of the app would be asked for what is not there."""
    try:
        return slot.__get__(one)
    except (AttributeError, TypeError):                      # it has not begun, or it is one of the library itself
        return None


def _session_of(connection):
    """None: the tool has nothing to do with this connection."""
    session = _held(_session_at, connection) if is_on() else None
    if session is None:
        return None
    if not session.is_there():
        session.tx = None
        _session_at.__set__(connection, None)
        return None
    return session


def _call(own, args, kwargs, tell, notes=None, alone=None):
    """The one call of the library. `tell(result, error, notes)` is the tool's step after it. `alone`: if the call needs the file for itself, its name and
    whether a question of ours may have its turn before."""
    __traceback_hide__ = True
    notes = [] if notes is None else notes
    outer, _notes.now = _notes.now, notes                    # a function of the app that SQL calls may run a query of its own
    try:
        try:
            if alone:
                quietly(asking.alone, alone[0], id(notes), alone[1])
            result = own(*args, **kwargs)
        finally:
            _notes.now = outer
            if alone:
                quietly(asking.shared, alone[0], id(notes))
    except Exception as error:
        quietly(tell, None, error, notes)
        raise
    quietly(tell, result, None, notes)
    return result


def _failure_of(error):
    if not isinstance(error, plain.Error):
        return None, type(error).__name__                    # the app's own. What it says may be a secret
    code = vars(error).get('sqlite_errorname')
    return code if type(code) is str else None, BaseException.__str__(error)


def _is_open(connection):
    try:
        return _is_in(connection)
    except plain.ProgrammingError:                           # closed
        return False


def _begins(connection, text):
    """Before the call: whether it runs in a transaction, be it one that is open or the one that Python begins in front of a write."""
    try:
        return _is_in(connection) or _autocommit_of(connection) == -1 and _level_of(connection) is not None and bool(text and _WRITE.match(text))
    except plain.ProgrammingError:                           # closed
        return False


def _holds_it(connection, session):
    """Whether the app has a lock on the file over this connection: in a transaction, or because it has not read a result to its end."""
    return _is_open(connection) or any(one.session is session for one in _still_open())


def _alone(connection, session, text, needs):
    """What `_call` wants to know, if the app needs the file for itself now. Only to be asked of a connection for which SQLite does not wait long, or if it is
    'always'."""
    if needs != _ALWAYS and session.is_in:
        if needs == _OUTSIDE and _begins(connection, text) and (_is_in(connection) or _level_of(connection) != 'EXCLUSIVE'):
            return None
        if os.path.exists(f'{session.path}-wal'):            # then nobody who reads is in the way of a write
            return None
    return session.db, not _holds_it(connection, session)


def _unsaved(cursor):
    """The same for a write with `returning` whose rows have not all been read: SQLite saves it when the cursor gives the last one, or is done with it."""
    last = _held(_result_at, cursor)
    if last is not None and last.changes is None:
        return _alone(_connection(cursor), last.session, '', _OUTSIDE)


def _before(cursor, connection, session, text):
    """What the text of a statement says that is about to run, and what `_alone` says."""
    alone = _unsaved(cursor) if session.is_short else None
    _leave(cursor)
    said = _NOTHING if text is None else (_remembered if len(text) <= LONGEST else _read)(text)
    if said.needs == _ALWAYS or session.is_short and (said.needs or not session.is_in):
        alone = alone or _alone(connection, session, text, said.needs)
    return said, alone


def _follow(session, word):
    state, savepoint = word
    if state == 'begin':
        ended(session, 'commit')                             # it works only when nothing is open: a `release` before it, in the same script, has saved that
    if state in ('begin', 'savepoint'):
        begun(session)
    if state != 'begin':
        ended(session, state, savepoint)


def _settle(connection, session, state='rollback', is_sure=False):
    """After every call. `state`: what it was for the transaction if that is over. `is_sure`: it is, although the connection has begun the next one."""
    if is_sure or not _is_open(connection):
        session.ends += 1
        ended(session, state)
    if session.is_changed and not session.tx:                # before that the tool's own connection would see the old tables
        session.is_changed = False
        session.tell(again=True)


def _leave(cursor):
    """Nobody can read the result of its last query any more."""
    last = _held(_result_at, cursor)
    if last is not None:
        _result_at.__set__(cursor, None)
        last.done(None)


def _text_of(args):
    return str.__str__(args[0]) if args and issubclass(type(args[0]), str) else None


def _report(session, text, params, place=None):
    session.tell()
    return _Result(session, text, params, place or place_now(text))


def _execute(cursor, own, args, kwargs):
    __traceback_hide__ = True
    connection = _connection(cursor)
    session = _session_of(connection)
    if session is None:
        return own(*args, **kwargs)
    text = _text_of(args)
    said, alone = quietly(_before, cursor, connection, session, text, default=(_NOTHING, None))
    if text and _OF_DJANGO.fullmatch(text):
        return own(*args, **kwargs)

    def tell(_, error, notes):
        if text is None:
            return
        word, adds, changes, _, is_short, is_in = said
        if word and error is None:                               # what such a word did is told by its `tx` event
            _follow(session, word)
            return _settle(connection, session, 'commit' if word[0] == 'release' else 'rollback')
        if _is_open(connection):
            begun(session)
        result = _report(session, text, _written(args[1] if len(args) > 1 else None, notes))
        if error is not None:
            result.failed(*_failure_of(error))
        elif _description_of(cursor) is None:
            count = _row_count_of(cursor)
            result.done(count if count >= 0 else None, _last_id_of(cursor) if adds and count == 1 else None)
        else:
            result.fields([name for name, *_ in _description_of(cursor)], None)
            result.adds, result.is_read, result.late_at = adds, False, None
            result.changes = _changes_of(connection) if _is_read(text) else None
            _result_at.__set__(cursor, result)
        if changes:
            _hides(session, text)
            session.is_changed = True
        if error is None and is_short is not None:
            session.is_short = is_short
        if error is None and is_in is not None:
            session.is_in = is_in
        _settle(connection, session)
    return _call(own, args, kwargs, tell, alone=alone)


def _execute_many(cursor, own, args, kwargs):
    __traceback_hide__ = True
    connection = _connection(cursor)
    session = _session_of(connection)
    if session is None or len(args) != 2:
        return own(*args, **kwargs)
    quietly(_leave, cursor)
    notes, text = [], _text_of(args)
    sets, began, ends = _WatchedSets(args[1], notes), quietly(_begins, connection, text), session.ends
    alone = quietly(_alone, connection, session, text, _OUTSIDE) if session.is_short else None

    def tell(_, error, _notes):
        if text is None:
            return
        # Nothing is open after an error: SQLite has taken back what the sets before did, unless the app's own iterator has saved them on the way.
        if _is_open(connection) or began and error is not None and session.ends == ends:
            begun(session)
        session.tell()
        session.is_in = session.is_in or error is None
        failure, total = (None, _row_count_of(cursor)) if error is None else (_failure_of(error), None)
        sets.tell(session, text, place_now(text), failure, total)
        _settle(connection, session)
    return _call(own, (args[0], sets), kwargs, tell, notes, alone)


def _execute_script(cursor, own, args, kwargs):
    __traceback_hide__ = True
    connection = _connection(cursor)
    session = _session_of(connection)
    if session is None:
        return own(*args, **kwargs)
    quietly(_leave, cursor)
    was_open, text = quietly(_is_open, connection), _text_of(args)
    needs, is_short = quietly(_pragmas_in, text or '', default=(None, None))
    alone = quietly(_alone, connection, session, '', needs) if needs == _ALWAYS or session.is_short else None

    def tell(_, error, _notes):
        failure = _failure_of(error) if error is not None else None
        if text is None or failure and not failure[0]:       # SQLite has not even seen it
            return
        if is_short is not None:
            session.is_short = is_short
        if needs == _ALWAYS:
            session.is_in = False
        words, is_open, was_inside = _words_of(text), _is_open(connection), was_open
        # Before a script Python saves what is open. If that fails, nothing of the script runs.
        has_run = not (_autocommit_of(connection) == -1 and failure and is_open and failure[0].startswith(('SQLITE_BUSY', 'SQLITE_CONSTRAINT_FOREIGNKEY')))
        if has_run and _autocommit_of(connection) == -1:
            ended(session, 'commit')
            was_inside = False
        if was_inside:
            begun(session)

        def report(is_known):
            tx = session.tx
            if not is_known:                                 # some of it can be saved and some not: it gets a transaction of its own, and no end of that is told
                session.tx = None
                begun(session)
            place = place_now(text)
            if not failure or len(words) > 1:                # any of those before the bad one may have done its work
                _report(session, text, None, place).done(None)
            if failure:
                _report(session, text, None, place).failed(*failure)
            session.tx = tx

        if failure:
            is_known = not has_run or _is_one(words, was_inside, is_open)
            if is_known:
                begun(session)
            elif not was_inside and not is_open and ('rollback', None) not in words:
                is_known = () not in words                   # what stood before the bad one is saved
            report(is_known)
            if not is_known:
                session.tx = None
        elif not is_open and not any(word and word[0].startswith('rollback') for word in words):
            if any(words):                                   # all of it is saved
                begun(session)
            if not all(words):
                report(True)
        else:
            others, has_released = [at for at, word in enumerate(words) if not word], False
            for at, word in enumerate(words):
                if word:
                    if has_released and word[0] == 'savepoint':
                        session.tx = None                    # whether it has begun another one nobody knows
                    has_released = has_released or word[0] == 'release'
                    _follow(session, word)
                elif at == others[0]:
                    report(not any(words[at:others[-1]]))
        if changes_tables(text):
            _hides(session, text)
            session.is_changed = True
        if is_open:
            begun(session)
        _settle(connection, session, 'rollback' if failure else 'commit')
    return _call(own, args, kwargs, tell, alone=alone)


def _end(connection, own, args, kwargs, state, begins_next=True):
    """For a call that can end the transaction."""
    __traceback_hide__ = True
    session = _session_of(connection)
    if session is None:
        return own(*args, **kwargs)
    alone = quietly(_alone, connection, session, '', _AT_END) if state == 'commit' and session.is_short and quietly(_is_open, connection) else None

    def tell(_, error, _notes):
        _settle(connection, session, 'rollback' if error is not None else state, begins_next and error is None and _autocommit_of(connection) == 0)
    return _call(own, args, kwargs, tell, alone=alone)


def _close(cursor, own, args, kwargs):
    __traceback_hide__ = True
    last = _held(_result_at, cursor)
    if last is None:
        return own(*args, **kwargs)
    result = _call(own, args, kwargs, lambda *_: None, alone=quietly(_unsaved, cursor) if last.session.is_short else None)
    quietly(_leave, cursor)
    return result


# ---- Results

class _Result(Statement):
    """What the app may still read of a query."""
    __slots__ = ('adds', 'is_read', 'knows_texts', 'changes', 'late_at')  # changes: of the connection when this query ran, None for a write

    def took(self, row, notes=()):
        """`row`: as the library gives it to a `row_factory`."""
        # Nothing says which columns have a converter. What the converters made stands in the row in the order of their calls.
        told, at, count = [], 0, len(notes)
        for value in row:
            if at < count and notes[at][1] is value and type(value) not in _SHARED:
                told.append(_stored(*notes[at]))
                at += 1
            else:
                told.append(self._plain(value))
        if at == count:
            return self.row(told)
        told, places = {}, [id(value) for value in row]
        for raw, made in notes:
            told.setdefault(id(made), []).append((raw, made))
        for place, its in told.items():
            count, made = places.count(place), its[0][1]
            stored = [_stored(*one) for one in its]
            if len(stored) != count:                         # a column without a converter holds the same small number or letter
                stored.append(self._plain(made))
                stored = [stored[0] if all(type(one) is type(stored[0]) and one == stored[0] for one in stored) else UNKNOWN] * count
            told[place] = iter(stored)
        self.row([next(told[place]) if place in told else self._plain(value) for place, value in zip(places, row)])

    def _plain(self, value):
        kind = type(value)
        return UNKNOWN if kind not in _READABLE or kind is str and not self.knows_texts else value


def _changes_of(connection):
    try:
        return _total_of(connection)
    except plain.Error:
        return None                                          # it is closed


def _begins_late(cursor, result):
    """SQLite reads the first row when a query runs, and each other one when it is taken. By then the app may have changed it over the same connection."""
    if _changes_of(_connection(cursor)) != result.changes:
        result.late_at = tick()


def _fetch(cursor, own, args, kwargs, rows_of, is_last):
    """`rows_of`: the rows in what the app gets. `is_last`: whether that says that there are no more."""
    __traceback_hide__ = True
    result = _held(_result_at, cursor) if is_on() else None
    if result is None or result.is_read:                     # the second: a `row_factory` of the app reads on, and `take` below sees those rows too
        return own(*args, **kwargs)
    if not result.count and result.changes is not None:
        quietly(_begins_late, cursor, result)
    factory, take, taken, left = _factory_of(cursor), None, [], MAX_ROWS + 1 - result.count
    if factory is not None or result.session.converts:       # what the app gets does not tell what was there
        def take(at, row):
            __traceback_hide__ = True
            if len(taken) < left:
                now = _notes.now
                taken.append((row, now[:] if now else ()))
                if now:
                    now.clear()
            else:                                            # no more is told, so the rest goes as without the tool
                _notes.now = None
                _set_factory(at, factory)
            return row if factory is None else factory(at, row)
        _set_factory(cursor, take)
    result.is_read = True
    alone = quietly(_unsaved, cursor) if result.session.is_short else None

    def tell(got, error, _):
        texts = _texts_of(_connection(cursor))
        result.knows_texts = texts is str or texts is bytes or texts is bytearray
        for row, notes in taken:
            result.took(row, notes)
        if error is None and take is None:
            for row in rows_of(got)[:MAX_ROWS + 1 - min(result.count, MAX_ROWS + 1)]:
                result.took(row)
        if result.late_at and result.count > 1:
            result._ran_at = result.late_at
        failure = _failure_of(error) if error is not None else None
        count = _row_count_of(cursor)                        # of a write, once all of it is read. Otherwise 0 or less
        if failure and failure[0]:
            result.failed(*failure)
        elif count > 0:
            result.done(count, _last_id_of(cursor) if result.adds and count == 1 else None)
        elif is_last(got) if error is None else type(error) is StopIteration:
            result.done(result.count if result.count <= MAX_ROWS else None)
        elif result.count > MAX_ROWS and count < 0:
            result.done(None)                                # nothing that comes now is told
        else:
            return
        _result_at.__set__(cursor, None)
        if failure:
            _settle(_connection(cursor), result.session)
    try:
        return _call(own, args, kwargs, tell, alone=alone)
    finally:
        result.is_read = False
        if take is not None and _factory_of(cursor) is take:
            _set_factory(cursor, factory)


def _connection(cursor):
    try:
        return _connection_of(cursor)
    except AttributeError:
        return None                                          # a class of the app has not called the `__init__` of this one


# ---- What the app gets in place of the library's own

class _Bare:
    __slots__ = ()


def _named(step):
    """For a step that can say that an attribute is not there. Python says the name of a class in C with its module, and the name of ours without it."""
    def named(self, *args):
        __traceback_hide__ = True
        try:
            return step(self, *args)
        except AttributeError as error:
            its, text = type(self), str(error)
            name = its.__name__
            if text.startswith(f"'{name}' object has no "):
                try:
                    step(_Bare(), *args)
                except AttributeError as other:              # of a class that changes nothing itself Python can say more
                    name, text = _Bare.__name__, str(other)
            error.args = text.replace(f"'{name}' object ", f"'{its.__module__}.{its.__name__}' object ", 1),
            raise
    return named


_NAMED = {'__getattr__': _named(object.__getattribute__), '__setattr__': _named(object.__setattr__), '__delattr__': _named(object.__delattr__)}


def _unnamed(ours):
    """The app derives a class from this one. Python says the name of that as it does without the tool, and a `__getattr__` would let a property of it that
    fails run twice: from now on both do without."""
    for name in _NAMED:
        try:
            delattr(ours, name)
        except AttributeError:                               # another class was there first
            pass


class Cursor(plain.Cursor):
    __doc__ = plain.Cursor.__doc__
    __module__ = plain.Cursor.__module__
    __slots__ = ('_but_why',)                                # the `_Result` that the app may still read
    __getattr__, __setattr__, __delattr__ = _NAMED.values()

    def __init_subclass__(cls, **kwargs):
        __traceback_hide__ = True
        _unnamed(Cursor)
        super().__init_subclass__(**kwargs)

    def execute(self, *args, **kwargs):
        __traceback_hide__ = True
        return _execute(self, super().execute, args, kwargs)

    def executemany(self, *args, **kwargs):
        __traceback_hide__ = True
        return _execute_many(self, super().executemany, args, kwargs)

    def executescript(self, *args, **kwargs):
        __traceback_hide__ = True
        return _execute_script(self, super().executescript, args, kwargs)

    def fetchone(self, *args, **kwargs):
        __traceback_hide__ = True
        return _fetch(self, super().fetchone, args, kwargs, lambda row: () if row is None else (row,), lambda row: row is None)

    def fetchmany(self, *args, **kwargs):
        __traceback_hide__ = True
        size = args[0] if args else kwargs.get('size', _size_of(self))
        return _fetch(self, super().fetchmany, args, kwargs, lambda rows: rows, lambda rows: type(size) is int and len(rows) < size)

    def fetchall(self, *args, **kwargs):
        __traceback_hide__ = True
        return _fetch(self, super().fetchall, args, kwargs, lambda rows: rows, lambda _: True)

    def __next__(self):
        __traceback_hide__ = True
        if not is_on() or _held(_result_at, self) is None:
            return super().__next__()
        return _fetch(self, super().__next__, (), {}, lambda row: (row,), lambda _: False)

    def close(self, *args, **kwargs):
        __traceback_hide__ = True
        return _close(self, super().close, args, kwargs)


def _setting(name):
    """An attribute of a connection that ends the open transaction when it is set to some values."""
    own = getattr(plain.Connection, name)

    def change(self, value):
        __traceback_hide__ = True
        _end(self, own.__set__, (self, value), {}, 'commit', begins_next=False)
    return property(own.__get__, change, own.__delete__, own.__doc__)


class Connection(plain.Connection):
    __doc__ = plain.Connection.__doc__
    __module__ = plain.Connection.__module__
    __slots__ = ('_but_why',)                                # its `_File`, or None
    __getattr__, __setattr__, __delattr__ = _NAMED.values()

    def __init_subclass__(cls, **kwargs):
        __traceback_hide__ = True
        _unnamed(Connection)
        super().__init_subclass__(**kwargs)

    def __init__(self, *args, **kwargs):
        __traceback_hide__ = True
        super().__init__(*args, **kwargs)
        quietly(_opened, self, args, kwargs)

    def cursor(self, *args, **kwargs):
        __traceback_hide__ = True
        return super().cursor(*args, **kwargs) if args or kwargs else super().cursor(Cursor)

    # The library makes a cursor for these three without asking a `cursor` of the app's class.
    def execute(self, *args, **kwargs):
        __traceback_hide__ = True
        return plain.Connection.cursor(self, Cursor).execute(*args, **kwargs)

    def executemany(self, *args, **kwargs):
        __traceback_hide__ = True
        return plain.Connection.cursor(self, Cursor).executemany(*args, **kwargs)

    def executescript(self, *args, **kwargs):
        __traceback_hide__ = True
        return plain.Connection.cursor(self, Cursor).executescript(*args, **kwargs)

    def commit(self, *args, **kwargs):
        __traceback_hide__ = True
        return _end(self, super().commit, args, kwargs, 'commit')

    def rollback(self, *args, **kwargs):
        __traceback_hide__ = True
        return _end(self, super().rollback, args, kwargs, 'rollback')

    def __exit__(self, *args, **kwargs):
        __traceback_hide__ = True
        return _end(self, super().__exit__, args, kwargs, 'commit' if args and args[0] is None else 'rollback')

    def close(self, *args, **kwargs):
        __traceback_hide__ = True
        session = _held(_session_at, self)
        if session is None:
            return super().close(*args, **kwargs)
        try:
            quietly(session.leaves, self)
            result = _end(self, super().close, args, kwargs, 'rollback', begins_next=False)
        except BaseException:                                # also Ctrl+C while it waits for a question of ours
            quietly(asking.opened, session.db, id(session))      # it still is
            raise
        quietly(session.left)
        _session_at.__set__(self, None)
        return result

    def deserialize(self, *args, **kwargs):
        __traceback_hide__ = True
        result = super().deserialize(*args, **kwargs)
        _session_at.__set__(self, None)                      # from now on it is a database in memory
        return result

    isolation_level = _setting('isolation_level')
    if hasattr(plain.Connection, 'autocommit'):
        autocommit = _setting('autocommit')


_result_at, _session_at = vars(Cursor)['_but_why'], vars(Connection)['_but_why']


@wraps(plain.connect)
def connect(*args, **kwargs):
    __traceback_hide__ = True
    if len(args) < 6:                                        # the sixth would be the app's own factory
        kwargs.setdefault('factory', Connection)
    return plain.connect(*args, **kwargs)


# A warning of the library points some frames up. Python does not count those whose file has "importlib" and "_bootstrap" in its name, so it points to
# the line of the app.
def _uncounted(code):
    inner = tuple(_uncounted(one) if type(one) is CodeType and one.co_name in ('noted', 'take') else one for one in code.co_consts)
    return code.replace(co_filename='<but_why/sqlite.py, passed over like importlib._bootstrap>', co_consts=inner)


for _function in (_call, _execute, _execute_many, _execute_script, _fetch, _end, _close, _noted, connect, *vars(Cursor).values(), *vars(Connection).values()):
    if type(_function) is FunctionType:
        _function.__code__ = _uncounted(_function.__code__)
