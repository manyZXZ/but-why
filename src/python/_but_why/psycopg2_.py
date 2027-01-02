"""
Watches psycopg2. Its classes are written in C and cannot be changed, so a connection that the app opens gets a class derived from the one it asked for, and
so do its cursors. They call the library once, with the arguments of the app, and everything the tool does around that stands in `quietly`. What the tool
wants to know it asks the classes of the library: a class of the app can have methods and properties of its own under the same names.
"""
import gc
import json
import os
import sys
from datetime import date
from decimal import Decimal
from functools import cache, partial, wraps
from hashlib import sha256
from time import monotonic
from types import BuiltinFunctionType, FunctionType, MethodType, ModuleType, NoneType
from weakref import WeakKeyDictionary, ref

import psycopg2 as library
from psycopg2 import _psycopg as plain
from psycopg2 import extensions as ext
from psycopg2._json import Json
from psycopg2._range import Range

from . import asking
from .guard import is_on, quietly
from .hooks import when_loaded
from .link import announce
from .psycopg3 import BROKEN, CONNECT, GONE, IDLE, JSON, WRAPPERS, Call, Line, Own, Reading, SearchPath, Sent
from .psycopg3 import as_json, ask, closed, composed, conninfo, ends_of, failure_of, follow, forgotten, look, may_end, name_of, readable, statements_of, with_values
from .site import place_now
from .sqltext import UNKNOWN, for_driver
from .statement import MAX_ROWS, Sets
from .values import packed


def watch(psycopg2: ModuleType) -> None:
    WRAPPERS.update(_WRAPPERS)
    when_loaded('psycopg2.extras', lambda extras: WRAPPERS.update({
        kind: partial(_held_as, name) for kind, name in ((extras.Inet, 'addr'), (extras.UUID_adapter, '_uuid'), (extras.HstoreAdapter, 'wrapped'))}))
    psycopg2.connect = _connect(psycopg2.connect)
    announce(f'psycopg2 {psycopg2.__version__.split()[0]}')


def _held_as(name, value):
    return vars(value).get(name, UNKNOWN)


def _holder(kind, name):
    return next((base for base in kind.__mro__ if name in vars(base)), None)


def _is_of_library(adapter):
    """Whether a class or a function is defined in the library. `wraps` can give one of the app the `__module__` of another."""
    name = adapter.__globals__.get('__name__') if type(adapter) is FunctionType else adapter.__module__ if type(adapter) in (type, BuiltinFunctionType) else None
    return type(name) is str and name.startswith('psycopg2.')


def _writes(kind):
    """Whether the library itself writes the values of this class. It looks in this order: for the class, for its `__conform__`, for the classes it is derived from."""
    adapter = ext.adapters.get((kind, ext.ISQLQuote))
    if adapter is None and _holder(kind, '__conform__'):     # so its own adapters are made, as `Binary`
        return all(_is_of_library(base) for name in ('__conform__', 'prepare', 'getquoted') if (base := _holder(kind, name)))
    if adapter is None:
        adapter = next((ext.adapters[base, ext.ISQLQuote] for base in kind.__mro__ if (base, ext.ISQLQuote) in ext.adapters), None)
    if adapter is ext.AsIs and not issubclass(kind, (int, float, Decimal)):                 # a piece of SQL
        return False
    return adapter is not None and _is_of_library(adapter)


def _number_in(value):
    """`AsIs` puts a piece of SQL into the query. `now()` is not the value that the database gets, but a number is."""
    given = ext.AsIs.adapted.__get__(value)
    return given if type(given) in (bool, int, float, Decimal) else UNKNOWN


def _truth_in(value):
    given = ext.Boolean.adapted.__get__(value)
    return bool(given) if type(given) in (bool, int, float, Decimal, str, NoneType) else UNKNOWN


_WRAPPERS = {Json: lambda value: as_json(_held_as('adapted', value)), ext.AsIs: _number_in, ext.Boolean: _truth_in, Range: ends_of(Range), **{
    kind: kind.adapted.__get__ for kind in (ext.Binary, ext.Float, ext.Int, ext.QuotedString, type(ext.DateFromPy(date(2000, 1, 1))), type(ext.adapt([])))}}


# ---- What the app gets in place of the library's own

_lasting: dict[type, type] = {}                              # to each class the one that is derived from it
_passing = WeakKeyDictionary()                               # of classes that the app makes and lets go of: only references that do not hold them


def _derived(base, ours: type):
    """The class of the app or of the library, with the methods of `ours` between it and the C code. What cannot be derived without calling the app stays as it is."""
    if type(base) is not type or issubclass(base, ours) or not issubclass(base, ours.__base__):
        return base
    made = _lasting.get(base) or (_passing[base]() if base in _passing else None)
    if made is None:
        made = _derive(base, ours)
        module, name = vars(base).get('__module__'), base.__qualname__
        if base is ours.__base__ or type(module) is str and getattr(sys.modules.get(module), '__dict__', {}).get(name) is base:
            _lasting[base] = made
        else:
            _passing[base] = ref(made)
    return made


def _derive(base, ours):
    if any('__init_subclass__' in vars(kind) for kind in base.__mro__[:-1]):
        return base
    about = {name: getattr(base, name) for name in ('__module__', '__qualname__', '__doc__')}
    if base is ours.__base__:
        about.update(__getattr__=_missing, __setattr__=_set, __delattr__=_delete)
    try:
        return type(base.__name__, (ours,) if base is ours.__base__ else (base, ours), {**about, '__slots__': ('_but_why',)})
    except TypeError:
        return base


class _Bare:
    __slots__ = ()


def _as_before(error, one, step, *args):
    """The text of an error for an attribute that is not there, or that is read-only. Python says the name of a class in C with its module, and the name of ours without it."""
    name = type(one).__name__
    if _holder(type(one), args[0]):
        error.args = str(error).replace(f"'{name}' object attribute ", f"'psycopg2.extensions.{name}' object attribute ", 1),
    else:
        try:
            step(_Bare(), *args)
        except AttributeError as other:
            error.args = str(other).replace(_Bare.__name__, f'psycopg2.extensions.{name}', 1),


def _missing(self, name):
    __traceback_hide__ = True                                # as in wsgi.py: each step that an error can pass has it, and the error pages of Werkzeug and Django leave it out
    try:
        return object.__getattribute__(self, name)
    except AttributeError as error:
        _as_before(error, self, getattr, name)
        raise


def _set(self, name, value):
    __traceback_hide__ = True
    try:
        object.__setattr__(self, name, value)
    except AttributeError as error:
        _as_before(error, self, setattr, name, value)
        raise


def _delete(self, name):
    __traceback_hide__ = True
    try:
        object.__delattr__(self, name)
    except AttributeError as error:
        _as_before(error, self, delattr, name)
        raise


def _held(one):
    """What the tool keeps at a connection or a cursor, or None. By way of its class: a `__getattr__` of the app would be asked for what is not there."""
    slot = getattr(type(one), '_but_why', None)
    try:
        return slot.__get__(one) if slot else None
    except AttributeError:
        return None


def _hold(one, what):
    type(one)._but_why.__set__(one, what)


def _with_our_connection(args, kwargs):
    if kwargs.get('async') or kwargs.get('async_'):          # the answers come whenever the app asks for them
        return args, kwargs
    given = args[1] if len(args) > 1 else kwargs.get('connection_factory')
    factory = _derived(ext.connection if given is None else given, _Connection)
    return ((args[0], factory, *args[2:]), kwargs) if len(args) > 1 else (args, {**kwargs, 'connection_factory': factory})


def _connect(own):
    @wraps(own)
    def connect(*args, **kwargs):
        __traceback_hide__ = True
        if is_on():
            args, kwargs = quietly(_with_our_connection, args, kwargs, default=(args, kwargs))
        return own(*args, **kwargs)
    return connect


def _with_our_cursor(connection, args, kwargs):
    if (args[0] if args else kwargs.get('name')) is not None:                                # Postgres keeps the rows of a cursor with a name
        return args, kwargs
    given = args[1] if len(args) > 1 else kwargs.get('cursor_factory')
    if given is None:
        given = ext.connection.cursor_factory.__get__(connection)
    factory = _derived(ext.cursor if given is None else given, _Cursor)
    return ((args[0], factory, *args[2:]), kwargs) if len(args) > 1 else (args, {**kwargs, 'cursor_factory': factory})


class _Connection(ext.connection):
    __slots__ = ()                                           # the class derived from it has `_but_why`: the `Line`, or False

    def __del__(self, is_over=sys.is_finalizing):
        if not is_over():                                    # then the threads of the tool are gone, and nothing may wait for them
            quietly(_dropped, self)

    def cursor(self, *args, **kwargs):
        __traceback_hide__ = True
        if is_on():
            args, kwargs = quietly(_with_our_cursor, self, args, kwargs, default=(args, kwargs))
        return super().cursor(*args, **kwargs)

    def commit(self, *args, **kwargs):
        __traceback_hide__ = True
        return _end(self, super().commit, args, kwargs, 'commit')

    def rollback(self, *args, **kwargs):
        __traceback_hide__ = True
        return _end(self, super().rollback, args, kwargs, 'rollback')

    def reset(self, *args, **kwargs):
        __traceback_hide__ = True
        return _end(self, super().reset, args, kwargs, 'reset')

    def close(self, *args, **kwargs):
        __traceback_hide__ = True
        call = quietly(_call_of, self, True)
        try:
            return super().close(*args, **kwargs)
        finally:
            if call:
                quietly(closed, call, bool(_closed_of(self)))


class _Cursor(ext.cursor):
    __slots__ = ()                                           # the class derived from it has `_but_why`: what the app may still read

    def execute(self, *args, **kwargs):
        __traceback_hide__ = True
        return _execute(self, super().execute, args, kwargs, _Asked)

    def callproc(self, *args, **kwargs):
        __traceback_hide__ = True
        return _execute(self, super().callproc, args, kwargs, _Called)

    def executemany(self, *args, **kwargs):
        __traceback_hide__ = True
        return _execute(self, super().executemany, args, kwargs, _Many)

    def fetchone(self, *args, **kwargs):
        __traceback_hide__ = True
        return _fetch(self, super().fetchone, args, kwargs, lambda row: () if row is None else (row,))

    def fetchmany(self, *args, **kwargs):
        __traceback_hide__ = True
        return _fetch(self, super().fetchmany, args, kwargs, lambda rows: rows)

    def fetchall(self, *args, **kwargs):
        __traceback_hide__ = True
        return _fetch(self, super().fetchall, args, kwargs, lambda rows: rows)

    def __next__(self):
        __traceback_hide__ = True
        return _fetch(self, super().__next__, (), {}, lambda row: (row,))

    def close(self, *args, **kwargs):
        __traceback_hide__ = True
        quietly(_leave, self)
        return super().close(*args, **kwargs)


def _unseen(name):
    """A method of the connection that ends its transaction, perhaps, in a way that nobody follows."""
    def method(self, *args, **kwargs):
        __traceback_hide__ = True
        call = quietly(_call_of, self, True)
        try:
            return getattr(super(_Connection, self), name)(*args, **kwargs)
        finally:
            if call:
                quietly(_was_unseen, self, call)
    method.__name__ = name
    return method


for _name in ('set_isolation_level', 'set_client_encoding', 'tpc_begin', 'tpc_prepare', 'tpc_commit', 'tpc_rollback'):
    setattr(_Connection, _name, _unseen(_name))
for _ours in (_Connection, _Cursor):
    for _name, _method in list(vars(_ours).items()):
        if callable(_method):
            _method.__doc__ = getattr(getattr(_ours.__base__, _name, None), '__doc__', None)


# ---- Around every call

_connection_of, _count_of, _columns_of, _factory_of, _query_of, _status_of, _types_at = (
    getattr(ext.cursor, name).__get__ for name in ('connection', 'rowcount', 'description', 'row_factory', 'query', 'statusmessage', 'string_types'))
_closed_of, _info_of, _autocommit_of, _ready_of, _encoding_of, _dsn_of, _types_in = (
    getattr(ext.connection, name).__get__ for name in ('closed', 'info', 'autocommit', 'status', 'encoding', 'dsn', 'string_types'))


def _state_of(connection):
    return GONE if _closed_of(connection) else _info_of(connection).transaction_status


def _line_of(connection):
    """None: nothing of this connection is told."""
    line = _held(connection)
    if (line is None or line and line.process != os.getpid()) and not _closed_of(connection):              # a copy of the process has its own transactions
        info = _info_of(connection)
        if ext.connection.get_parameter_status(connection, 'session_authorization') == '':                  # as in psycopg3.py
            announce('PGlite', False)
            line = False
        else:
            try:
                line = Line(name_of(info.user, info.host, info.port, info.dbname, info.options or ''), _offer)
            except UnicodeDecodeError:                       # letters of another code page. Then it has a name that nobody can read, and gets no questions
                line = Line(name_of('?', '?', '?', sha256(_dsn_of(connection).encode(errors='replace')).hexdigest()[:16], ''), lambda *_: None)
        _hold(connection, line)
    return line or None


def _call_of(connection, may_end=False, opens=False):
    """`may_end`: and nothing has to be followed if there was no query before."""
    line = _line_of(connection) if _held(connection) or not may_end else None
    return line and Call(line, _state_of, connection, may_end, opens)


def _offer(connection, line):
    if _closed_of(connection):
        return
    info = _info_of(connection)
    try:
        given = info.dsn_parameters
    except UnicodeDecodeError:                               # settings of the environment are in it too. The library finds them again
        given = ext.parse_dsn(_dsn_of(connection))
    address = conninfo({**given, 'user': info.user, 'dbname': info.dbname, 'host': info.host, 'port': info.port, 'password': info.password})
    asking.offer(line.db, {}, partial(_Own, address.decode()), ask, Own.stop)


def _failure_of(error):
    return failure_of(error, plain.Error, 'pgcode') if error else (None, '')


class _Asked:
    """What is known when the app calls, before Postgres has answered."""

    def __init__(self, cursor, args, kwargs):
        self.cursor, self.connection = cursor, _connection_of(cursor)
        self.query = args[0] if args else kwargs.get('query')
        self.params = self.given(args[1] if len(args) > 1 else kwargs.get('vars', kwargs.get('vars_list')))
        self.call, line = None, _line_of(self.connection)
        if line:
            is_edge = self._may_end()                        # may come from the app's class of texts, so nothing is counted before it
            self.call = Call(line, _state_of, self.connection, is_edge, not _autocommit_of(self.connection) and _ready_of(self.connection) == ext.STATUS_READY)

    def given(self, params):
        return readable(params, cache(_writes))              # for one call: the app can change its adapters afterwards

    def _may_end(self):
        kind = type(self.query)
        return may_end(str.__str__(self.query)) if issubclass(kind, str) else may_end(self._decoded(self.query)) if kind is bytes else True

    def sent(self) -> Sent | None:
        """None: it is no text."""
        kind = type(self.query)
        if issubclass(kind, str):
            return Sent(str.__str__(self.query), self.params)
        if kind is bytes:
            return Sent(self._decoded(self.query), self.params)
        if kind.__module__ != 'psycopg2.sql':
            return None
        from psycopg2 import sql
        text = composed(self.query, sql)
        return self.ran() if text is None else Sent(text, self.params)

    def ran(self) -> Sent | None:
        """The text that Postgres got, with all values in it."""
        text = _query_of(self.cursor)
        return Sent(self._decoded(text)) if text else None

    def _decoded(self, text):
        return text.decode(ext.encodings.get(_encoding_of(self.connection), 'utf-8'), 'replace')

    def tell(self, line, sent, error):
        cursor = self.cursor
        count = _count_of(cursor)                            # of a text with several statements only the last one tells
        reading = Reading(line, sent, place_now(sent.text), count if count >= 0 and len(look(sent.text).statements) == 1 else None)
        if error:
            return reading.failed(*_failure_of(error))
        columns = [(column.name, column.table_oid, column.table_column, column.type_code) for column in _columns_of(cursor) or ()]
        if not columns:
            return reading.done()
        names, factory = None, _factory_of(cursor)
        if isinstance(factory, type) and issubclass(factory, dict):                          # of columns with one name it keeps the last
            last = {name: i for i, (name, *_) in enumerate(columns)}
            columns = [column for i, column in enumerate(columns) if last[column[0]] == i]
            names = [name for name, *_ in columns]
        if reading.expect([column[:3] for column in columns], count):
            ways = {i: way for i, (*_, kind) in enumerate(columns) if (way := self._way_of(kind))}
            reading.ready(frozenset(ways))
            _hold(cursor, (reading, names, len(columns), ways))

    def _way_of(self, kind):
        """What to do with the values of a type. The app can have a converter of its own for a cursor, a connection or all of them."""
        for types in (_types_at(self.cursor), _types_in(self.connection), ext.string_types):
            converter = types.get(kind) if types else None
            if converter is not None:
                way = _way_through(converter)
                return _pack_json if way is packed and kind in JSON else way
        return None


class _Called(_Asked):
    """A `callproc`."""

    def given(self, params):
        return None

    def sent(self):
        return self.ran()


class _Many(_Asked):
    """An `executemany`. The driver runs its sets one after the other."""

    def given(self, params):
        return Sets(params, partial(readable, is_own=cache(_writes)))

    def sent(self):
        sent = super().sent()
        return sent and Sent(sent.text)

    def tell(self, line, sent, error):
        self.params.tell(line, sent.text, place_now(sent.text), _failure_of(error) if error else None, _count_of(self.cursor))


def _answered(asked, error):
    connection, call = asked.connection, asked.call
    if call is None:
        return
    code, _ = _failure_of(error)
    if error is None or code:
        call.line.hear(connection)
    sent = asked.sent()
    seen = sent if type(asked) is _Many else with_values(sent, asked.ran)                   # of many sets the library keeps only the last text
    follow(call, connection, seen or Sent(''), None if error else _status_of(asked.cursor) or '', code, _state_of(connection), lambda: sent and asked.tell(call.line, sent, error))


def _execute(cursor, own, args, kwargs, kind):
    __traceback_hide__ = True
    if not is_on() or _connection_of(cursor) is None:        # a class of the app has not called the `__init__` of the library
        return own(*args, **kwargs)
    quietly(_leave, cursor)
    asked = quietly(kind, cursor, args, kwargs)
    if kind is _Many and asked:
        if len(args) > 1:
            args = (args[0], asked.params, *args[2:])
        elif 'vars_list' in kwargs:
            kwargs = {**kwargs, 'vars_list': asked.params}
    try:
        result = own(*args, **kwargs)
    except Exception as error:
        quietly(_answered, asked, error)
        raise
    except BaseException:                                    # Ctrl+C
        if asked and asked.call:
            quietly(asked.call.give_up)
        raise
    quietly(_answered, asked, None)
    return result


# ---- Results

# The converters that the library has from the start, and its own functions in others. They make of a value only what Postgres has sent.
_HOME, _LOADS = os.path.dirname(library.__file__), json.loads
_OF_LIBRARY = {'register_uuid.<locals>.<lambda>': None, 'HstoreAdapter.parse': packed, '_create_json_typecasters.<locals>.typecast_json': packed}
_OF_DJANGO = 'django/db/backends/postgresql/base.py'         # it reads JSON later, and has the text come as it is


def _leave_out(value):
    return packed(UNKNOWN)


def _pack_json(value):
    return packed(as_json(value))


def _pack_text(value):
    try:
        return packed(as_json(value and json.loads(value)))
    except ValueError:                                       # a number with thousands of digits, for example
        return packed(UNKNOWN)


def _is_list(converter):
    return any(type(part) is type(converter) for part in gc.get_referents(converter))


_OWN = {id(one): (one, packed if _is_list(one) or 17 in one.values or JSON[0] in one.values or JSON[1] in one.values else None)
        for one in (*ext.string_types.values(), ext.UNICODE, ext.UNICODEARRAY)}


def _way_through(converter):
    """
    What to do with the values of a converter. None: they are those that Postgres has sent, and nobody can change them. psycopg2 does not say what a converter
    got, so what one of the app gives is not told at all: it may have decrypted it.
    """
    if id(converter) in _OWN:
        return _OWN[id(converter)][1]
    parts = gc.get_referents(converter)
    for part in parts:
        if type(part) is type(converter):                    # an array, and the converter for one value of it
            return packed if _way_through(part) in (None, packed) else _leave_out
    function = next((getattr(part, '__func__', part) for part in parts if type(part) in (FunctionType, MethodType)), None)
    code = getattr(function, '__code__', None)
    if code is None or not code.co_filename.startswith(_HOME) or code.co_qualname not in _OF_LIBRARY:
        return _leave_out
    if 'loads' in code.co_freevars:
        loads = function.__closure__[code.co_freevars.index('loads')].cell_contents
        if loads is not _LOADS:
            is_text = type(loads) is FunctionType and loads.__code__.co_filename.replace(os.sep, '/').endswith(_OF_DJANGO)
            return _pack_text if is_text else _leave_out
    return _OF_LIBRARY[code.co_qualname]


def _leave(cursor):
    """Nobody can read the rows of its last query any more."""
    last = _held(cursor)
    if last is not None:
        _hold(cursor, None)
        last[0].done()


def _values_of(row, names, count):
    """A row as the library or a class of the app has made it, read with the methods of the base class."""
    kind = type(row)
    if names is not None:
        return [dict.get(row, name, UNKNOWN) for name in names] if issubclass(kind, dict) else [UNKNOWN] * count
    for base in (tuple, list):
        if issubclass(kind, base) and base.__len__(row) == count:
            return list(base.__iter__(row))
    return [UNKNOWN] * count


def _took(cursor, last, rows):
    reading, names, count, ways = last
    told = rows[:MAX_ROWS + 1]
    if names is not None or {*map(type, told)} != {tuple}:
        told = [_values_of(row, names, count) for row in told]
    if ways:
        told = [tuple([ways[i](value) if i in ways else value for i, value in enumerate(row)]) for row in told]
    if rows and not reading.take(told):
        _hold(cursor, None)


def _fetch(cursor, own, args, kwargs, rows_of):
    __traceback_hide__ = True
    got = own(*args, **kwargs)
    last = _held(cursor)
    if last is not None:
        quietly(_took, cursor, last, rows_of(got))
    return got


# ---- The end of a transaction

def _end(connection, own, args, kwargs, how):
    __traceback_hide__ = True
    if how in ('commit', 'rollback') and _autocommit_of(connection) and _ready_of(connection) != ext.STATUS_BEGIN:
        return own(*args, **kwargs)                          # nothing is sent, so it ends nothing of another thread either
    call = quietly(_call_of, connection, True) if is_on() else None
    if call is None:
        return own(*args, **kwargs)
    if _ready_of(connection) != ext.STATUS_BEGIN:            # the library has begun no transaction, so it ends none, also if the app has written `begin`
        try:
            result = own(*args, **kwargs)
        finally:
            quietly(_was_unseen, connection, call)
        if how == 'reset':
            call.line.path = SearchPath()
        return result
    try:
        result = own(*args, **kwargs)
    except Exception as error:
        quietly(_ended, connection, how, call, error)
        raise
    except BaseException:
        quietly(call.give_up)
        raise
    quietly(_ended, connection, how, call, None)
    return result


def _ended(connection, how, call, error):
    line, (code, message) = call.line, _failure_of(error)
    text = 'COMMIT' if how == 'commit' else 'ROLLBACK'

    def report():
        if how == 'commit' and error and line.tx:
            Reading(line, Sent(text), place_now(text)).failed(code, message)
    follow(call, connection, Sent(text), None if error else 'ROLLBACK' if call.state == BROKEN else text, code, _state_of(connection), report)
    if how == 'reset':
        line.path = SearchPath()


def _was_unseen(connection, call):
    with call.line.lock:
        call.end()
        state = _state_of(connection)
        if state in (IDLE, GONE) or not call.is_sure(state):
            call.line.tx = None


def _dropped(connection):
    line = _held(connection)
    if line:
        forgotten(line, _state_of(connection))


# ---- Connections of the tool's own

class _Own(Own):
    """With the class of the library itself, in the mode in which no call of it waits."""

    def __init__(self, address: str):
        self.connection = plain._connect(address, async_=1)
        try:
            self._settle(monotonic() + CONNECT)
        except BaseException:
            self.close()
            raise

    def _settle(self, end):
        while (step := self.connection.poll()) != ext.POLL_OK:
            self.wait(self.connection.fileno(), step == ext.POLL_WRITE, end)

    def answer(self, text, params, end):
        cursor = self.connection.cursor()
        if params is not None and len(statements_of(text)) > 1:
            raise asking.Failed('42601', 'more than one statement')                         # one of them could end the transaction that only reads
        try:
            if params:
                text, params = for_driver(text, params, '$')
            cursor.execute(text, params or None)
            self._settle(end)
            return [list(row) for row in cursor.fetchall()] if cursor.description else []
        except plain.Error as error:
            if error.pgcode is None:
                raise
            self.refuse(error.pgcode, error.diag.message_primary)

    def socket(self):
        return self.connection.fileno()

    def close(self):
        self.connection.close()
