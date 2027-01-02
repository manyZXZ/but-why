"""Uses `sqlite3` in every way apps do and prints all they can see of it. The test compares a run with the tool to one without."""
import copy
import json
import os
import pickle
import re
import sqlite3
import sys
import tempfile
import threading
import warnings
import weakref
from datetime import date, datetime
from decimal import Decimal
from sqlite3 import dbapi2

seen = {}


def shown(value):
    if isinstance(value, sqlite3.Row):
        return ['Row', value.keys(), *map(shown, value)]
    if isinstance(value, dict):
        return {str(name): shown(one) for name, one in value.items()}
    if isinstance(value, (list, tuple)):
        return [type(value).__name__, *map(shown, value)]
    return value if value is None or type(value) in (bool, int, float) else re.sub(r'0x[0-9A-Fa-f]+', '0x', value if type(value) is str else repr(value))


def note(name, step):
    """What a step gives, or how it fails."""
    assert name not in seen, name
    try:
        seen[name] = shown(step())
    except BaseException as error:
        seen[name] = {'error': type(error).__name__, 'text': str(error).replace(folder, 'folder'), 'args': len(error.args), 'own': sorted(vars(error)),
                      'code': getattr(error, 'sqlite_errorname', None), 'context': type(error.__context__).__name__}


def attributes(one):
    """What an error says of an attribute that is not there, or that cannot be changed."""
    for name in ('nothing', 'execute', 'in_transaction', 'description', 'isolation_level', '__dict__'):
        for step, *more in ((getattr,), (setattr, 5), (delattr,)):
            try:
                step(one, name, *more)
            except (AttributeError, TypeError) as error:
                yield step.__name__, name, type(error).__name__, str(error), len(error.args), getattr(error, 'name', None), getattr(error, 'obj', None) is one


with_one = sqlite3.connect(':memory:')
seen['attributes'] = [*attributes(with_one), *attributes(with_one.cursor())]          # before the app makes a class of these two


class OwnCursor(sqlite3.Cursor):
    def execute(self, sql, *more):
        return super().execute(f'{sql} -- own', *more)


class OwnConnection(sqlite3.Connection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.made = []

    def cursor(self, factory=OwnCursor):
        self.made.append(factory.__name__)
        return super().cursor(factory)

    def commit(self):
        self.made.append('commit')
        super().commit()

    @property
    def broken(self):
        self.made.append('broken')
        return self.nowhere


class Point:
    def __init__(self, x):
        self.x = x

    def __conform__(self, protocol):
        calls.append('conform')
        return f'point {self.x}'


def as_dict(cursor, row):
    return {name: value for (name, *_), value in zip(cursor.description, row)}


def state(con, cur=None):
    return [con.in_transaction, con.total_changes, *([cur.rowcount, cur.lastrowid, cur.description, cur.arraysize] if cur else [])]


def elsewhere(step):
    thread = threading.Thread(target=step)
    thread.start()
    thread.join()


calls = []
with warnings.catch_warnings(record=True) as warned, tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
    warnings.simplefilter('always')
    file = os.path.join(folder, 'a.db')

    # ---- Connections and their classes
    con = sqlite3.connect(file, timeout=0.1)
    cur = con.cursor()
    note('classes', lambda: [type(con) is sqlite3.Connection, type(cur) is sqlite3.Cursor, type(con.execute('select 1')) is sqlite3.Cursor, sqlite3.Cursor is dbapi2.Cursor,
                             repr(con), repr(cur), sqlite3.Connection.__qualname__, sqlite3.Cursor.__module__, sqlite3.connect.__name__, cur.connection is con, iter(cur) is cur])
    note('docs', lambda: [sqlite3.Connection.__doc__, sqlite3.connect.__doc__])
    for name, one in (('connection', con), ('cursor', cur)):
        note(f'{name}: room for more', lambda: hasattr(one, '__dict__'))
        note(f'{name}: a weak reference', lambda: type(weakref.ref(one)).__name__ if name == 'cursor' else None)
        for how in (lambda: pickle.dumps(one), lambda: copy.copy(one)):
            try:
                how()
            except Exception as error:
                seen.setdefault(f'{name}: copies', []).append(type(error).__name__)
    note('no such folder', lambda: sqlite3.connect(os.path.join(folder, 'no', 'x.db')))
    note('no name', lambda: sqlite3.connect())
    note('no file name', lambda: sqlite3.connect(5.5))
    note('a wrong setting', lambda: sqlite3.connect(file, other=1))
    note('no class of a connection', lambda: sqlite3.connect(file, factory=5))
    note('a function that makes one', lambda: sqlite3.connect(file, factory=lambda *args, **kwargs: [args[1:], sorted(kwargs)]))
    note('by the class', lambda: sqlite3.Connection(file).execute('select 1').fetchone())
    note('bytes', lambda: sqlite3.connect(os.fsencode(file)).execute('select 1').fetchone())
    with open(os.path.join(folder, 'text.db'), 'w') as text:
        text.write('this is no database, only a text that is longer than a header of one. ' * 20)
    note('no database: opened', lambda: type(sqlite3.connect(os.path.join(folder, 'text.db'))).__name__)
    note('no database: asked', lambda: sqlite3.connect(os.path.join(folder, 'text.db')).execute('select * from t'))

    def wide():
        own = sqlite3.connect(os.path.join(folder, 'wide.db'))
        own.execute("pragma encoding = 'UTF-16le'")
        own.execute('pragma page_size = 8192')
        own.execute('create table t (a)')
        return own.execute('pragma encoding').fetchone(), own.execute('pragma page_size').fetchone()
    note('settings of a new file', wide)

    # ---- Statements
    note('create', lambda: [con.execute('create table t (id integer primary key, name text unique, n int)').description, *state(con)])
    note('insert', lambda: [cur.execute('insert into t (name, n) values (?, ?)', ('a', 1)) is cur, *state(con, cur)])
    note('insert: by name', lambda: [cur.execute('insert into t (name, n) values (:name, :n)', {'name': 'b', 'n': 2}) is cur, *state(con, cur)])
    note('insert: the same', lambda: cur.execute('insert into t (name, n) values (?, ?)', ('a', 1)))
    note('after an error', lambda: state(con, cur))
    note('select', lambda: [cur.execute('select * from t order by id').fetchone(), *state(con, cur), cur.fetchone(), cur.fetchone(), cur.fetchone(), *state(con, cur)])
    note('update', lambda: [con.execute('update t set n = n + 1').rowcount, con.execute('update t set n = 0 where id = 9').rowcount, con.execute('delete from t where id = 9').rowcount])
    note('returning', lambda: [(one := con.execute("insert into t (name) values ('c'), ('d') returning id")).rowcount, one.fetchone(), one.rowcount, one.fetchall(), one.rowcount, one.lastrowid])
    note('returning: open while saving', lambda: [one := con.execute("insert into t (name) values ('e'), ('f') returning id"), con.commit()])
    note('returning: forgotten', lambda: [con.execute("insert into t (name) values ('g') returning id") and None, con.commit(), con.in_transaction])
    for name, step in {'nothing': lambda: cur.execute(), 'no text': lambda: cur.execute(5), 'a name': lambda: cur.execute(sql='select 1'), 'three': lambda: cur.execute('select 1', (), ()),
                       'two statements': lambda: con.execute('select 1; select 2'), 'no SQL': lambda: con.execute('selec'), 'too few': lambda: con.execute('select ?', ()),
                       'no list': lambda: con.execute('select ?', 5), 'no value': lambda: con.execute('select ?', (object(),)), 'too long': lambda: con.execute('select ?', (2 ** 70,)),
                       'half a letter': lambda: con.execute('select ?', ('\ud800',)), 'a missing name': lambda: con.execute('select :a', {}), 'a zero in it': lambda: con.execute('select \0 1'),
                       'empty': lambda: con.execute('').fetchall(), 'a comment': lambda: con.execute('-- only').fetchall(), 'many: no list': lambda: con.executemany('insert into t (n) values (?)', 5),
                       'many: select': lambda: con.executemany('select ?', [(1,)]), 'many: one argument': lambda: con.executemany('select 1'), 'many: three': lambda: con.executemany('a', [], 5),
                       'script: no text': lambda: con.executescript(5), 'script: a zero': lambda: con.executescript('select 1;\0'), 'script: wrong': lambda: con.executescript('select 1; selec'),
                       'fetchmany: a text': lambda: cur.fetchmany('a'), 'fetchone: too many': lambda: cur.fetchone(1), 'cursor: no class': lambda: con.cursor(5),
                       'cursor: another class': lambda: con.cursor(lambda con: 5), 'cursor: two': lambda: con.cursor(OwnCursor, OwnCursor), 'commit: more': lambda: con.commit(1)}.items():
        note(f'wrong: {name}', step)
        note(f'wrong: {name}, after it', lambda: con.in_transaction)
    note('a Row as parameters', lambda: [con.execute('select ?, ?', sqlite3.Row(con.execute('select 1, 2'), (3, 4))).fetchone()])

    # ---- Rows
    numbers = 'with recursive a(n) as (select 1 union all select n + 1 from a where n < 250) select n, n * 2 as twice from a'
    note('fetchmany', lambda: [len(con.execute(numbers).fetchmany(size)) for size in (1, 7, 249, 250, 300)] + [len((one := con.execute(numbers)).fetchmany()), len(one.fetchmany(0) or 'x')])
    note('mixed', lambda: [(one := con.execute(numbers)).fetchone(), next(one), len(one.fetchmany(5)), sum(n for n, _ in one), one.fetchone(), one.fetchall(), list(one)])
    note('the end', lambda: next(con.execute('select 1 where 0')))
    con.create_function('counted', 1, lambda n: calls.append(n) or n)

    def steps():
        calls.clear()
        one = con.execute('select counted(id) from t order by id')
        first = one.fetchone()
        return first, list(calls), one.fetchmany(2), list(calls)
    note('the rows that SQLite has made', steps)
    for name, factory in {'Row': sqlite3.Row, 'dict': as_dict, 'of the app': lambda cursor, row: (cursor.row_factory is not None, type(row).__name__, *row), 'list': lambda _, row: list(row)}.items():
        con.row_factory = factory
        note(f'{name}: of the connection', lambda: [(one := con.execute('select id, name as "n m" from t order by id')).fetchone(), one.fetchmany(1), next(one), one.fetchall(), one.row_factory is factory])
        note(f'{name}: 250 rows', lambda: [len(rows := con.execute(numbers).fetchall()), rows[0], rows[249], len(list(con.execute(numbers)))])
    con.row_factory = None
    cur.row_factory = as_dict
    note('of the cursor', lambda: [cur.execute('select 1 as a').fetchone(), cur.row_factory is as_dict, con.row_factory])
    cur.row_factory = lambda _, row: 1 // (row[0] - 2) or row

    def halfway():
        one = []
        cur.execute('select id from t order by id')
        for _ in range(4):
            try:
                one.append(cur.fetchone())
            except ZeroDivisionError as error:
                one.append(repr(error))
        return one
    note('a factory that fails', halfway)
    note('a factory that fails: all', lambda: cur.execute('select id from t order by id').fetchall())
    note('a factory that fails: the rest', lambda: cur.fetchall())

    def change(cursor, row):
        cursor.row_factory = None
        return 'changed', row
    cur.row_factory = change
    note('a factory that takes itself away', lambda: [cur.execute('select id from t order by id limit 3').fetchall(), cur.row_factory])
    cur.row_factory = None

    # ---- Converters and adapters
    sqlite3.register_converter('loud', lambda text: calls.append(text) or text.decode().upper())
    sqlite3.register_converter('fails', lambda text: 1 // 0)
    sqlite3.register_adapter(Decimal, lambda value: calls.append(value) or str(value))
    sqlite3.register_adapter(complex, lambda value: 1 // 0)
    typed = sqlite3.connect(file, detect_types=sqlite3.PARSE_DECLTYPES | sqlite3.PARSE_COLNAMES)
    typed.execute('create table typed (id integer primary key, a loud, b date, c timestamp, d fails)')
    calls.clear()
    note('adapters', lambda: [typed.execute('insert into typed (a, b, c) values (?, ?, ?)', (Decimal('1.50'), date(2026, 1, 2), datetime(2026, 1, 2, 3, 4, 5, 6))).rowcount, typed.execute('select ?', (Point(1),)).fetchone(), calls[:]])
    note('an adapter that fails', lambda: typed.execute('select ?', (1j,)))
    note('adapt', lambda: [sqlite3.adapt(Decimal(2)), sqlite3.adapt(Point(2)), sqlite3.adapt(5)])
    calls.clear()
    note('converters', lambda: [typed.execute('select * from typed').fetchall(), typed.execute('select a as "a [loud]", b as "b [date]" from typed').fetchone(), [*map(str, calls)]])
    note('converters: Row', lambda: [setattr(typed, 'row_factory', sqlite3.Row), typed.execute('select * from typed').fetchone(), setattr(typed, 'row_factory', None)])
    typed.execute("insert into typed (d) values ('x')")
    note('a converter that fails', lambda: typed.execute('select d from typed order by id').fetchall())
    note('registers', lambda: [sqlite3.register_converter('x', 5), sqlite3.register_adapter(5, str)])
    note('registers: too few', lambda: sqlite3.register_converter('x'))
    for name, made in {'bytes': bytes, 'ignore': lambda text: text.decode(errors='ignore'), 'upper': lambda text: text.decode().upper()}.items():
        typed.text_factory = made
        note(f'text_factory: {name}', lambda: [typed.execute("select 'aé', cast(x'61ff' as text)").fetchone(), typed.text_factory is made])
    typed.text_factory = str
    note('text_factory: wrong text', lambda: typed.execute("select cast(x'61ff' as text)").fetchone())
    typed.commit()
    typed.close()

    # ---- Transactions
    note('with', lambda: [con.commit(), con.__enter__() is con, con.execute("insert into t (name) values ('w')").rowcount, con.in_transaction, con.__exit__(None, None, None), con.in_transaction])

    def in_with():
        with con:
            con.execute("insert into t (name) values ('lost')")
            raise KeyError('lost')
    note('with: an error', in_with)
    note('with: after it', lambda: [con.in_transaction, con.execute("select count(*) from t where name = 'lost'").fetchone()])
    note('script', lambda: [con.execute("insert into t (name) values ('s')") and None, (one := con.executescript("insert into t (name) values ('s2'); select 1;")).fetchall(), *state(con, one)])
    note('script: a trigger', lambda: [con.executescript('create table log (x); create trigger tr after insert on log begin insert into log select 1 where 0; end') and None, con.in_transaction])
    note('isolation_level', lambda: [con.isolation_level, con.execute('insert into log values (1)') and con.in_transaction, setattr(con, 'isolation_level', None), con.in_transaction, con.isolation_level])
    note('isolation_level: wrong', lambda: setattr(con, 'isolation_level', 'other'))
    note('isolation_level: deleted', lambda: delattr(con, 'isolation_level'))
    note('words', lambda: [con.execute(sql) and con.in_transaction for sql in ('begin', 'savepoint a', 'rollback to a', 'release a', 'commit', 'savepoint b', 'release b', 'begin', 'rollback')])
    note('words: wrong', lambda: con.execute('commit'))
    con.isolation_level = ''
    other = sqlite3.connect(file, timeout=0)
    other.execute('begin immediate')
    note('busy', lambda: con.execute('insert into log values (2)'))
    note('busy: after it', lambda: con.in_transaction)
    other.rollback()
    con.rollback()
    con.execute('insert into log values (3)')
    other.execute('begin')
    other.execute('select * from log').fetchone()
    note('busy: commit', lambda: con.commit())
    note('busy: commit of with', lambda: con.__exit__(None, None, None))
    note('busy: after the commit', lambda: con.in_transaction)
    other.rollback()
    con.rollback()
    if sys.version_info >= (3, 12):
        own = sqlite3.connect(file, autocommit=False)
        note('autocommit', lambda: [own.autocommit, own.in_transaction, own.execute('insert into log values (4)').rowcount, own.commit(), own.in_transaction, own.rollback(), own.in_transaction,
                                    setattr(own, 'autocommit', True), own.in_transaction, own.autocommit, own.execute('begin') and own.commit(), own.in_transaction, own.rollback(), own.in_transaction])
        note('autocommit: wrong', lambda: setattr(own, 'autocommit', 5))
        own.close()

    # ---- What a list of parameters goes through
    def slow():
        try:
            for n in range(3):
                calls.append(n)
                yield f'many {n}', calls.append(f'of {n}')
        finally:
            calls.append('closed')
    calls.clear()
    note('executemany', lambda: [(one := con.executemany('insert into t (name, n) values (?, ?)', slow())).rowcount, one.lastrowid, one.description, calls[:]])
    calls.clear()
    note('executemany: an error', lambda: con.executemany('insert into t (id, name) values (1, ?)', ((name,) for name, _ in slow())))
    note('executemany: after it', lambda: [calls[:], con.in_transaction])
    note('executemany: of the app', lambda: con.executemany('insert into t (name) values (?)', ((1 // 0,) for _ in 'a')))
    note('executemany: nothing', lambda: [con.executemany('insert into t (name) values (?)', []).rowcount, con.in_transaction])
    con.commit()

    # ---- Other ways into the library
    note('a class of the app', lambda: [(own := sqlite3.connect(file, factory=OwnConnection)).execute('select 1').fetchone(), own.cursor().execute('select 2').fetchone(), own.cursor(sqlite3.Cursor).execute('select 3').fetchone(),
                                        own.executemany('insert into log values (?)', [(7,)]).rowcount, own.commit(), own.made, type(own).__name__, isinstance(own, sqlite3.Connection), own.close()])

    own = sqlite3.connect(file, factory=OwnConnection)
    note('a class of the app: nothing there', lambda: own.nothing)
    note('a class of the app: nothing there either', lambda: OwnCursor(own).nothing)
    note('a class of the app: a property that fails', lambda: own.broken)
    note('a class of the app: it ran once', lambda: own.made)
    own.close()

    class Forgets(sqlite3.Cursor):
        def __init__(self, con):
            pass
    note('a class that forgets', lambda: Forgets(con).execute('select 1'))
    note('a class that forgets: reads', lambda: Forgets(con).fetchone())
    traced = []
    con.set_trace_callback(traced.append)
    con.set_authorizer(lambda *args: traced.append(args[:3]) or sqlite3.SQLITE_OK)
    note('traced', lambda: [con.execute('insert into log values (?)', (8,)).rowcount, con.execute('select x from log').fetchall(), con.commit(), con.execute('create table late (a)') and None, traced[:]])
    con.set_trace_callback(None)
    con.set_authorizer(None)
    con.set_progress_handler(lambda: 1, 50)
    note('stopped', lambda: con.execute(numbers).fetchall())
    con.set_progress_handler(None, 0)

    def interrupted():
        one = con.execute(numbers)
        first = one.fetchone()
        con.interrupt()
        return first, one.fetchall()
    note('interrupt', interrupted)
    note('iterdump', lambda: [*con.iterdump()])
    target = sqlite3.connect(os.path.join(folder, 'copy.db'))
    note('backup', lambda: [con.backup(target, pages=1, progress=lambda *args: None), target.execute('select count(*) from t').fetchone()])
    note('backup: to itself', lambda: con.backup(con))
    note('serialize', lambda: [(own := sqlite3.connect(':memory:')).deserialize(con.serialize()), own.execute('select count(*) from t').fetchone()])
    note('blobopen', lambda: [target.execute("insert into log values (x'00')") and None, target.blobopen('log', 'x', target.execute('select max(rowid) from log').fetchone()[0]).read()])
    target.close()
    con.create_function('nested', 1, lambda n: con.execute('select ? + 1', (n,)).fetchone()[0])
    note('a query in a query', lambda: con.execute('select nested(1), nested(2)').fetchall())
    note('a function that fails', lambda: [con.create_function('fails', 0, lambda: 1 // 0), con.execute('select fails()').fetchall()])

    running = con.execute('select id from t order by id')
    for name, step in {'execute': lambda: con.execute('select 1'), 'fetchone': lambda: running.fetchone(), 'commit': lambda: con.commit(), 'close': lambda: con.close()}.items():
        elsewhere(lambda: note(f'another thread: {name}', step))
        seen[f'another thread: {name}']['text'] = re.sub(r'\d{3,}', 'N', seen[f'another thread: {name}']['text'])
    note('another thread: goes on', lambda: running.fetchone())
    running.close()
    shared = sqlite3.connect(file, check_same_thread=False, timeout=5)
    elsewhere(lambda: note('a shared connection', lambda: [shared.execute('select count(*) from t').fetchone(), shared.execute('insert into log values (9)').rowcount, shared.commit()]))
    shared.close()

    # ---- Nothing stays open because of the tool
    note('let go', lambda: [con.execute('select * from t').fetchone() and None, con.execute('create table gone (a)') and None, con.execute('drop table gone').rowcount])
    try:
        con.execute('insert into late values (1, 2, 3)')
    except sqlite3.Error:
        note('let go: in an error', lambda: con.execute('drop table late').rowcount)
    note('closed', lambda: [cur.close(), con.commit(), con.close(), con.close()])
    for name, step in {'execute': lambda: con.execute('select 1'), 'commit': lambda: con.commit(), 'cursor': lambda: con.cursor(), 'cursor.execute': lambda: cur.execute('select 1'),
                       'fetchone': lambda: cur.fetchone(), 'total': lambda: con.total_changes, 'in_transaction': lambda: con.in_transaction, 'with': lambda: con.__exit__(None, None, None)}.items():
        note(f'closed: {name}', step)
    other.close()
    last = sqlite3.connect(file)
    note('the file in the end', lambda: [*last.iterdump()])
    last.close()
    seen['warnings'] = sorted({f'{one.category.__name__}: {re.sub("0x[0-9A-Fa-f]+", "0x", str(one.message))}' for one in warned})
    # With the line that each points to. An object that is let go of warns wherever the app is just then.
    seen['warned at'] = sorted({f'{os.path.basename(one.filename)}:{one.lineno} {str(one.message)[:30]}' for one in warned if one.category is not ResourceWarning})

print(json.dumps(seen))
