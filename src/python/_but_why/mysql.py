"""
Watches PyMySQL and mysqlclient. Their classes stay what they are: the tool stands around some of their methods, and calls each of them once, with the
arguments of the app. What it does itself stands in `quietly`. The rules for MySQL are those of src/preload/mysql.ts.
"""
import os
import re
from collections import namedtuple
from datetime import date, datetime, time, timedelta
from decimal import Decimal
from functools import lru_cache, partial, wraps
from gc import get_referents
from importlib import import_module
from json import dumps, loads
from socket import AF_INET, SHUT_RDWR, SOCK_STREAM, fromfd, socket
from string import ascii_lowercase, ascii_uppercase
from sys import modules
from time import monotonic
from types import FunctionType, ModuleType
from uuid import UUID
from weakref import ref

from . import asking
from .guard import is_on, quietly, when_off
from .link import announce, send
from .site import place_now
from .sqltext import UNKNOWN, changes_tables, for_driver
from .statement import MAX_ROWS, MAX_SETS, Session, Statement, begun, ended
from .values import LONGEST, packed

LIMIT = 1.8                                                  # s for one question. `asking` gives up after 2, and our connection must not hold anything then
REMEMBERED = 20_000                                          # letters of a text whose reading is remembered
DOCUMENTS = 30_000                                           # letters of JSON that are read in one result: the app waits for that
_IN_TRANSACTION = 1                                          # of the status that MySQL sends with an answer
_JSON, _TIME = 245, 11                                       # types of columns
_DATES = frozenset((7, 10, 12, 14))


# ---- What the text of a query says

_NEXT = re.compile(r'[\w$\u0080-\U0010ffff]+|[^\s\w$\u0080-\U0010ffff]', re.A)
_ENDS = {"'": re.compile(r"\\[\s\S]|''?"), '"': re.compile(r'\\[\s\S]|""?'), '`': re.compile('``?')}
_LINE = re.compile(r'#|--(?:\s|$)')
_RUNS = re.compile(r'/\*M?!\d*|\*/')                         # what stands behind it is a part of the statement, so only the signs are left out


def _tokens(text):
    """The parts of a text without its comments, and where each begins. word: a name, a key word or a number. quoted: a name in backticks. text. sign: one character of anything else."""
    at = 0
    while found := _NEXT.search(text, at):
        value, start, at = found[0], found.start(), found.end()
        if value in _ENDS:
            at = next((end.end() for end in _ENDS[value].finditer(text, at) if end[0] == value), len(text))
            yield ('quoted', text[start + 1:at - 1].replace('``', '`'), start) if value == '`' else ('text', '', start)
        elif _LINE.match(text, start):
            at = text.find('\n', start) + 1 or len(text)
        elif runs := _RUNS.match(text, start):
            at = runs.end()
        elif text.startswith('/*', start):
            at = text.find('*/', start + 2) + 2
            if at == 1:
                return
        else:
            yield ('word' if value[0] in '$_' or value[0].isalnum() or value[0] >= '\x80' else 'sign'), value, start


def _remembered(step):
    """An app sends the same few texts again and again."""
    kept = lru_cache(200)(step)
    return lambda text: (kept if len(text) <= REMEMBERED else step)(text)


_WORDS = 12                                                  # more than any statement here needs


@_remembered
def _statements(text):
    """How each statement of a text begins, in small letters, and its text."""
    statements, words = [], None
    for kind, value, at in _tokens(text):
        if kind == 'sign' and value == ';':
            words = None
        elif words is None:
            words = [] if value == '(' and kind == 'sign' else [value.lower()]          # `(select …) union …`
            statements.append((words, at))
        elif len(words) < _WORDS and (words or value != '('):
            words.append(value.lower())
        elif ';' not in text:
            break
    ends = [at for _, at in statements[1:]] + [len(text)]
    return [(tuple(words), text[at:end]) for (words, at), end in zip(statements, ends)]


_Word = namedtuple('_Word', 'state savepoint chain')


def _word_of(words):
    """What a statement does to the transaction. None: it is none of the words for that."""
    first, second = (*words, '', '')[:2]
    is_to = first == 'rollback' and 'to' in words
    state = 'begin' if first == 'begin' and second != 'not' or first == 'start' and second == 'transaction' else 'rollback-to' if is_to else first if first in ('savepoint', 'commit', 'rollback') \
        else 'release' if first == 'release' and second == 'savepoint' else None
    is_named = state in ('savepoint', 'release', 'rollback-to')
    return state and _Word(state, words[-1] if is_named else None, not is_named and 'and chain' in ' '.join(words))


_SMALL = str.maketrans(ascii_uppercase, ascii_lowercase)


def _last_name(text):
    """The savepoint that the first statement names, in its own letters but for A to Z: for other letters Python and MySQL do not have the same small ones.
    '': nobody can tell."""
    name = ''
    for kind, value, _ in _tokens(text):
        if kind == 'sign' and value == ';':
            break
        name = value
    return '' if '\ufffd' in name else name.translate(_SMALL)                          # a letter that could not be read


def _can_be(one, other):
    """Whether MySQL can take two names for the same. It compares one letter with one letter, and `ı` and `ş` are `i` and `s` for it. Which letters outside ASCII
    are the same is not known here: any of them may be."""
    return len(one) == len(other) and all(first == second or not (first + second).isascii() for first, second in zip(one, other))


# What another statement than these words does to the open transaction. COMMITS: MySQL always commits it first. MAY_COMMIT: sometimes, and nobody says so.
# ANYTHING: it runs other statements, which can also begin one.
COMMITS, MAY_COMMIT, ANYTHING = 1, 2, 3
_ALWAYS = frozenset('alter cache check create drop grant optimize rename repair revoke truncate'.split())
_SOMETIMES = frozenset('binlog change clone flush import install purge reset restart shutdown start stop uninstall unlock'.split())
_NEVER = frozenset("""select with insert replace update delete load table values handler do set show explain describe desc help use prepare deallocate signal resignal get kill
  checksum analyze lock""".split())
_OPENS = frozenset('select with insert replace update delete load table values handler'.split())         # without `autocommit`
_TAKES_ALL_BACK = frozenset((1213, 1206, 1020))              # a deadlock, a full table of locks, and in MariaDB a row that somebody else has changed
_TIMEOUT, _NOT_SQL, _NOT_NOW = 1205, 1064, 2014              # of a lock. 2014: mysqlclient refuses, because the app has not read all results yet
_LOST = frozenset((1053, 1927, 2006, 2013, 2055, 3169, 4031))                          # the connection
_LATE = frozenset((3024, 1969))                              # our own limit on the server, in MySQL and in MariaDB


def _effect_of(words):
    """None: it leaves the transaction as it is, or is one of the words of `_word_of`."""
    first, second = (*words, '', '')[:2]
    if first in _ALWAYS:
        if second in ('temporary', 'prepare') or words[1:4] == ('or', 'replace', 'temporary'):
            return None
        return MAY_COMMIT if second in ('instance', 'resource') else COMMITS
    if first == 'lock':
        return MAY_COMMIT if second == 'instance' else COMMITS
    if first == 'load' and second == 'index' or first == 'analyze' and second in ('table', 'tables', 'local', 'no_write_to_binlog'):
        return COMMITS
    if first in _SOMETIMES or first == 'set' and second in ('password', 'default', 'role', 'resource'):
        return MAY_COMMIT
    return None if first in _NEVER or _word_of(words) or not words else ANYTHING


def _can_end(words, text):
    """Whether a statement can begin or end a whole transaction."""
    word = _word_of(words)
    return not word.savepoint if word else _effect_of(words) is not None or words[:1] == ('set',) and 'autocommit' in text.lower()


def _temporary_table(words):
    """The name of the table that a statement makes for this connection alone."""
    if words[:3] != ('create', 'temporary', 'table'):
        return None
    name, dot, last = (*(words[6:] if words[3:4] == ('if',) else words[3:]), '', '', '')[:3]
    return last if dot == '.' else name


# What can stand in front of a name without being the table that gets this name.
_KEY_WORDS = frozenset("""from join straight_join update into table tables select distinct distinctrow all by where and or xor on set in not like between is case when then else
  having limit offset using interval exists any some of ignore delayed low_priority high_priority quick only values value div mod regexp rlike escape separator for key index
  primary unique returning over partition order group window end natural inner cross left right outer lateral delete insert replace with recursive duplicate default collate binary""".split())
_parts = _remembered(lambda text: [(kind, value) for kind, value, _ in _tokens(re.sub(r'%(?:\([^)]*\))?s', '?', text))])


def _is_read_directly(text, schema, table, org_table, database):
    """
    Whether the statement itself reads `org_table` under the name `table`. When the rows come out of a subquery, a WITH or a view that MySQL
    keeps apart, it names the table far inside, but the column as it is called outside. That can be the name of any other column.
    """
    name, real, place, parts = table.lower(), org_table.lower(), schema.lower(), _parts(text)
    nothing = ('', '')
    is_word = lambda part, word: part[0] == 'word' and part[1].lower() == word
    has_with = any(is_word(part, 'with') for part in parts)
    is_named, is_in_place = False, place == (database or '').lower()
    for i, (kind, value) in enumerate(parts):
        if kind not in ('word', 'quoted'):
            continue
        after, last = parts[i + 1] if i + 1 < len(parts) else nothing, parts[i - 1] if i else nothing
        if value.lower() == place and after[1] == '.':
            is_in_place = True
        if value.lower() != name or after[1] == '.':
            continue
        if has_with and (is_word(after, 'as') and parts[i + 2:i + 3] == [('sign', '(')] or after[1] == '(' and (last[1] == ',' or is_word(last, 'with') or is_word(last, 'recursive'))):
            return False
        before = (parts[i - 2] if i > 1 else nothing) if is_word(last, 'as') else last
        if before == ('sign', ')'):
            return False
        is_behind_name = before[0] == 'quoted' or before[0] == 'word' and before[1].lower() not in _KEY_WORDS
        if is_behind_name and before[1].lower() != real:
            return False
        if is_behind_name or name == real:
            is_named = True
    return is_named and is_in_place


_USE = re.compile(r'\s*use\s+(?:`((?:[^`]|``)+)`|([^\s;`]+))', re.I)
_PLAIN = re.compile(r'''(['"])([^'"\\]*)\1(?!['"])''')
_IN_FOUR_BYTES = re.compile(r'\\ud[89ab]')                   # as `json` writes such a sign
_ALL_OTHERS = frozenset(('global', 'persist', 'persist_only'))
_LETTERS = frozenset(('names', 'character set', 'character_set_client', 'character_set_results', 'character_set_connection', 'collation_connection'))


@_remembered
def _set_in(text):
    """What a `set` sets for its own connection, in that order: each name, and the word or the text that it gets. '': the text does not say what that is."""
    parts, depth, found, is_ours = [[]], 0, [], True
    for kind, value, at in [*_tokens(text)][1:]:
        sign = value if kind == 'sign' else ''
        if sign == ';':
            break
        depth += (sign == '(') - (sign == ')')
        if sign == ',' and not depth:
            parts.append([])
        else:
            parts[-1].append((kind, value, at))
    for part in parts:
        values, first = [value.lower() for _, value, _ in part] + [''] * 4, 0
        if values[0] in _ALL_OTHERS or values[0] in ('session', 'local'):
            is_ours, first = values[0] not in _ALL_OTHERS, 1                             # for what stands behind it in the text too
        is_this = is_ours
        if values[first:first + 2] == ['@', '@']:            # one `@`: a variable of the app
            first += 2
            is_this = values[first] not in _ALL_OTHERS
            first += 2 if values[first + 1] == '.' else 0
        name, rest = values[first], first + 1
        is_two = name in ('character', 'char') and values[rest] == 'set'
        if is_two or name in ('names', 'charset'):
            name, rest, is_this = 'names' if name == 'names' else 'character set', rest + is_two, True                  # always for this connection
            part = part[:-2] if values[len(part) - 2] == 'collate' else part
        elif values[rest] in (':', '='):
            rest += 1 + (values[rest] == ':')
        else:
            continue
        kind, value, at = part[rest] if len(part) == rest + 1 else ('sign', '', 0)
        if kind == 'text':
            value = (_PLAIN.match(text, at) or ('', '', ''))[2]
        if is_this:
            found.append((name, kind, '' if kind == 'sign' else value))
    return found


def _has_wide(text, params):
    """Whether one of them holds a sign that utf8mb3 does not have. One by one: all of them together can be too long for `packed`."""
    parts = params.values() if isinstance(params, dict) else params if isinstance(params, (list, tuple)) else (params,)
    return any(_IN_FOUR_BYTES.search(dumps(one)) for one in (text, *map(packed, parts)))


def _says_losses(version):
    """Whether the server warns when it puts a `?` in the place of a letter that the character set of the connection does not have."""
    found = re.match(r'(\d+)\.(\d+)\.(\d+)', version)
    return found is not None and 'mariadb' not in version.lower() and tuple(map(int, found.groups())) >= (8, 0, 17)


def _is_plain_mode(words):
    """As in rules.ts."""
    return re.search(r'STRICT_(?:TRANS|ALL)_TABLES|TRADITIONAL', words, re.I) is not None and not re.search(r'ANSI|NO_BACKSLASH_ESCAPES', words, re.I)


def _keeps_mode(text):
    """Many apps only take one word out of the mode that the server has."""
    if re.search(r'\bsql_mode\s*:?=[\s\w(]*@@(?:\w+\.)?sql_mode\b', text, re.I):
        return not re.search(r'STRICT_|TRADITIONAL|ANSI|NO_BACKSLASH', text, re.I)
    return _is_plain_mode(text)


def _charset_of(name):
    """None: it has every letter."""
    name = str(name or 'utf8mb4').lower()
    return {'utf8mb4': None, 'default': None, 'utf8': 'utf8mb3'}.get(name, name)


# ---- Values

_HAS_OFFSET = re.compile(r'\s*\d{4}-\d\d?-\d\d?[ T]\d\d?:\d\d.*[+-]\d\d:\d\d\s*$')
_SENT = frozenset((bool, int, float, Decimal, date, datetime, time, timedelta, UUID))
_TOO_LONG = ' ' * (LONGEST + 1)                              # `packed` says that it was cut


def _clock(value, digits=None):
    """A time as MySQL writes it. `digits`: of the part of a second."""
    if type(value) is time:
        value = timedelta(hours=value.hour, minutes=value.minute, seconds=value.second, microseconds=value.microsecond)
    if type(value) is not timedelta:
        return value
    micros = value // timedelta(microseconds=1)
    seconds, rest = divmod(abs(micros), 1_000_000)
    digits = (6 if rest else 0) if digits is None or digits > 6 else digits
    return f"{'-' if micros < 0 else ''}{seconds // 3600:02}:{seconds // 60 % 60:02}:{seconds % 60:02}" + (f'.{rest:06}'[:digits + 1] if digits else '')


def _document(value, room):
    """JSON goes as what it holds: the history does not take it, and looks for secrets in it. `room`: how many letters of this result may still be read. The
    first document is read in any case."""
    if len(value) > (LONGEST if room[0] == DOCUMENTS else room[0]):
        return _TOO_LONG
    room[0] -= len(value)
    try:
        value = loads(value)
    except ValueError:
        pass
    return value if type(value) in (dict, list) else [value]


def _is_same(one, other):
    """PyMySQL can be there twice: Django asks it for `MySQLdb.converters`, and Python loads that file once more under the new name."""
    return one is other or type(one) is type(other) is FunctionType and one.__code__ == other.__code__


# ---- The two libraries

# `fields`: names of the columns. `sources`: as `Statement.fields` takes them. `affected`: rows, also those of a result.
# `status`: None if the library does not tell it. `has_more`: results.
_Answer = namedtuple('_Answer', 'fields sources rows affected info new_id warned status has_more')
_KEPT = ('host', 'user', 'password', 'port', 'unix_socket', 'named_pipe', 'bind_address', 'read_default_file', 'read_default_group', 'auth_plugin', 'auth_plugin_map', 'compress',
         'server_public_key', 'server_public_key_path', 'ssl', 'ssl_mode', 'ssl_ca', 'ssl_cert', 'ssl_key', 'ssl_key_password', 'ssl_disabled', 'ssl_verify_cert', 'ssl_verify_identity')


class _Library:
    def __init__(self, connections: ModuleType):
        self.connections, self.error = connections, connections.Connection.Error
        conversions = import_module('.converters', connections.__package__).conversions
        self.encoders = {kind: step for kind, step in conversions.items() if type(kind) is not int}      # as they are before the app changes them
        self.decoders = {kind: _steps(step) for kind, step in conversions.items() if type(kind) is int}
        # Not wrapped: nothing of our own connections is told.
        self.own = type('Connection', (connections.Connection,), {'__init__': connections.Connection.__init__, 'close': self.closer(connections.Connection.close)})

    def closer(self, close):
        return close

    def is_plain(self, kind, step) -> bool:
        """Whether what comes out of this step says the same as the table: it is the one of the library for this type of column, or none. Or the one of Django."""
        return any(step is one for one in (None, str, bytes)) or any(_is_same(step, one) for one in self.decoders.get(kind, ())) \
            or kind == _TIME and step is getattr(modules.get('django.db.backends.utils'), 'typecast_time', None)

    def sent(self, encoders, value):
        """A value as it gets to MySQL. UNKNOWN: a function of the app writes it, or nobody can tell."""
        kind, same = type(value), partial(self.sent, encoders)
        if issubclass(kind, str):
            return UNKNOWN if _HAS_OFFSET.match(str.__str__(value)) else value          # MySQL moves it into the time zone of the session
        if value is None or issubclass(kind, (bytes, bytearray)):
            return value
        if kind is tuple or kind is list:
            return kind(map(same, value))
        if (kind is set or kind is frozenset) and self.is_pure:
            return list(map(same, value))
        if kind not in _SENT or not _is_same(encoders.get(kind), self.encoders.get(kind)):
            return UNKNOWN
        if kind is datetime:
            return value.replace(tzinfo=None)                # neither library sends it
        if kind is time and value.tzinfo is not None:
            return UNKNOWN
        return int(value) if kind is bool else _clock(value) if kind is timedelta else value

    def readers(self, columns):
        """For each column what makes of a value what is told. None: it goes as it is. `columns`: of each its type, its digits, its steps and whether None says NULL."""
        room = [DOCUMENTS]
        return [self.reader(room, *column) for column in columns]

    def reader(self, room, kind, digits, steps, is_null):
        if not all(self.is_plain(kind, step) for step in steps):
            return lambda value: None if value is None else UNKNOWN
        if kind == _TIME:
            return lambda value: _clock(value, digits)
        if kind == _JSON:
            return lambda value: _document(value, room) if type(value) in (str, bytes) else value
        if kind in _DATES and not is_null:
            return lambda value: UNKNOWN if value is None else value                   # a date that Python does not have, like 0000-00-00
        return None

    def connect(self, settings, database, is_maria):
        """A connection of our own, for the questions of the collector. Every value comes as a text."""
        if settings is None:
            raise asking.Failed('no way', 'The app has opened the connection itself')
        began = monotonic()
        try:
            connection = self.own(**settings, **self.only_one, database=database or '', charset='utf8mb4', conv=self.encoders, autocommit=True,
                                  connect_timeout=self.limit, read_timeout=self.limit, write_timeout=self.limit)
            # For a process that stands still in a debugger before our `commit`: the server ends the connection.
            connection.cursor().execute(f"set session wait_timeout = 2{f', max_statement_time = {LIMIT}' if is_maria else ''}")
            return connection
        except self.error as error:
            code, _ = _failed(error, began)
            raise asking.Failed(code, f'Could not connect: {type(error).__name__}') from None

    def stop(self, connection):
        """Called from another thread. Windows lets a question wait on all the same, for its own limit or until the server hangs up."""
        its = self.socket_of(connection)
        if its is not None:
            socket.shutdown(its, SHUT_RDWR)                  # not the method of a TLS socket, which would go on without TLS

    def run(self, is_maria, connection, sql, params):
        sql, params = for_driver(sql, params, '?')
        if not is_maria:
            sql = re.sub(r'^select\b', f'select /*+ max_execution_time({LIMIT * 1000:.0f}) */', sql)
        cursor, began, answer = connection.cursor(), monotonic(), None
        try:
            cursor.execute('start transaction read only')
            cursor.execute(sql, params or None)
            answer = [[value.decode('utf-8', 'replace') if type(value) is bytes else value for value in row] for row in cursor.fetchall()]
        except self.error as error:
            raise asking.Failed(*_failed(error, began, connection)) from None
        finally:
            try:
                cursor.execute('commit')
            except self.error:
                pass                                         # the connection is gone, and the next question says so
        return answer


_steps = lambda step: [one[1] if isinstance(one, tuple) else one for one in step] if isinstance(step, (list, tuple)) else [step]

# What `inPostgres` in mysql-reader.ts makes of these, and of the end of a connection.
_CODES = {1045: '28000', 1044: '42000', 1049: '3D000', 1054: '42703', 1146: '42P01', 1792: '25006', 2002: '08001', 2003: '08001', 2005: '08001', **dict.fromkeys(_LOST, '08006')}


def _failed(error, began, connection=None):
    """The code and the message of an error on a connection of our own. Raises if it is none, but the end of our patience."""
    number, message = _failure_of(error)
    if number in _LATE or 2000 <= number < 3000 and monotonic() - began > LIMIT * 0.9:
        raise asking.NoAnswer from None
    state = getattr(error, 'sqlstate', None) or (connection.sqlstate() if hasattr(connection, 'sqlstate') else None)
    return _CODES.get(number, state), re.sub(r"'[^']*'@'[^']*'", '…', message)


def _failure_of(error):
    """The number and the message. For a message that is no UTF-8 mysqlclient leaves an empty place in `args`, and a process that reads this place, compares or
    copies it dies. `get_referents` only names what is there, in any order."""
    there = get_referents(error.args)
    if len(there) < len(error.args):
        number, message = next((one for one in there if type(one) is int), 0), None
    else:
        number, message = (*error.args, None, None)[:2]
    return number if type(number) is int else 0, message if type(message) is str and message else type(error).__name__


class _PyMySQL(_Library):
    is_pure, limit, only_one = True, LIMIT, {}

    def settings_of(self, connection, args, settings):
        """What a second connection needs, where this one leads to, and its database."""
        user, database = (one.decode('utf-8', 'replace') if isinstance(one, bytes) else one for one in (connection.user, connection.db))
        return settings, f'{user}@{connection.unix_socket or f"{connection.host}:{connection.port}"}', database

    def charset_of(self, connection):
        return connection.charset

    def answer_of(self, connection, cursor, line, text):
        """None: the rows are still on the server, and only the app gets them."""
        result = connection._result
        if result is None or result.unbuffered_active:
            return None
        if result.description is None:
            return _Answer(None, None, (), result.affected_rows, result.message, result.insert_id, result.warning_count, result.server_status, result.has_next)
        readers = self.readers((field.type_code, field.scale, [step], True) for field, (_, step) in zip(result.fields, result.converters))
        sources = None if result.has_next else [line.source_of(text, field) for field in result.fields]
        return _Answer([field.name for field in result.fields], sources, _told_rows(result.rows, readers), len(result.rows), None, None, result.warning_count, None, result.has_next)

    def warnings_of(self, line, connection):
        return line.warnings

    def state_of(self, connection):
        """Of the last result: whether more come, and the status if the server has told it."""
        result = connection._result
        return (True, None) if result is None else (bool(result.has_next), result.server_status)

    def socket_of(self, connection):
        return connection._sock


class _Mysqlclient(_Library):
    is_pure, limit = False, 2                                # it takes only whole seconds

    def __init__(self, connections):
        super().__init__(connections)
        # Older versions have no such setting.
        self.only_one = {'multi_statements': False} if 'multi_statements' in connections.Connection.__init__.__code__.co_consts else {}

    def closer(self, close):
        def closes_both(connection):
            its, connection.socket = getattr(connection, 'socket', None), None
            if its is not None:
                its.close()
            close(connection)
        return closes_both

    def connect(self, settings, database, is_maria):
        connection = super().connect(settings, database, is_maria)
        try:
            connection.socket = fromfd(connection.fileno(), AF_INET, SOCK_STREAM)      # a second handle: the connection itself is only for its own thread
        except OSError:
            connection.socket = None                         # a named pipe. Its own limit ends a question then
        return connection

    def socket_of(self, connection):
        return connection.socket

    def settings_of(self, connection, args, settings):
        names = ('host', 'user', 'password', 'database', 'port', 'unix_socket', 'conv', 'connect_timeout', 'compress', 'named_pipe', 'init_command',
                 'read_default_file', 'read_default_group')
        settings.update(zip(names, args))
        found = {**_from_file(settings), **{name: value for name, value in settings.items() if value}}
        host = found.get('host') or (connection.get_host_info().partition(' ')[0] if settings.get('read_default_group') else 'localhost')
        place = found.get('unix_socket') or f"{host}:{found.get('port') or connection.port or 3306}"
        return settings, f"{found.get('user', '')}@{place}", found.get('database')

    def charset_of(self, connection):
        return connection.character_set_name()

    def answer_of(self, connection, cursor, line, text):
        if connection.field_count() and (cursor is None or cursor._result is not None):
            return None
        # Older versions do not say whether more results come.
        has_more, count = bool(connection.more_results()) if hasattr(connection, 'more_results') else len(_statements(text)) > 1, connection.warning_count()
        if not connection.field_count():
            return _Answer(None, None, (), connection.affected_rows(), connection.info(), connection.insert_id(), count, None, has_more)
        # `longest`: of the texts that the server has sent for this column. With one row it says whether there was one.
        is_alone = len(cursor._rows) == 1
        readers = self.readers((kind, digits, _steps(connection.converter.get(kind)), can_be_null and not (is_alone and longest))
                               for _, kind, longest, _, _, digits, can_be_null in cursor.description)
        rows = cursor._rows[:MAX_ROWS + 1]
        if rows and isinstance(rows[0], dict):               # two columns with one name can have become one
            rows = [tuple(dict.values(row)) if len(row) == len(readers) else (UNKNOWN,) * len(readers) for row in rows]
        return _Answer([name for name, *_ in cursor.description], None, _told_rows(rows, readers), len(cursor._rows), None, None, count, None, has_more)

    def warnings_of(self, line, connection):
        return connection.warning_count()

    def state_of(self, connection):
        return bool(connection.more_results()) if hasattr(connection, 'more_results') else False, None


def _told_rows(rows, readers):
    rows = rows[:MAX_ROWS + 1]
    return [[read(value) if read else value for read, value in zip(readers, row)] for row in rows] if any(readers) else rows


def _from_file(settings):
    """Where the option file of the app leads, as the C library reads it. Nothing else of it is looked at."""
    file, found, group = settings.get('read_default_file'), {}, None
    if not file:
        return found
    try:
        with open(os.path.expanduser(file), encoding='utf-8', errors='replace') as lines:
            for line in lines:
                if section := re.match(r'\s*\[([^\]]+)\]', line):
                    group = section[1]
                elif group in ('client', settings.get('read_default_group')) and (option := re.match(r'''\s*(host|port|user|database|socket)\s*=\s*(["']?)(.*?)\2\s*$''', line)):
                    found['unix_socket' if option[1] == 'socket' else option[1]] = option[3]
    except (OSError, TypeError):
        pass
    return found


# ---- A connection of the app

_lines: dict[int, '_Line'] = {}                              # by the id of the connection
_told: dict[str, dict | None] = {}                           # the databases that the collector knows of from this process, and how to get there


def _line_of(connection):
    """None: not watched, or the tool is off."""
    line = _lines.get(id(connection)) if is_on() else None
    return line if line is not None and line.connection() is connection else None


def _forget(_reason=None):
    _lines.clear()
    _told.clear()


def _in_child():
    _told.clear()
    for line in _lines.values():
        line.tx, line.cut = None, []                         # they belong to the process that was copied


when_off(_forget)
if hasattr(os, 'register_at_fork'):
    os.register_at_fork(after_in_child=_in_child)

# `many`: the sets of an `executemany` of which the driver has made this one text. `is_silent`: there were too many before it.
_Asked = namedtuple('_Asked', 'text params place many is_silent', defaults=(None, False))


class _Line(Session):
    """What the tool knows of a connection. `zone` None: as the server sets it. `own_mode`, `own_steps`, `charset`: see `Session` in src/preload/mysql.ts.
    `written`, `read`, `kept`: the character set in which the library writes, the one in which the server reads it, and the one into which it puts what it has read. '': nobody knows."""

    def __init__(self, library: _Library, connection, args: tuple, kwargs: dict):
        super().__init__('', 'mysql')
        self.library, self.connection = library, ref(connection, lambda _, key=id(connection): quietly(_gone, key))
        given = {{'db': 'database', 'passwd': 'password'}.get(name, name): value for name, value in kwargs.items()}
        given, self.place, self.database = library.settings_of(connection, args, given)
        self.settings, self.given = {name: given[name] for name in _KEPT if given.get(name) is not None}, given
        self.asked = self.many = self.last = None            # what runs now, and the text whose later results the app has not seen yet
        self.is_busy = self.has_failed = False               # the library works for itself. A later result of `last` was an error
        self.begin_anew(connection)

    def begin_anew(self, connection):
        """What the library and the server set at the start of a connection."""
        self.tx, self.temporary, self.zone, self.is_known = None, set(), None, False
        self.warnings = 0                                    # with the last answer to a method of PyMySQL like `rollback`
        self.marks = None, {}                                # a transaction, and the names of the savepoints that it has set, the newest last. An object: nobody can tell the name
        self.cut = []                                        # transactions that a lock has perhaps ended: only a rollback is then sure
        self.is_doubtful = False                             # whether `tx` is a transaction at all: nobody knows whether the server has one open
        mode = self.given.get('sql_mode')
        self.own_mode, self.own_steps, self.auto = bool(mode) and not _is_plain_mode(str(mode)), False, False
        charset = self.library.charset_of(connection) if connection.open else None
        self.write_in(charset)
        if start := self.text_of(self.given.get('init_command')):
            for _, text in _statements(start):
                self.change(text)
            if not self.library.is_pure:
                self.write_in(charset)                       # it sets that once more behind the command of the app
        if connection.open:
            self.auto = bool(connection.get_autocommit())

    def introduce(self, again=False):
        """Before the first event under a name, and after every change of its tables."""
        self.db = f"python mysql://{self.place}/{self.database or ''}{f' in {self.zone}' if self.zone is not None else ''}" \
            f"{' in a mode of its own' if self.own_mode else ''}{' in steps of its own' if self.own_steps else ''}"
        if again or _told.get(self.db, _told) != self.settings or not asking.knows(self.db):
            if len(_told) >= asking.DATABASES:
                _told.clear()
            _told[self.db], library, connection = self.settings, self.library, self.connection()
            version = connection.get_server_info() if connection is not None and connection.open else ''
            is_maria = 'mariadb' in version.lower()
            asking.offer(self.db, {'dialect': 'mysql', 'database': self.database or None, 'zone': self.zone, 'isMaria': is_maria, 'ownMode': self.own_mode, 'ownSteps': self.own_steps},
                         partial(library.connect, self.settings, self.database, is_maria), partial(library.run, is_maria), library.stop)
        if not self.is_known:
            self.is_known = True
            asking.try_again(self.db)

    # ---- Before the library runs

    def text_of(self, query):
        if isinstance(query, str):
            return str.__str__(query)
        if isinstance(query, (bytes, bytearray)):
            try:
                return bytes(query).decode(self.connection().encoding, 'replace')
            except LookupError:                              # MySQL has character sets that Python does not know, like `binary`
                self.read = ''
                return bytes(query).decode('utf-8', 'replace')
        return None

    def note(self, cursor, query, params):
        many = self.many
        if many is None or many.cursor is not cursor:
            text = self.text_of(query)
            return None if text is None else _Asked(text, params, place_now(text))
        if query is not many.query:
            return _Asked(many.text, None, many.place, many)
        many.ran += 1                                        # one after the other
        return _Asked(many.text, params, many.place, is_silent=many.ran > MAX_SETS)

    def note_many(self, cursor, query, given):
        text = self.text_of(query)
        if text is None or type(given) in (list, tuple) and not given:                 # a class of the app can have an answer of its own to that
            return None
        return _Many(self, cursor, query, text, given)

    # ---- After it has run

    def answered(self, cursor, asked, sent):
        answer, was_auto = self.library.answer_of(self.connection(), cursor, self, asked.text), self.auto
        self.auto = bool(self.connection().get_autocommit())
        statements = _statements(asked.text)
        # A text with one answer is one statement: what stands behind a `;` in CREATE PROCEDURE has not run.
        is_several = answer.has_more if answer else len(statements) > 1
        statements = statements if is_several else statements[:1]
        words = statements[0][0] if statements else ()
        self.introduce()
        self.last = asked if is_several and asked.many is None else None
        is_open = None if is_several or not answer or answer.status is None else bool(answer.status & _IN_TRANSACTION)
        if is_several:
            self.follow_several(asked, answer, statements)
        elif _word_of(words):
            text = self.text_of(sent)                        # with its values: one can be a part of the name, or end the comment that it stands in
            words = next(iter(_statements(text)), ((),))[0]
            if word := _word_of(words):
                self.follow_word(word._replace(savepoint=word.savepoint and self.name_in(text)), is_open, answer.warned if answer else 0)
            else:
                self.follow(asked._replace(text=text, params=None), answer, words, is_open, was_auto)
        else:
            self.follow(asked, answer, words, is_open, was_auto)
        if changes_tables(asked.text) and (is_several or words[1:2] != ('temporary',)):
            self.introduce(again=True)
        for words, _ in statements:
            if name := _temporary_table(words):
                self.temporary.add(name)
        if any(words[:1] in (('set',), ('use',)) for words, _ in statements):
            for words, text in _statements(self.text_of(sent) or ''):                  # with its values
                if words[:1] in (('set',), ('use',)):
                    self.change(text)
            self.introduce()
        if any(words[:1] == ('execute',) for words, _ in statements):
            self.lose_letters()                              # of a text that was prepared: it can be a `set names`. What a procedure sets ends with it

    def name_in(self, text):
        """After `set names latin1` the server takes each byte for a letter, and `ş` is `ay`. Of what stands in ASCII it reads the same."""
        name = _last_name(text)
        return name if name.isascii() or self.is_alike() else ''

    def is_alike(self):
        """Whether the server reads the letters that the library has written. A sign that only utf8mb4 has is an error in utf8mb3."""
        return self.read == self.written or {self.read, self.written} == {None, 'utf8mb3'}

    def is_kept(self, text, params, warned):
        """Whether the server has each letter that it has read. It warns when it puts a `?` in the place of one. `warned` None: nobody knows."""
        if self.kept in (self.read, None) and warned == 0:
            return True
        if self.kept in (self.read, None, 'utf8mb3') and ('utf8mb3' not in (self.read, self.kept) or not _has_wide(text, params)):
            return True
        connection = self.connection()
        return warned == 0 and connection is not None and bool(connection.open) and _says_losses(connection.get_server_info())

    def follow_word(self, word, is_open, warned):
        if word.state == 'begin':
            self.end('commit')                               # of the one before
            if is_open is not False:
                begun(self)
        elif word.state in ('commit', 'rollback'):
            self.end(word.state, warned=warned)
            if word.chain if is_open is None else is_open:
                begun(self)
        else:
            if word.state == 'savepoint' and not self.auto:
                begun(self)
            self.end(word.state, word.savepoint, warned)

    def follow(self, asked, answer, words, is_open, was_auto):
        effect = _effect_of(words)
        if effect == ANYTHING:
            self.tx = None
            self.tell(asked, answer, words)                  # a CALL only says that some table may have changed, and that is true whatever became of it
            return self.forget(is_open)
        if effect == COMMITS and (words[0] == 'lock' or not is_open) or self.auto and not was_auto:
            self.end('commit')
        elif is_open is False or effect and not (is_open and effect == MAY_COMMIT) and (self.tx or self.cut):
            self.forget(is_open)
        if not self.auto and words[:1] and words[0] in _OPENS if is_open is None else is_open:
            begun(self)
        if is_open is not None:
            self.is_doubtful = False
        self.tell(asked, answer, words)

    def follow_several(self, asked, answer, statements):
        """Nobody can tell yet whether all of them have run, and which one gave what."""
        is_changed = any(_word_of(one[0]) or _can_end(*one) for one in statements)
        if is_changed:
            self.tx = None                                   # the text has a transaction for itself, and nothing says how it ends
            begun(self)
        elif not self.auto:
            begun(self)
        knows_place = not any(words[:1] == ('use',) for words, _ in statements)
        if not knows_place:
            self.temporary.add('')                           # in every text
        self.tell(asked, answer, ('several',))
        if not knows_place:
            self.temporary.discard('')
        if is_changed:
            self.forget()

    def went_on(self):
        """The next result of a text has come."""
        connection = self.connection()
        has_more, status = self.library.state_of(connection)
        self.auto = bool(connection.get_autocommit())
        if has_more:
            return
        self.last = None
        if status is not None:
            self.is_doubtful = False
            if status & _IN_TRANSACTION:
                begun(self)
            else:
                self.tx = None

    def forget(self, is_open=None):
        """Nobody knows what became of the transaction, or whether there is one. What is written from now on gets another one."""
        self.tx, self.is_doubtful, self.cut = None, False, []
        if is_open or is_open is None and self.auto:
            begun(self)
            self.is_doubtful = not is_open

    def end(self, state, savepoint=None, warned=0):
        """`state` is what the server has done. It may have had nothing to take back: then each write was saved by itself. `warned`: of this. What was written into
        a table without transactions stays after a rollback, and the server only says that there is such a row."""
        if self.marks[0] != self.tx:
            self.marks = self.tx, {}
        marks, found = self.marks[1], None
        if state == 'savepoint':
            marks.pop(savepoint, None)                       # this one takes the place of the other
            marks[savepoint or object()] = None              # a name in double quotes is not read here
        elif savepoint is not None:
            # The newest one that it can be. If its name has other letters, nobody knows whether MySQL means this one or an older one.
            found = next((one for one in reversed(marks) if one == savepoint or not savepoint or type(one) is object or _can_be(one, savepoint)), None)
            if found != savepoint and found is not None:
                return self.forget(True) if state == 'rollback-to' else None
        if warned and state.startswith('rollback'):
            return self.forget(state == 'rollback-to')
        while state in ('release', 'rollback-to') and marks and next(reversed(marks)) != found:
            marks.popitem()                                  # MySQL lets go of those after it too
        if state == 'release':
            marks.pop(found, None)
        if state == 'rollback-to' and found is None:         # it is older than `tx`, which began in the middle of a transaction
            ended(self, 'rollback')
            self.is_doubtful = False                         # only an open transaction has savepoints
            return begun(self)
        if state == 'rollback':
            last = None if self.is_doubtful else self.tx
            for self.tx in (*self.cut, last):
                ended(self, state)
        else:
            ended(self, state, savepoint)
        if state in ('commit', 'rollback'):
            self.is_doubtful, self.cut = False, []

    def time_out(self):
        """A lock did not come. A setting of the server says whether that takes back the whole transaction or only the statement."""
        cut = self.cut if self.is_doubtful else [*self.cut, self.tx]
        self.forget()
        self.cut = cut

    def tell(self, asked, answer, words):
        if asked.is_silent or answer is None:
            return
        if asked.many is not None:
            return asked.many.tell(answer, words)
        query = self.query_of(asked, asked.params, answer.warned)
        if answer.fields is None:
            return query.done(*_counts(answer, asked.text, words))
        query.fields(answer.fields, None if words == ('several',) else answer.sources)
        for row in answer.rows:
            query.row(row)
        query.done(None if words == ('several',) else answer.affected)

    def query_of(self, asked, params, warned=None):
        return self.statement_of(asked.text, self.sent(self.connection(), params), asked.place, warned)

    def statement_of(self, text, params, place, warned=None):
        query = Statement(self, text, params, place)
        if warned:
            query.add(warned=True)
        # The collector believes every letter under a name that begins with `utf`, so the one in which the server reads would not do here.
        if charset := self.charset if self.is_alike() and self.is_kept(text, params, warned) else 'unknown':
            query.add(charset=charset)
        return query

    def sent(self, connection, params):
        step = partial(self.library.sent, connection.encoders)
        if isinstance(params, dict):
            return {name: step(value) for name, value in dict.items(params)}
        for base in (list, tuple):
            if isinstance(params, base):
                return base(map(step, base.__iter__(params)))
        return step(params) if params is not None and type(params) in (*_SENT, str) else params

    def source_of(self, text, field):
        """Where a column comes from, if that is sure."""
        place = field.db.decode('utf-8', 'replace') if isinstance(field.db, bytes) else field.db
        if not (place and field.table_name and field.org_table and field.org_name) or field.org_table.lower() in self.temporary:
            return None
        is_sure = _is_read_directly(text, place, field.table_name, field.org_table, self.database)
        return {'from': {'schema': place, 'table': field.org_table, 'column': field.org_name}} if is_sure else None

    def refused(self, asked, error, is_later=False):
        """`is_later`: it is the answer to another statement of the text than the first one, and nobody says to which."""
        number, message = _failure_of(error)
        statements = _statements(asked.text)
        statements = [one for one in statements if _can_end(*one)] if is_later else statements[:1]
        if not isinstance(error, self.library.error):        # it says nothing of what the statement has done
            if asked.many is None and not asked.is_silent:
                self.query_of(asked, asked.params).done(None)
            return self.failed(statements, error)
        if 1000 <= number < 2000 or number >= 3000:
            self.introduce()
        code = _NAMES.get(number, str(number)) if number else None
        if asked.many is not None:
            asked.many.tell(None, (), code, message)
        elif not asked.is_silent:
            self.query_of(asked, asked.params).failed(code, message)
        self.failed(statements, error)

    def failed(self, statements, error):
        """What an error means for the transaction. Only an answer of the server can end it, and only some errors say how. `statements`: one of them has failed."""
        number, is_open = _failure_of(error)[0], None if self.connection().open else False
        if not isinstance(error, self.library.error):
            number = None
        elif number == _NOT_SQL or number == _NOT_NOW and not self.library.is_pure:
            return                                           # nothing has run
        ends = [words for words, text in statements if _can_end(words, text)]
        is_lost = number in _LOST or is_open is False
        if is_lost and [_word_of(words) for words in ends] == [_Word('rollback', None, False)]:
            self.end('rollback')                             # the server does that too when it loses the app
        elif ends:
            if self.tx or self.cut or ANYTHING in map(_effect_of, ends):
                self.forget(is_open)
        elif number in _TAKES_ALL_BACK or is_lost:
            self.end('rollback')
        elif number == _TIMEOUT and self.tx:
            self.time_out()
        elif self.tx and (not number or 2000 <= number < 3000) and any(_word_of(words) for words, _ in statements):
            self.forget()                                    # no answer of the server: a savepoint may be there now, and a part taken back

    def later(self, error):
        """A result after the first one of a text was an error."""
        asked, self.last, self.has_failed = self.last, None, True
        if asked is not None:
            self.refused(asked, error, is_later=True)
            for words, text in _statements(asked.text):      # nobody knows which of them have run
                if words[:1] == ('use',):
                    self.temporary.add('')                   # this is in every text until the next `use`
                elif words[:1] == ('set',):
                    names = {name for name, _, _ in _set_in(text)}
                    self.zone = 'unknown' if 'time_zone' in names else self.zone
                    if names & _LETTERS:
                        self.lose_letters()

    def change(self, text):
        """What a `set` or a `use` means for all that comes after it on this connection."""
        if use := _USE.match(text):
            self.database = use[1].replace('``', '`') if use[1] else use[2]
            self.temporary.discard('')
        for name, kind, value in () if use else _set_in(text):
            if name == 'time_zone':
                word = value.lower() if kind == 'word' else ''
                self.zone = None if word == 'default' else 'SYSTEM' if word == 'system' else value if kind == 'text' and value else 'unknown'
            elif name in _LETTERS:
                self.change_letters(name, '' if value.lower() == 'default' else value)                          # the server has a default of its own
        self.own_mode |= re.search(r'\bsql_mode\b', text, re.I) is not None and not _keeps_mode(text)
        self.own_steps |= re.search(r'\bauto_increment_increment\b', text, re.I) is not None

    def change_letters(self, name, value):
        if name == 'collation_connection':
            value = value.split('_')[0]                      # it begins with the character set
        charset = _charset_of(value) if value else ''
        if name in ('names', 'character set', 'character_set_client'):
            self.read = charset
        if name in ('names', 'character set', 'character_set_results'):
            self.charset = 'unknown' if charset == '' else charset
        if name not in ('character_set_client', 'character_set_results'):
            self.kept = '' if name == 'character set' else charset                       # that one takes the character set of the database

    def lose_letters(self):
        self.read, self.kept, self.charset = '', '', 'unknown'

    def settle(self, *_):
        """`autocommit` may have been turned on, which ends the open transaction."""
        was_auto = self.auto
        self.auto = bool(self.connection().get_autocommit())
        if self.auto and not was_auto:
            self.end('commit')

    # ---- After the other methods of the connection

    def take_back(self):
        self.end('rollback', warned=self.library.warnings_of(self, self.connection()))

    def begin(self):
        self.end('commit')
        begun(self)

    def use(self, database):
        self.database = self.text_of(database)
        self.temporary.discard('')
        self.introduce()

    def renew(self, sock=None):
        self.end('rollback')
        if sock is not None and self.settings is not None:
            self.settings, self.place = None, f'{self.place} elsewhere'
        self.begin_anew(self.connection())

    def become(self, user='', password='', database=None):
        """After `change_user`."""
        self.end('rollback')
        self.settings = self.settings and {**self.settings, 'user': user, 'password': password}
        self.place, self.database = f"{self.text_of(user)}@{self.place.rpartition('@')[2]}", self.text_of(database or '')
        self.given, written = {}, self.written
        self.begin_anew(self.connection())
        self.written = written                               # the server has its first character set again, and Python goes on as before

    def write_in(self, charset, *_, **__):
        self.charset = self.read = self.kept = self.written = _charset_of(charset)


def _met(library, connection, args, kwargs):
    _lines[id(connection)] = _Line(library, connection, args, kwargs)


def _gone(key):
    line = _lines.pop(key, None)
    if line is not None:
        line.end('rollback')                                 # the server takes back what a forgotten connection has not saved


def _counts(answer, text, words):
    """How many rows stand as the statement says, and the number of the first new one. A row that a new one met counts twice, as MySQL tells it."""
    verb = words[0] if words else ''
    if verb not in ('insert', 'replace', 'update', 'delete', 'load', 'with'):
        return None, None
    # "Rows matched: 1  Changed: 0", "Records: 3  Duplicates: 1", in the language of the server. PyMySQL puts the length in front.
    info = answer.info.decode('utf-8', 'replace') if isinstance(answer.info, bytes) else answer.info or ''
    told, is_upsert = re.search(r':\s*(\d+)', info), _is_upsert(text)
    if verb in ('update', 'with') or is_upsert and not answer.affected:
        count = int(told[1]) if told else answer.affected or int(is_upsert)
    else:
        count = answer.affected
    return count, answer.new_id if verb in ('insert', 'replace') and not is_upsert and answer.new_id else None


_is_upsert = _remembered(lambda text: re.search(r'\bon\s+duplicate\s+key\s+update\b', text, re.I) is not None)

# The names that the rest of the tool knows, for the numbers that both libraries give.
_NAMES = {1048: 'ER_BAD_NULL_ERROR', 1050: 'ER_TABLE_EXISTS_ERROR', 1052: 'ER_NON_UNIQ_ERROR', 1054: 'ER_BAD_FIELD_ERROR', 1062: 'ER_DUP_ENTRY', 1064: 'ER_PARSE_ERROR',
          1110: 'ER_FIELD_SPECIFIED_TWICE', 1146: 'ER_NO_SUCH_TABLE', 1205: 'ER_LOCK_WAIT_TIMEOUT', 1213: 'ER_LOCK_DEADLOCK', 1216: 'ER_NO_REFERENCED_ROW', 1217: 'ER_ROW_IS_REFERENCED',
          1264: 'ER_WARN_DATA_OUT_OF_RANGE', 1265: 'WARN_DATA_TRUNCATED', 1292: 'ER_TRUNCATED_WRONG_VALUE', 1364: 'ER_NO_DEFAULT_FOR_FIELD', 1366: 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD',
          1406: 'ER_DATA_TOO_LONG', 1411: 'ER_WRONG_VALUE_FOR_TYPE', 1451: 'ER_ROW_IS_REFERENCED_2', 1452: 'ER_NO_REFERENCED_ROW_2', 3819: 'ER_CHECK_CONSTRAINT_VIOLATED'}


def _passed_over(function):
    """For a step that an error of the library or of the app can pass: `__traceback_hide__` in it keeps it off the error pages of Werkzeug and Django, and its name says
    in a traceback whose it is. Python does not count a frame of that name for the `stacklevel` of a warning: the library warns the line of the app. See wsgi.py."""
    function.__code__ = function.__code__.replace(co_filename='<but_why/mysql.py, passed over like importlib._bootstrap>')
    return function


class _Many:
    """
    The sets of an `executemany` on their way from the app to the driver, which walks through them once. Of an INSERT it makes long texts. The set that
    it has asked for last is then not yet in the text that goes out, unless it was the last one of all.
    """

    def __init__(self, line, cursor, query, text, given):
        self.line, self.cursor, self.query, self.text, self.place, self.given = line, cursor, query, text, place_now(text), given
        self.kept, self.walked, self.ran, self.is_over, self.waiting = [], 0, 0, False, []

    @_passed_over
    def __bool__(self):
        __traceback_hide__ = True
        return bool(self.given)

    # Neither library asks for these. Another version of one, or a cursor class of the app, may: it gets the answer of the app's own list.
    @_passed_over
    def __len__(self):
        __traceback_hide__ = True
        return len(self.given)

    @_passed_over
    def __getitem__(self, index):
        __traceback_hide__ = True
        return self.given[index]

    @_passed_over
    def __iter__(self):
        __traceback_hide__ = True
        for one in self.given:
            quietly(self.keep, one)
            yield one
        self.is_over = True

    def keep(self, one):
        self.walked += 1
        if self.walked <= MAX_SETS:
            self.kept.append(self.line.sent(self.line.connection(), one))

    def tell(self, answer, words, code=None, message=None):
        """One event for each set in the text that has just run. The driver knows only how many rows all of them have written."""
        start, self.ran = self.ran, self.walked if self.is_over else self.walked - 1
        sent = self.kept[start:self.ran]
        if answer and answer.has_more:                       # each set is a statement of its own, and the next results say whether all of them have run
            self.waiting += sent
            return
        is_even = answer is not None and answer.affected == self.ran - start
        new_id = _counts(answer, self.text, words)[1] if is_even else None
        for params in sent:
            query = self.query_of(params, answer.warned if answer else None)
            if is_even:
                query.add(even=True)
            if code or message:
                query.failed(code, message)
            else:
                query.done(None, new_id)
            new_id = None

    def query_of(self, params, warned=None):
        return self.line.statement_of(self.text, params, self.place, warned)

    def end(self, is_broken):
        if not is_broken:
            for params in self.waiting:
                self.query_of(params).done(None)
        if self.ran > MAX_SETS or is_broken and self.waiting:
            send({'t': 'dropped', 'requestId': None})


# ---- Around the methods

def watch(connections: ModuleType) -> None:
    """`connections`: the module of PyMySQL or of mysqlclient. PyMySQL can also be loaded under the name of the other."""
    is_pure = not hasattr(connections, '_mysql')
    name = f"PyMySQL {getattr(connections, 'VERSION_STRING', '')}".rstrip() if is_pure else _name_of(connections.__package__)
    try:
        library = (_PyMySQL if is_pure else _Mysqlclient)(connections)
        changed = [(owner, step, _around(getattr(owner, step), make)) for owner, step, make in _places(library, connections)]
    except (ImportError, AttributeError):
        return announce(name, False)                         # a version that is built in another way
    for owner, step, ours in changed:
        setattr(owner, step, ours)
    if is_pure:
        announce(name)


def load(MySQLdb: ModuleType) -> None:
    """mysqlclient only loads its connections with the first one. The command wants to know before that what the app uses. Nothing is loaded here: an app that
    has forgotten to do that has to hear of it."""
    if hasattr(MySQLdb, '_mysql'):
        announce(_name_of(MySQLdb.__name__))


def _name_of(package):
    return f"mysqlclient {getattr(modules.get(f'{package}.release'), '__version__', '')}".rstrip()


def _places(library, connections):
    """The methods, with the step that makes the one around each."""
    Connection, cursors = connections.Connection, import_module('.cursors', connections.__package__)
    Cursor = getattr(cursors, 'BaseCursor', cursors.Cursor)
    return [
        (Cursor, 'execute', _execute), (Cursor, 'executemany', _executemany), (Cursor, '_query', _query),
        *([(cursors.SSCursor, '_query', _query), (Connection, '_read_ok_packet', _told_ok), (Connection, 'connect', _then(_Line.renew, _LEFT))] if library.is_pure
          else [(Connection, 'change_user', _then(_Line.become))]),
        (Connection, '__init__', partial(_init, library)), (Connection, 'next_result', _next), (Connection, 'query', _direct),
        (Connection, 'commit', _then(partial(_Line.end, state='commit'), 'commit')), (Connection, 'rollback', _then(_Line.take_back, 'rollback')),
        (Connection, 'close', _then(partial(_Line.end, state='rollback'), _LEFT)), (Connection, 'begin', _then(_Line.begin, 'begin')),
        (Connection, 'autocommit', _then(_Line.settle, 'set autocommit')), (Connection, 'select_db', _then(_Line.use)),
        (Connection, 'set_character_set', _then(_Line.write_in))]


def _around(method, make):
    if getattr(method, '_but_why', False):
        return method                                        # one of the two modules was loaded again
    ours = _passed_over(wraps(method)(make(method)))
    ours._but_why = True
    return ours


def _init(library, method):
    def __init__(self, *args, **kwargs):
        __traceback_hide__ = True
        method(self, *args, **kwargs)
        quietly(_met, library, self, args, kwargs)
    return __init__


_LEFT = object()                                             # the connection is gone whether it works or not


def _then(step, failed=None):
    """`step` runs when the method has worked. `failed`: what it is in SQL, or `_LEFT`, when an error of it says something about the transaction."""
    def around(method):
        def call(self, *args, **kwargs):
            __traceback_hide__ = True
            line = _line_of(self)
            if line is None or line.is_busy:
                return method(self, *args, **kwargs)
            line.is_busy = True
            try:
                result = method(self, *args, **kwargs)
            except BaseException as error:
                if failed:
                    quietly(*(line.end, 'rollback') if failed is _LEFT else (line.failed, _statements(failed), error))
                raise
            finally:
                line.is_busy = False
            quietly(partial(step, line, *args, **kwargs))
            return result
        return call
    return around


def _execute(method):
    def execute(self, query, args=None):
        __traceback_hide__ = True
        line = _line_of(self.connection)
        if line is None or line.is_busy:
            return method(self, query, args)
        before, line.asked = line.asked, quietly(line.note, self, query, args)
        try:
            return method(self, query, args)
        finally:
            line.asked = before
    return execute


def _executemany(method):
    def executemany(self, query, args):
        __traceback_hide__ = True
        line = _line_of(self.connection)
        many = quietly(line.note_many, self, query, args) if line is not None and not line.is_busy else None
        if many is None:
            return method(self, query, args)
        before, line.many, is_broken = line.many, many, True
        try:
            result = method(self, query, many)
            is_broken = False
            return result
        finally:
            line.many = before
            quietly(many.end, is_broken)
    return executemany


@_passed_over
def _ask(line, cursor, sent, run):
    """`run` is the call of the library that sends this text."""
    __traceback_hide__ = True
    asked = line.asked or quietly(lambda: _Asked(text := line.text_of(sent), None, place_now(text)))
    line.is_busy, line.has_failed = True, False
    try:
        result = run()
    except BaseException as error:
        if asked and asked.text is not None and not line.has_failed:          # else it was the answer to the text before, and this one never went out
            quietly(line.refused, asked, error)
        raise
    finally:
        line.is_busy = False
    if asked and asked.text is not None:
        quietly(line.answered, cursor, asked, sent)
    return result


def _query(method):
    def _query(self, q):
        __traceback_hide__ = True
        line = _line_of(self.connection)
        return method(self, q) if line is None or line.is_busy else _ask(line, self, q, partial(method, self, q))
    return _query


def _direct(method):
    def query(self, sql, *args, **kwargs):
        __traceback_hide__ = True
        line = _line_of(self)
        run = partial(method, self, sql, *args, **kwargs)
        return run() if line is None or line.is_busy else _ask(line, None, sql, run)
    return query


def _told_ok(method):
    def _read_ok_packet(self):
        __traceback_hide__ = True
        result, line = method(self), _line_of(self)
        if line is not None:
            line.warnings = getattr(result, 'warning_count', 0)
        return result
    return _read_ok_packet


def _next(method):
    def next_result(self, *args, **kwargs):
        __traceback_hide__ = True
        line = _line_of(self)
        try:
            result = method(self, *args, **kwargs)
        except BaseException as error:
            if line is not None:
                quietly(line.later, error)
            raise
        if line is not None:
            quietly(line.went_on)
        return result
    return next_result
