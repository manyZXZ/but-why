"""The text of a query as the collector reads it, and the collector's questions as a driver takes them.

sqlite3 takes a text as it is. psycopg, psycopg2, PyMySQL and mysqlclient write their parameters as `%s` or `%(name)s`:
the collector gets `$1` for Postgres and `?` for MySQL, as `pg` and `mysql2` have them.

Nothing of the app is called: its texts are copied, and its containers are read with the methods of the base class.
"""
import re
import sys
from collections import deque
from datetime import date, time, timedelta
from decimal import Decimal
from uuid import UUID

UNKNOWN = object()      # a parameter that is there and nobody can read: `packed` makes `{omitted: true}` of it
_NONE = object()
# Behind a text, on a line of its own: neither parser of the collector reads it, and how the text begins still says whether it writes.
_REFUSED = '\n\\'
_AFTER_IN = re.compile(r'(?i)(?<![\w$])(?:in|values)$')
_ONE_VALUE = (str, int, float, bytes, bytearray, Decimal, date, time, timedelta, UUID)    # PyMySQL and mysqlclient take one alone

_NAME = r'[^\W\d][\w$]*'
_COMMENT = r'(?P<block>/\*)'
_QUOTED = r"""'(?:[^']+|'')*+'|"(?:[^"]+|"")*+\""""
_ESCAPED = r"""'(?:[^'\\]+|\\[\s\S]|'')*+'"""
_PERCENT = r'(?P<percent>%(?:%|\((?P<name>[^)]*)\)[sbt]|[sbt])?)'
# `open`: a quote that never ends. `end`: between two statements.
_OPEN = r"""(?P<open>['"`])"""
_PLAIN = r"""[^'"`\-/%$?;#:@\[\s]"""


def _skip(*literals):
    """A run of words, signs and literals with nothing in it to look at: one step for all of it."""
    rest = _PLAIN.replace(r'\s', '') + '++'
    return f"(?P<skip>(?:{'|'.join((_PLAIN, *literals))})(?:{'|'.join((rest, *literals))})*+)"


def _lexer(*parts):
    return re.compile('|'.join(parts))


_POSTGRES = _lexer(
    _skip(r"""(?<![eE])'[^'\\%]*+'(?!')""", r'"[^"%]*+"'),
    rf"(?P<text>(?<=[eE])(?<![\w$][eE]){_ESCAPED}|{_QUOTED})", r'(?P<line>--[^\n]*)', _COMMENT,
    r'(?P<tag>(?<![\w$])\$(?:[^\W\d]\w*)?\$)', r'(?P<number>(?<![\w$])\$\d+)', _PERCENT, r'(?P<end>;)', r"""(?P<open>['"])""", r'(?P<other>\S)')
_MYSQL = _lexer(
    _skip(r"""'[^'\\%]*+'(?!')""", r'"[^"\\%]*+"(?!")', r'`[^`%]*+`(?!`)'),
    rf"""(?P<text>{_ESCAPED}|"(?:[^"\\]+|\\[\s\S]|"")*+"|`(?:[^`]+|``)*+`)""", r'(?P<line>(?:#|--(?=\s|$))[^\n]*)', _COMMENT,
    _PERCENT, r'(?P<mark>\?)', r'(?P<end>;)', _OPEN, r'(?P<other>\S)')
_SQLITE = _lexer(
    _skip(r"""'[^']*+'(?!')""", r'"[^"]*+"(?!")'),
    rf"(?P<text>{_QUOTED}|`(?:[^`]+|``)*+`|\[[^\]]*\])", r'(?P<line>--[^\n]*)', _COMMENT, rf'(?P<word>{_NAME})',
    r'(?P<param>\?\d*|(?:[:@]|(?<![\w$])\$)[\w$]+)', r'(?P<end>;)', _OPEN, r'(?P<other>\S)')
# For `changes_tables`: a `#` at the start of a line is a comment of MySQL, further on it is a sign of Postgres.
_STATEMENTS = _lexer(
    r'(?P<line>--[^\n]*|(?<![^\n])[ \t]*+#[^\n]*|\n[ \t]*+#[^\n]*)', rf"(?P<text>(?<=[eE])(?<![\w$][eE]){_ESCAPED}|{_QUOTED}|`[^`]*+`)", _COMMENT,
    r'(?P<tag>(?<![\w$])\$(?:[^\W\d]\w*)?\$)', rf'(?P<word>{_NAME})', r'(?P<end>;)', r"""(?P<open>['"])""", r'(?P<other>\S)')


class _Unreadable(Exception):
    pass


def _tokens(sql, lexer):
    """The parts of a text: (kind, match, start, end)."""
    at = 0
    while True:
        found = lexer.search(sql, at)
        if not found:
            return
        kind, at = found.lastgroup, found.end()
        if kind == 'open':
            raise _Unreadable
        if kind == 'block':     # Postgres puts comments inside of comments
            depth = 1
            for sign in re.compile(r'/\*|\*/').finditer(sql, at):
                depth += -1 if sign[0] == '*/' else 0 if lexer is _MYSQL or lexer is _SQLITE else 1
                if not depth:
                    break
            if depth:
                raise _Unreadable
            kind, at = 'comment', sign.end()
        elif kind == 'tag':
            end = sql.find(found[0], at)
            if end < 0:
                raise _Unreadable
            kind, at = 'text', end + len(found[0])
        yield kind, found, found.start(), at


def _given(params):
    """The parameters as a list, in their order. None: they cannot be read without calling the app."""
    kind = type(params)
    if params is None:
        return []
    if issubclass(kind, dict):
        return list(dict.values(params))
    for base in (list, tuple):
        if issubclass(kind, base):
            return list(base.__iter__(params))
    # Only these very classes: a subclass could do anything.
    if kind is deque or kind is getattr(sys.modules.get('sqlite3'), 'Row', deque):
        return list(params)
    return None


def for_collector(sql: str, params, dialect: str | None) -> tuple[str, list, list[str | None]]:
    """The text, the parameters in the order of their places, and their names. It never raises.

    Names come back only where the text holds them. A text of `%s` that cannot be converted comes back with a line
    behind it that the collector refuses: it must not take `'%s'` for what the app wrote.
    """
    given, names = [], None
    try:
        if issubclass(type(sql), str):
            sql = str.__str__(sql)
        given = _given(params)
        if given is None and dialect != 'sqlite' and issubclass(type(params), _ONE_VALUE):
            given = [params]
        if type(sql) is not str:
            given = given or []
        elif given is None:
            given = []
            if dialect == 'sqlite':
                return _unknown_sqlite(sql)
            return _percent(sql, None, None, dialect == 'mysql')
        elif params is not None:
            is_named = issubclass(type(params), dict)
            if dialect != 'sqlite':
                return _percent(sql, params if is_named else given, is_named, dialect == 'mysql')
            if is_named:
                return _sqlite(sql, params)
    except Exception:
        # sqlite3 takes its text as it is, and so the collector reads it itself.
        if type(sql) is str and dialect != 'sqlite' and params is not None:
            if issubclass(type(params), dict):      # a name says which value may be a secret
                names = [name if type(name) is str and f'%({name})' in sql else None for name in dict.keys(params)]
            sql += _REFUSED
    return sql, given, names or [None] * len(given)


def _value_of(params, name):
    value = dict.get(params, name, _NONE)      # `params[name]` would call `__missing__` of the app
    if value is _NONE:
        raise _Unreadable
    return value


def _sqlite(sql, params):
    names = {}
    for kind, found, _, _ in _tokens(sql, _SQLITE):
        if kind != 'param':
            continue
        name = found[0][1:]
        if not name:
            raise _Unreadable
        names[name] = None
    return sql, [_value_of(params, name) for name in names], list(names)


def _unknown_sqlite(sql):
    """One unknown value for each place of the text."""
    count, names = 0, set()
    for kind, found, _, _ in _tokens(sql, _SQLITE):
        if kind != 'param':
            continue
        place = found[0]
        if place == '?':
            count += 1
        elif place[0] == '?':
            count = max(count, int(place[1:]))
        elif place not in names:
            names.add(place)
            count += 1
        if count > 32_766:      # more than SQLite takes
            raise _Unreadable
    return sql, [UNKNOWN] * count, [None] * count


def _percent(sql, params, is_named, is_mysql):
    """`params`: a list, or a dict if `is_named`, or None if they cannot be read: then the text says whether they have names."""
    pieces, values = [], []
    left = []           # the values of the places that stay in their text or comment
    written = {}        # Postgres takes a named parameter once
    copied = used = 0
    spread_end = None   # where the last list of an `IN` or `VALUES` ended
    run = None          # the run of words right before this place, comments aside
    is_refused = False

    def place(value):
        values.append(value)
        return '?' if is_mysql else f'${len(values)}'

    def take(found):
        """The name and the value of the parameter at a `%`."""
        nonlocal is_named, used
        name = found['name']
        if is_named is None:
            is_named = name is not None
        if found[0] == '%' or (name is None) == is_named or (is_mysql and found[0][-1] != 's'):
            raise _Unreadable
        value = UNKNOWN if params is None else _value_of(params, name) if is_named else params[used]
        used += 1
        return name, value

    def quoted(found):
        """A `%` in a text or a comment: the driver reads it there too."""
        nonlocal is_refused
        if found[0] == '%%':
            return '%'
        value = take(found)[1]
        # Only a number can be written there as every driver writes it. psycopg2 puts a space before a minus.
        if type(value) is int or type(value) is Decimal and value.is_finite():
            text = str(value)
            if len(text) <= 100 and 'E' not in text and (is_mysql or not text.startswith('-')):
                return text
        # It stays, and the collector must not read the text. The other places are still written: by them it knows the secrets.
        # Its value goes behind theirs, where no place of the text leads: a message of the database can hold it.
        is_refused = True
        left.append(value)
        return found[0]

    for kind, found, start, end in _tokens(sql, _MYSQL if is_mysql else _POSTGRES):
        before = run
        if kind not in ('line', 'comment'):
            run = found[0] if kind == 'skip' else None
        if kind in ('text', 'line', 'comment'):
            new = re.sub(_PERCENT, quoted, sql[start:end])
        elif kind == 'percent':
            if found[0] == '%%':
                new = '%'
            else:
                # A digit right behind would become a part of the value, or of its number.
                if sql[end:end + 1].isdecimal():
                    raise _Unreadable
                name, value = take(found)
                kinds = (tuple, list) if is_mysql else (tuple,)       # psycopg2 makes an array of a list
                is_spread = issubclass(type(value), kinds) and (
                    before is not None and _AFTER_IN.search(before.rstrip()[-7:]) is not None
                    or spread_end is not None and sql[spread_end:start].strip() == ',')
                key = name, is_spread
                if not is_mysql and is_named and key in written:
                    new = written[key]
                elif is_spread:
                    items = [one for base in kinds if issubclass(type(value), base) for one in base.__iter__(value)]
                    if not items:
                        raise _Unreadable
                    new = written[key] = f"({', '.join(map(place, items))})"
                else:
                    new = written[key] = place(value)
                if is_spread:
                    spread_end = end
        elif kind == 'number' or kind == 'mark':      # it would count as one more
            raise _Unreadable
        else:
            continue
        pieces += sql[copied:start], new
        copied = end
    if params is not None and not is_named and used != len(params):
        raise _Unreadable
    text = ''.join(pieces) + sql[copied:]
    values += left
    return text + _REFUSED if is_refused else text, values, [None] * len(values)


def for_driver(sql: str, params: list, style: str) -> tuple[str, list]:
    """A question of the collector for a driver that takes `%s`. `style`: how the question marks its parameters, '$' (`$1`) or '?'.

    Without parameters the text stays, and the driver must be called without them: only then it reads no `%`.
    ValueError: the question cannot be read.
    """
    if not params:
        return sql, []
    pieces, values = [], []
    copied = 0
    try:
        sql = str.__str__(sql)
        for kind, found, start, end in _tokens(sql, _POSTGRES if style == '$' else _MYSQL):
            if kind != ('number' if style == '$' else 'mark'):
                continue
            number = int(found[0][1:]) if style == '$' else len(values) + 1
            if not number:
                raise _Unreadable
            values.append(params[number - 1])
            pieces += sql[copied:start].replace('%', '%%'), '%s'
            copied = end
        if style != '$' and len(values) != len(params):
            raise _Unreadable
    except Exception:
        raise ValueError('a question of the collector cannot be read') from None
    return ''.join(pieces) + sql[copied:].replace('%', '%%'), values


def changes_tables(sql: str) -> bool:
    """Whether a statement of the text makes, changes or removes a table or something like it. It never raises."""
    try:
        if not issubclass(type(sql), str):
            return False
        sql = str.__str__(sql)
        if not re.search(r'(?i)\b(?:create|alter|drop)\b', sql):      # nearly every text
            return False
        is_first = True
        for kind, found, _, _ in _tokens(sql, _STATEMENTS):
            if kind in ('line', 'comment'):
                continue
            if is_first and kind == 'word' and found[0].lower() in ('create', 'alter', 'drop'):
                return True
            is_first = kind == 'end'
    except Exception:
        pass
    return False
