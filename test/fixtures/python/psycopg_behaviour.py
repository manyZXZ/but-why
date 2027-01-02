"""Uses psycopg 3 in every way apps do and prints all they can see of it. The test compares a run with the tool to one without.
It needs an empty table: things (id int primary key, name text, more jsonb)."""
import asyncio
import gc
import inspect
import io
import json
import os
import pickle
import sys
import traceback
import warnings
from dataclasses import dataclass
from ipaddress import ip_address

import psycopg
from psycopg import sql
from psycopg.rows import args_row, class_row, dict_row, kwargs_row, namedtuple_row, scalar_row, tuple_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool, ConnectionPool

url = os.environ['DATABASE_URL']
seen = {}
warnings.simplefilter('always')
warned = []
warnings.showwarning = lambda message, category, *_: warned.append([category.__name__, str(message).split(' at 0x')[0]])


def shown(value):
    """Nothing in here differs from one run to the next."""
    if isinstance(value, dict):
        return {'type': type(value).__name__, 'items': [[str(key), shown(one)] for key, one in value.items()]}
    if isinstance(value, (list, tuple)):
        return [type(value).__name__, *map(shown, value)]
    if value is None or isinstance(value, (bool, int, str)):
        return value
    return f'{type(value).__name__} {value}'


def places(error):
    """The app's own lines in the traceback."""
    return [line.lineno for line in traceback.extract_tb(error.__traceback__) if line.filename == __file__]


def shown_error(error):
    return {'type': f'{type(error).__module__}.{type(error).__qualname__}', 'text': str(error), 'args': shown(error.args), 'sqlstate': getattr(error, 'sqlstate', None),
            'places': places(error), 'cause': error.__cause__ and shown_error(error.__cause__), 'context': error.__context__ and shown_error(error.__context__)}


def failed(run, *args, **kwargs):
    try:
        return ['no error', shown(run(*args, **kwargs))]
    except BaseException as error:
        return shown_error(error)


def state(cursor):
    return {'type': f'{type(cursor).__module__}.{type(cursor).__qualname__}', 'rowcount': cursor.rowcount, 'rownumber': cursor.rownumber, 'status': cursor.statusmessage, 'closed': cursor.closed,
            'columns': cursor.description and [[column.name, column.type_code, column.internal_size] for column in cursor.description], 'text': repr(cursor).split(' at 0x')[0].split('] ')[0]}


number = 0


def new():
    global number
    number += 1
    return number


INSERT = 'insert into things values (%s, %s) returning *'
connection = psycopg.connect(url)
seen['connection'] = [type(connection).__name__, isinstance(connection, psycopg.Connection), type(connection) is psycopg.Connection, sorted(vars(connection))]
seen['signatures'] = {name: str(inspect.signature(getattr(kind, name))) for kind in (psycopg.Cursor, psycopg.AsyncCursor, psycopg.Connection, psycopg.AsyncConnection)
                      for name in dir(kind) if name[0] != '_' and inspect.isfunction(getattr(kind, name))}
seen['names'] = {name: [getattr(kind, name).__qualname__, getattr(kind, name).__module__, getattr(kind, name).__doc__, inspect.iscoroutinefunction(getattr(kind, name))]
                 for kind in (psycopg.Cursor, psycopg.AsyncCursor) for name in ('execute', 'executemany', 'fetchone', 'fetchmany', 'fetchall', 'stream', 'copy', 'close')}
seen['classes'] = [kind.__name__ for kind in psycopg.ClientCursor.__mro__]
seen['row_factory'] = [type(vars(psycopg.Cursor)['row_factory']).__name__, psycopg.Cursor.row_factory.__doc__]

# ---- One query
cursor = connection.cursor()
seen['execute gives the cursor'] = cursor.execute(INSERT, (new(), 'one')) is cursor
seen['after execute'] = state(cursor)
seen['fetchone'] = [shown(cursor.fetchone()), shown(cursor.fetchone()), state(cursor)]
seen['select'] = [shown(cursor.execute('select n, n * 2 as n from generate_series(1, 5) n').fetchmany(2)), state(cursor), shown(cursor.fetchmany()), shown(cursor.fetchall()), shown(cursor.fetchall())]
seen['iteration'] = [shown(row) for row in cursor.execute('select * from generate_series(1, 3)')]
cursor.execute('select * from generate_series(1, 5)')
cursor.scroll(3)
seen['scroll'] = [shown(cursor.fetchone()), cursor.scroll(0, 'absolute'), shown(cursor.fetchall()), failed(cursor.scroll, 9)]
seen['nobody fetches'] = state(connection.execute('select 1'))
seen['named'] = shown(connection.execute('select %(a)s::int, %(b)s, %(a)s::int', {'a': 1, 'b': 'x', 'c': 'not used'}).fetchall())
seen['percent'] = [shown(connection.execute("select '100%%'").fetchone()), shown(connection.execute("select '100%%', %s", ('5%',)).fetchone())]
seen['composed'] = shown(connection.execute(sql.SQL('select {} from {} where id = {}').format(sql.Identifier('name'), sql.Identifier('things'), sql.Placeholder()), (1,)).fetchall())
seen['literal'] = shown(connection.execute(sql.SQL('select {}, {}').format(sql.Literal("it's"), 5)).fetchall())
seen['bytes'] = shown(connection.execute(b'select 7').fetchall())
seen['binary'] = [shown(connection.execute('select 7, name from things', binary=True).fetchall()), shown(connection.cursor(binary=True).execute('select now() > now()').fetchall())]
seen['prepared'] = [shown(connection.execute('select %s::int + 1', (one,), prepare=True).fetchone()) for one in range(3)]
seen['several statements'] = [shown([shown(result.fetchall()) for result in connection.execute('select 1 as a; select 2 as b; select 3 as c').results()]), connection.execute('select 1; select 2').nextset()]
seen['set_result'] = shown(connection.execute('select 1; select 2').set_result(-1).fetchall())
seen['no rows'] = [state(connection.execute('set local work_mem to 1000')), failed(connection.execute('set local work_mem to 1000').fetchall)]
seen['no columns'] = [state(connection.execute('select')), shown(connection.execute('select').fetchall())]
seen['values'] = shown(connection.execute("select 1.50::numeric, 'a'::bytea, now() is null, array[1, null], '{\"a\": [1]}'::jsonb, '10.0.0.1'::inet, 'NaN'::float8, interval '1 day', '2026-01-01'::date, null").fetchone())
seen['parameters'] = shown(connection.execute('select %s, %s::jsonb, %s::int[], %s, %s', (ip_address('10.0.0.1'), Jsonb({'a': 1}), [1, 2], 'x' * 10, None)).fetchone())

# ---- Rows as the app wants them


@dataclass
class Thing:
    id: int
    name: str


def loud(cursor):
    """A row factory of the app's own, which sees the cursor."""
    names = [column.name for column in cursor.description or ()]
    return lambda values: [type(values).__name__, names, list(values)]


with connection.cursor() as inside:
    for factory in (tuple_row, dict_row, namedtuple_row, class_row(Thing), kwargs_row(dict), args_row(lambda *values: len(values)), scalar_row, loud):
        inside.row_factory = factory
        seen[f'rows, {factory.__qualname__}'] = [shown(inside.execute('select id, name from things').fetchall()), shown(inside.execute('select id, name from things').fetchone()), inside.row_factory is factory]
inside = connection.cursor(row_factory=dict_row).execute('select 1 as a, 2 as a, 3 as b')
inside.row_factory = tuple_row                               # the result is there already
seen['another factory after the query'] = shown(inside.fetchall())
seen['a row that does not fit'] = failed(connection.cursor(row_factory=class_row(Thing)).execute('select 1 as nope').fetchone)
seen['closed'] = [state(cursor), cursor.close(), state(cursor), failed(cursor.fetchone), failed(cursor.execute, 'select 1')]
connection.commit()


class Own(psycopg.Cursor):
    """A cursor class of the app's own, as ORMs have one."""
    def execute(self, query, params=None, **how):
        seen.setdefault('own class', []).append(str(query))
        return super().execute(query + ' -- own', params, **how)

    def fetchone(self):
        return ['own', super().fetchone()]


seen['own cursor'] = [shown(psycopg.connect(url, cursor_factory=Own, autocommit=True).execute('select %s::int', (4,)).fetchone())]
seen['client cursor'] = shown(psycopg.ClientCursor(connection).execute('select %s, %s', (1, "it's")).fetchall())
seen['raw cursor'] = shown(psycopg.RawCursor(connection).execute('select $1::int, 5 % 3', (1,)).fetchall())
connection.rollback()

# ---- Errors
seen['the same key again'] = [failed(connection.execute, INSERT, (1, 'again')), failed(connection.execute, 'select 1'), connection.info.transaction_status.name, connection.rollback()]
seen['bad calls'] = [failed(connection.execute, 'select %s', (1, 2)), failed(connection.execute, 'select %s', 5), failed(connection.execute, None), failed(connection.execute, 'select %x', (1,)),
                     failed(connection.execute, 'select %(a)s', {}), failed(connection.cursor().execute), failed(connection.cursor().executemany, INSERT, 5), failed(connection.cursor().fetchone)]
connection.rollback()
seen['no such database'] = failed(psycopg.connect, url.rsplit('/', 1)[0] + '/nowhere')['type']
seen['a wrong password'] = failed(psycopg.connect, url, password='wrong')['type']

# ---- Many
many = connection.cursor()
seen['executemany'] = [many.executemany('insert into things values (%s, %s)', ((new(), f'many {one}') for one in range(3))), state(many)]
many.executemany(INSERT, [(new(), 'r1'), (new(), 'r2')], returning=True)
seen['executemany, returning'] = [shown(many.fetchall()), many.nextset(), shown(many.fetchall()), many.nextset(), state(many)]
seen['executemany, nothing'] = [many.executemany('insert into things values (%s, %s)', []), state(many)]
seen['executemany, fails'] = [failed(many.executemany, 'insert into things values (%s, %s)', [(new(), 'f1'), (1, 'f2'), (new(), 'f3')]), connection.rollback()]


def broken():
    yield new(), 'b1'
    raise KeyError('of the app')


seen['executemany, the app fails'] = [failed(many.executemany, 'insert into things values (%s, %s)', broken()), connection.rollback()]

# ---- Transactions
count = 'select count(*)::int from things'
with psycopg.connect(url, autocommit=True) as outside:
    with connection.transaction() as outer:
        connection.execute(INSERT, (new(), 'outer'))
        try:
            with connection.transaction() as inner:
                connection.execute(INSERT, (new(), 'inner'))
                raise ValueError('of the app')
        except ValueError as error:
            seen['nested'] = [shown_error(error), str(inner.status), inner.savepoint_name, outside.execute(count).fetchone()[0], connection.execute(count).fetchone()[0], failed(connection.commit)]
        with connection.transaction():
            raise psycopg.Rollback()
    seen['after the block'] = [str(outer.status), outside.execute(count).fetchone()[0], connection.info.transaction_status.name]
    with connection.transaction(force_rollback=True):
        connection.execute(INSERT, (new(), 'forced'))
    connection.execute(INSERT, (new(), 'by itself'))
    seen['before the commit'] = [outside.execute(count).fetchone()[0], connection.commit(), outside.execute(count).fetchone()[0], connection.commit(), connection.rollback()]
    outside.execute('begin')
    outside.execute(INSERT, (new(), 'in words'))
    outside.execute('savepoint a')
    seen['in words'] = [failed(outside.execute, INSERT, (1, 'again')), outside.execute('rollback to a').statusmessage, outside.execute('commit').statusmessage]
seen['after with'] = [outside.closed, outside.broken, failed(outside.execute, 'select 1')]
seen['with, and the app fails'] = []
try:
    with psycopg.connect(url) as last:
        last.execute(INSERT, (new(), 'lost'))
        raise ValueError('of the app')
except ValueError as error:
    seen['with, and the app fails'] = [shown_error(error), last.closed]
connection.execute('create temp table late (id int unique deferrable initially deferred)')
connection.execute('insert into late values (1), (1)')
seen['the commit fails'] = [failed(connection.commit), connection.info.transaction_status.name]
connection.autocommit = True
seen['autocommit'] = [state(connection.execute(INSERT, (new(), 'at once'))), connection.info.transaction_status.name, connection.autocommit]
connection.autocommit = False

# ---- What the tool does not watch
with connection.transaction(), connection.cursor('rows') as named:
    named.execute('select id, name from things order by id')
    seen['named cursor'] = [shown(named.fetchone()), shown(named.fetchmany(2)), named.name, type(named).__name__, len(named.fetchall())]
with connection.cursor() as copier:
    with copier.copy('copy things (id, name) from stdin') as copy:
        copy.write_row((new(), 'copied'))
        copy.write_row((new(), 'copied'))
    seen['copy'] = [state(copier)]
    with copier.copy('copy (select id from things order by id limit 2) to stdout') as copy:
        seen['copy'] += [b''.join(bytes(part) for part in copy).decode(), state(copier)]
connection.rollback()
stuck = psycopg.connect(url)                                 # it is of no use after this
seen['copy'].append(failed(stuck.execute, 'copy things to stdout'))
stuck.close()
with psycopg.connect(url) as streaming:                      # a pipeline on the same connection would fail after this, in psycopg itself
    seen['stream'] = [shown(row) for row in streaming.cursor().stream('select * from generate_series(1, %s)', (3,))]
with connection.pipeline() as pipeline:
    first, second = connection.execute(INSERT, (new(), 'p1')), connection.execute('select count(*)::int from things')
    seen['pipeline'] = [shown(second.fetchone()), shown(first.fetchone())]
    connection.execute('select 1 / 0')
    seen['pipeline, an error'] = failed(pipeline.sync)
    connection.rollback()
with connection.pipeline(), connection.transaction():
    connection.cursor().executemany('insert into things values (%s, %s)', [(new(), 'p2'), (new(), 'p3')])
seen['after the pipeline'] = [shown(connection.execute(count).fetchone()), connection.commit()]

# ---- Pools
with ConnectionPool(url, min_size=1, max_size=2, open=True) as pool:
    with pool.connection() as borrowed:
        seen['pool'] = [shown(borrowed.execute(INSERT, (new(), 'pool')).fetchone()), type(borrowed).__name__]
    try:
        with pool.connection() as borrowed:
            borrowed.execute(INSERT, (new(), 'pool, lost'))
            raise ValueError('of the app')
    except ValueError as error:
        seen['pool, and the app fails'] = shown_error(error)
    with pool.connection() as borrowed:
        seen['pool, after that'] = [shown(borrowed.execute(count).fetchone()), borrowed.info.transaction_status.name]


async def asynchronous():
    async with await psycopg.AsyncConnection.connect(url) as one:
        cursor = one.cursor(row_factory=dict_row)
        seen['async'] = [await cursor.execute(INSERT, (new(), 'async')) is cursor, shown(await cursor.fetchone()), state(cursor)]
        await one.execute('select * from generate_series(1, 4)')
        seen['async, iteration'] = [shown(row) async for row in await one.execute('select * from generate_series(1, 3)')]
        try:
            async with one.transaction():
                await one.execute(INSERT, (1, 'again'))
        except psycopg.Error as error:
            seen['async, an error'] = shown_error(error)
        await cursor.executemany('insert into things values (%s, %s)', [(new(), 'a1'), (new(), 'a2')])
        seen['async, many'] = state(cursor)
        async with one.pipeline():
            seen['async, pipeline'] = shown(await (await one.execute('select 5')).fetchone())
        task = asyncio.ensure_future(one.execute('select pg_sleep(20)'))
        await asyncio.sleep(0.3)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError as error:
            seen['async, cancelled'] = [type(error).__name__, one.info.transaction_status.name]
        await one.rollback()
        results = await asyncio.gather(*(one.execute('select %s::int', (each,)) for each in range(5)))
        seen['async, at once'] = [shown(await result.fetchone()) for result in results]
    async with await psycopg.AsyncConnection.connect(url) as streaming:
        seen['async, stream'] = [shown(row) async for row in streaming.cursor().stream('select 1')]
    async with AsyncConnectionPool(url, min_size=1, max_size=2, open=False) as pool:
        async with pool.connection() as borrowed:
            seen['async pool'] = shown(await (await borrowed.execute(INSERT, (new(), 'async pool'))).fetchone())


with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
    runner.run(asynchronous())

# ---- What is left
seen['pickle'] = [failed(pickle.dumps, connection)['type'], failed(pickle.dumps, connection.cursor())['type']]
seen['attributes'] = failed(setattr, connection.cursor(), 'foo', 1)
text = io.StringIO()
traceback.print_exception(ValueError('nothing of the tool'), file=text)
seen['10,000 rows'] = [len(rows := connection.execute("select n, 'row ' || n from generate_series(1, 10000) n").fetchall()), shown(rows[9_999]), type(rows).__name__]
seen['in the table'] = shown(connection.execute('select id, name from things order by id').fetchall())
connection.close()
seen['after close'] = [connection.closed, failed(connection.cursor), failed(connection.commit)]
forgotten = psycopg.connect(url)
forgotten.execute(INSERT, (new(), 'forgotten'))
del forgotten
gc.collect()
seen['warnings'] = warned
seen['tracing'] = [sys.gettrace(), sys.getprofile()]
json.dump(seen, sys.stdout)
