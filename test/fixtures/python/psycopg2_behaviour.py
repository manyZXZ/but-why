"""Uses psycopg2 in every way apps do and prints all they can see of it. The test compares a run with the tool to one without.
It needs an empty table: things (id int primary key, name text, more jsonb)."""
import copy
import gc
import io
import json
import os
import pickle
import select
import sys
import traceback
import warnings

import psycopg2
import psycopg2.extensions
import psycopg2.extras
import psycopg2.pool
from psycopg2 import sql

url = os.environ['DATABASE_URL']
seen = {}
warnings.simplefilter('always')
warned = []
warnings.showwarning = lambda message, category, *_: warned.append([category.__name__, str(message)])


def shown(value):
    """Nothing in here differs from one run to the next."""
    if isinstance(value, dict):
        return {'type': type(value).__name__, 'items': [[str(key), shown(one)] for key, one in value.items()]}
    if isinstance(value, (list, tuple)):
        return [type(value).__name__, *map(shown, value)]
    if value is None or isinstance(value, (bool, int, str)):
        return value
    return f'{type(value).__name__} {bytes(value) if isinstance(value, memoryview) else value}'


def places(error):
    """The app's own lines in the traceback."""
    return [line.lineno for line in traceback.extract_tb(error.__traceback__) if line.filename == __file__]


def shown_error(error):
    return {'type': f'{type(error).__module__}.{type(error).__qualname__}', 'text': str(error), 'args': shown(error.args), 'code': getattr(error, 'pgcode', None),
            'of the cursor': type(getattr(error, 'cursor', None)).__name__, 'places': places(error), 'cause': error.__cause__ and shown_error(error.__cause__),
            'context': error.__context__ and shown_error(error.__context__)}


def failed(run, *args, **kwargs):
    try:
        return ['no error', shown(run(*args, **kwargs))]
    except BaseException as error:
        return shown_error(error)


def state(cursor):
    return {'type': f'{type(cursor).__module__}.{type(cursor).__qualname__}', 'rowcount': cursor.rowcount, 'rownumber': cursor.rownumber, 'status': cursor.statusmessage, 'closed': cursor.closed,
            'columns': cursor.description and [[*column] for column in cursor.description], 'query': cursor.query and cursor.query.decode(), 'text': repr(cursor).split(' at 0x')[0],
            'factory': str(cursor.row_factory), 'oid': cursor.lastrowid, 'size': [cursor.arraysize, cursor.itersize], 'name': cursor.name}


number = 0


def new():
    global number
    number += 1
    return number


INSERT = 'insert into things values (%s, %s) returning *'
connection = psycopg2.connect(url)
seen['connection'] = [type(connection).__name__, type(connection).__module__, isinstance(connection, psycopg2.extensions.connection), repr(connection).split(' at 0x')[0], connection.dsn,
                      connection.cursor_factory, sorted(name for name in dir(connection) if name[0] != '_'), connection.status, connection.autocommit]
seen['connect'] = [psycopg2.connect.__name__, psycopg2.connect.__module__, psycopg2.connect.__doc__[:40]]


def text_of(step, *args):
    try:
        return step(*args)
    except AttributeError as error:
        return [str(error), error.name]


seen['no such attribute'] = [[text_of(setattr, one, 'mine', 1), text_of(getattr, one, 'mine'), text_of(delattr, one, 'mine'), text_of(getattr, one, '__dict__')] for one in (connection, connection.cursor())]
seen['methods are read-only'] = [[text_of(setattr, one, name, print), text_of(delattr, one, name)] for one, name in (
    (connection, 'commit'), (connection, 'cancel'), (connection.cursor(), 'execute'), (connection.cursor(), 'mogrify'))]

# ---- One query
cursor = connection.cursor()
seen['cursor'] = [isinstance(cursor, psycopg2.extensions.cursor), cursor.connection is connection, sorted(name for name in dir(cursor) if name[0] != '_')]
seen['execute'] = [cursor.execute(INSERT, (new(), 'one')), state(cursor)]
seen['fetchone'] = [shown(cursor.fetchone()), shown(cursor.fetchone()), state(cursor)]
cursor.execute('select n, n * 2 as n from generate_series(1, 5) n')
seen['select'] = [shown(cursor.fetchmany(2)), state(cursor), shown(cursor.fetchmany()), shown(cursor.fetchall()), shown(cursor.fetchall())]
cursor.execute('select * from generate_series(1, 3)')
seen['iteration'] = [shown(row) for row in cursor]
cursor.execute('select * from generate_series(1, 5)')
cursor.scroll(3)
seen['scroll'] = [shown(cursor.fetchone()), cursor.scroll(0, 'absolute'), shown(cursor.fetchmany(size=2)), failed(cursor.scroll, 9)]
cursor.execute('select %(a)s, %(b)s, %(a)s', {'a': 1, 'b': 'x', 'c': 'not used'})
seen['named'] = shown(cursor.fetchall())
cursor.execute("select '100%%'")
seen['percent'] = [shown(cursor.fetchone())]
cursor.execute("select '100%%', %s", ('5%',))
seen['percent'].append(shown(cursor.fetchone()))
cursor.execute(query='select %s', vars=[7])
seen['by name'] = [shown(cursor.fetchone()), failed(cursor.execute, 'select 1', params=())]
cursor.execute(sql.SQL('select {} from {} where id = {}').format(sql.Identifier('name'), sql.Identifier('things'), sql.Placeholder()), (1,))
seen['composed'] = shown(cursor.fetchall())
cursor.execute(sql.SQL('select {}').format(sql.Literal("it's")))
seen['literal'] = [shown(cursor.fetchall()), state(cursor)]
cursor.execute(b'select 7')
seen['bytes'] = shown(cursor.fetchall())
cursor.execute('select id from things where id in %s', ((1, 2),))
seen['in'] = [shown(cursor.fetchall()), cursor.mogrify('select %s, %s', (1, "it's")).decode()]
cursor.execute('select 1 as a; select 2 as b')
seen['several statements'] = [shown(cursor.fetchall()), failed(cursor.nextset)]
cursor.execute('set local work_mem to 1000')
seen['no rows'] = [state(cursor), failed(cursor.fetchall), failed(next, cursor)]
cursor.execute("select 1.50::numeric, 'a'::bytea, now() is null, array[1, null], '{\"a\": [1]}'::jsonb, '10.0.0.1'::inet, 'NaN'::float8, interval '1 day', '2026-01-01'::date, null")
seen['values'] = shown(cursor.fetchone())
cursor.execute('select %s::jsonb, %s, %s, %s', (psycopg2.extras.Json({'a': 1}), [1, 2], 'x' * 10, None))
seen['parameters'] = shown(cursor.fetchone())
cursor.callproc('upper', ['abc'])
seen['callproc'] = [shown(cursor.fetchone()), state(cursor)]

# ---- Rows as the app wants them
for factory in (psycopg2.extras.DictCursor, psycopg2.extras.RealDictCursor, psycopg2.extras.NamedTupleCursor):
    with connection.cursor(cursor_factory=factory) as inside:
        rows = []
        for query in ('select id, name from things', 'select 1 as a, 2 as a, 3 as b' if factory is not psycopg2.extras.NamedTupleCursor else 'select 1 as a, 3 as b'):
            inside.execute(query)
            rows.append(shown(inside.fetchone()))
            inside.execute(query)
            rows.append(shown(inside.fetchall()))
            inside.execute(query)
            rows.append([shown(row) for row in inside])
            inside.execute(query)
            rows.append(shown(inside.fetchmany(5)))
        inside.execute('select 1 as first')
        row = inside.fetchone()
        seen[f'rows, {factory.__name__}'] = [rows, type(inside).__name__, type(inside).__qualname__, isinstance(inside, factory), sorted(vars(inside)),
                                             shown(pickle.loads(pickle.dumps(row))) if factory is not psycopg2.extras.NamedTupleCursor else row.first, shown(copy.copy(row)) if factory is not psycopg2.extras.NamedTupleCursor else None]
for factory in (psycopg2.extras.DictConnection, psycopg2.extras.RealDictConnection, psycopg2.extras.NamedTupleConnection):
    other = psycopg2.connect(url, connection_factory=factory)
    inside = other.cursor()
    inside.execute('select id, name from things')
    seen[f'rows, {factory.__name__}'] = [type(other).__name__, isinstance(other, factory), type(inside).__name__, shown(inside.fetchall())]
    other.close()


class Loud:
    """A row of the app's own."""
    def __init__(self, cursor):
        self.values = [len(cursor.description)]

    def __setitem__(self, index, value):
        self.values.append([index, value])


cursor.row_factory = Loud
cursor.execute('select 1, 2')
seen['a row factory'] = [cursor.fetchone().values, cursor.row_factory is Loud]
cursor.row_factory = None
cursor.tzinfo_factory = None
cursor.execute("select '2026-01-01 10:00+00'::timestamptz")
seen['no time zones'] = shown(cursor.fetchone()[0].tzinfo)
number_as_text = psycopg2.extensions.new_type((23,), 'NUMBER_AS_TEXT', lambda value, cursor: f'{value} for a {type(cursor).__name__}')
psycopg2.extensions.register_type(number_as_text, connection)
cursor.execute('select 5')
seen['own converter'] = [shown(cursor.fetchone()), list(connection.string_types), cursor.cast(23, '5')]
connection.string_types.clear()


class OwnCursor(psycopg2.extensions.cursor):
    """A cursor class of the app's own."""
    def __init__(self, *args, **kwargs):
        seen.setdefault('own class', []).append([len(args), sorted(kwargs)])
        super().__init__(*args, **kwargs)
        self.mine = 1

    def execute(self, query, vars=None):
        seen['own class'].append(query)
        super().execute(f'{query} -- own', vars)

    def fetchone(self):
        return ['own', super().fetchone()]


class OwnConnection(psycopg2.extensions.connection):
    def __init__(self, dsn, *more):
        seen['own connection'] = [dsn, len(more)]
        super().__init__(dsn, *more)
        self.mine = 2

    def cursor(self, *args, **kwargs):
        return super().cursor(*args, cursor_factory=OwnCursor, **kwargs)


with_own = psycopg2.connect(url, connection_factory=OwnConnection)
inside = with_own.cursor()
inside.execute('select 4')
seen['own classes'] = [type(with_own).__name__, type(inside).__name__, with_own.mine, inside.mine, shown(inside.fetchone()), [kind.__name__ for kind in OwnCursor.__mro__]]
with_own.close()
made = psycopg2.connect(url, connection_factory=lambda dsn, *more: psycopg2.extensions.connection(dsn, *more))
inside = made.cursor()
inside.execute('select 5')
seen['a function makes it'] = [type(made).__name__, shown(inside.fetchone()), made.close()]
made = psycopg2.connect(url, cursor_factory=psycopg2.extras.DictCursor)
seen['cursor_factory'] = [made.cursor_factory is psycopg2.extras.DictCursor, type(made.cursor()).__name__, type(made.cursor(None, psycopg2.extras.RealDictCursor)).__name__, made.close()]
seen['a function makes cursors'] = type(connection.cursor(cursor_factory=lambda own, name=None: psycopg2.extensions.cursor(own, name))).__name__
connection.commit()

# ---- Errors
seen['the same key again'] = [failed(cursor.execute, INSERT, (1, 'again')), state(cursor), failed(cursor.execute, 'select 1'), connection.info.transaction_status, connection.rollback()]
seen['bad calls'] = [failed(cursor.execute, 'select %s', (1, 2)), failed(cursor.execute, 'select %s, %s', (1,)), failed(cursor.execute, 'select %s', 5), failed(cursor.execute, None), failed(cursor.execute, ''),
                     failed(cursor.execute, 'select %x', (1,)), failed(cursor.execute, 'select %(a)s', {}), failed(cursor.execute), failed(cursor.executemany, INSERT, 5),
                     failed(cursor.execute, 'select %s', (object,)), failed(connection.cursor, cursor_factory=5), failed(connection.cursor, cursor_factory=int), failed(connection.cursor, nope=1)]
connection.rollback()
seen['no such database'] = failed(psycopg2.connect, url.rsplit('/', 1)[0] + '/nowhere')['type']
seen['a wrong password'] = failed(psycopg2.connect, url, password='wrong')['type']
seen['bad connects'] = [failed(psycopg2.connect, 'nope'), failed(psycopg2.connect, url, nope=1), failed(psycopg2.connect, url, connection_factory=5)]

# ---- Many
many = connection.cursor()
seen['executemany'] = [many.executemany('insert into things values (%s, %s)', ((new(), f'many {one}') for one in range(3))), state(many)]
seen['executemany, nothing'] = [many.executemany('insert into things values (%s, %s)', []), state(many)]
connection.commit()
seen['executemany, fails'] = [failed(many.executemany, 'insert into things values (%s, %s)', [(new(), 'f1'), (1, 'f2'), (new(), 'f3')]), connection.rollback()]


def broken():
    yield new(), 'b1'
    raise KeyError('of the app')


seen['executemany, the app fails'] = [failed(many.executemany, 'insert into things values (%s, %s)', broken()), connection.rollback()]
seen['execute_values'] = [shown(psycopg2.extras.execute_values(many, 'insert into things (id, name) values %s returning id', [(new(), 'v1'), (new(), 'v2')], fetch=True)), many.query.decode()]
seen['execute_batch'] = [psycopg2.extras.execute_batch(many, 'insert into things values (%s, %s)', [(new(), 'w1'), (new(), 'w2')]), many.query.decode()]
connection.commit()

# ---- Transactions
COUNT = 'select count(*) from things'


def count(cursor):
    cursor.execute(COUNT)
    return cursor.fetchone()[0]


outside = psycopg2.connect(url)
outside.autocommit = True
watcher = outside.cursor()
with connection as same:
    cursor.execute(INSERT, (new(), 'with'))
    seen['with'] = [same is connection, count(watcher), count(cursor)]
seen['after with'] = [count(watcher), connection.closed, connection.status, connection.info.transaction_status]
try:
    with connection, connection.cursor() as inside:
        inside.execute(INSERT, (new(), 'lost'))
        raise ValueError('of the app')
except ValueError as error:
    seen['with, and the app fails'] = [shown_error(error), count(watcher), inside.closed, connection.closed]
cursor.execute(INSERT, (new(), 'by itself'))
cursor.execute('savepoint a')
seen['savepoint'] = [failed(cursor.execute, INSERT, (1, 'again')), cursor.execute('rollback to a'), cursor.statusmessage, connection.commit(), count(watcher), connection.commit(), connection.rollback()]
watcher.execute('begin')
watcher.execute(INSERT, (new(), 'in words'))
watcher.execute('rollback')
seen['in words'] = [watcher.statusmessage, count(watcher)]
cursor.execute('create temp table late (id int unique deferrable initially deferred)')
cursor.execute('insert into late values (1), (1)')
seen['the commit fails'] = [failed(connection.commit), connection.info.transaction_status]
seen['settings'] = [failed(connection.set_session, readonly=True), connection.rollback(), connection.set_session(readonly=True), failed(cursor.execute, INSERT, (new(), 'no')), connection.rollback(), connection.set_session(readonly=False)]
seen['two phases'] = [connection.tpc_begin('one'), cursor.execute(INSERT, (new(), 'two phases')), connection.tpc_prepare(), count(watcher), connection.tpc_commit(), count(watcher)]
seen['the cursor closes'] = [state(cursor), cursor.close(), state(cursor)['closed'], failed(cursor.fetchone), failed(cursor.execute, 'select 1')]

# ---- What the tool does not watch
with connection.cursor('rows') as named:
    named.execute('select id, name from things order by id')
    seen['named cursor'] = [shown(named.fetchone()), shown(named.fetchmany(2)), named.name, type(named).__name__, len([row for row in named])]
cursor = connection.cursor()
cursor.copy_from(io.StringIO(f'{new()}\tcopied\n'), 'things', columns=('id', 'name'))
out = io.StringIO()
cursor.copy_expert('copy (select id from things order by id limit 2) to stdout', out)
seen['copy'] = [out.getvalue(), state(cursor), failed(cursor.execute, 'copy things to stdout')]
connection.rollback()
large = connection.lobject()
seen['large object'] = [large.write('abc'), large.seek(0), large.read(), large.close()]
connection.rollback()

# ---- Pools
pool = psycopg2.pool.ThreadedConnectionPool(1, 2, url, cursor_factory=psycopg2.extras.RealDictCursor)
borrowed = pool.getconn()
with borrowed, borrowed.cursor() as inside:
    inside.execute(INSERT, (new(), 'pool'))
    seen['pool'] = [shown(inside.fetchone()), type(borrowed).__name__]
pool.putconn(borrowed)
borrowed = pool.getconn()
inside = borrowed.cursor()
inside.execute(INSERT, (new(), 'pool, lost'))
pool.putconn(borrowed)
borrowed = pool.getconn()
inside = borrowed.cursor()
inside.execute(COUNT)
seen['pool, after that'] = [shown(inside.fetchone()), pool.putconn(borrowed), pool.closeall()]


# ---- Without waiting
def wait(one):
    while (answer := one.poll()) != psycopg2.extensions.POLL_OK:
        select.select([one] if answer == psycopg2.extensions.POLL_READ else [], [one] if answer == psycopg2.extensions.POLL_WRITE else [], [], 10)


slow = psycopg2.connect(url, async_=True)
wait(slow)
inside = slow.cursor()
seen['async'] = [slow.async_, inside.execute('select 1 as a'), failed(inside.fetchone)['type'], wait(slow), shown(inside.fetchall()), failed(slow.commit), slow.close()]

# ---- What is left
seen['pickle'] = [failed(pickle.dumps, connection)['type'], failed(copy.copy, cursor)['type']]
seen['attributes'] = [failed(setattr, cursor, 'foo', 1)['type'], failed(setattr, connection, 'foo', 1)['type']]
cursor.execute("select n, 'row ' || n from generate_series(1, 10000) n")
seen['10,000 rows'] = [len(rows := cursor.fetchall()), shown(rows[9_999]), type(rows).__name__]
cursor.execute('select id, name from things order by id')
seen['in the table'] = shown(cursor.fetchall())
encoded = psycopg2.connect(url, client_encoding='latin1')
inside = encoded.cursor()
inside.execute('select %s', ('ü',))
seen['encoding'] = [encoded.encoding, shown(inside.fetchone()), encoded.set_client_encoding('UTF8'), encoded.close()]
connection.close()
seen['after close'] = [connection.closed, failed(connection.cursor), failed(connection.commit), failed(cursor.execute, 'select 1'), failed(cursor.fetchone)]
forgotten = psycopg2.connect(url)
inside = forgotten.cursor()
inside.execute(INSERT, (new(), 'forgotten'))
del forgotten, inside
gc.collect()
seen['the end'] = [count(watcher), outside.close()]
seen['warnings'] = warned
seen['tracing'] = [sys.gettrace(), sys.getprofile()]
json.dump(seen, sys.stdout)
