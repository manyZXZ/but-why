"""
Errors of the library DRIVER, or of a part of the app that it calls, on their way to the app. Prints for each the steps that the error page of Django shows, and all
that Python knows. Werkzeug leaves out the same ones. Where there is no Django, its rule counts.
"""
import asyncio
import json
import os
import traceback

driver = __import__(os.environ['DRIVER'])
url, is_three = os.environ['DATABASE_URL'], driver.__name__ == 'psycopg'
raised, seen = [], {}
LATE = 'create temporary table late (id int unique deferrable initially deferred); insert into late values (1), (1)'

try:
    from django.conf import settings
    from django.views.debug import ExceptionReporter
    settings.configure(DEBUG=True)
except ImportError:
    ExceptionReporter = None


def steps_on_page(error):
    if ExceptionReporter:
        return [[one['filename'], one['function']] for one in ExceptionReporter(None, type(error), error, error.__traceback__).get_traceback_frames()]
    return [[frame.f_code.co_filename, frame.f_code.co_name] for frame, _ in traceback.walk_tb(error.__traceback__) if not frame.f_locals.get('__traceback_hide__')]


def note(name, error):
    seen[name] = {'page': steps_on_page(error), 'python': [[one.filename, one.name] for one in traceback.extract_tb(error.__traceback__)],
                  'error': error is raised[0] if raised else f'{type(error).__name__}: {error}'}
    raised.clear()


def tried(name, step, *args, **more):
    try:
        step(*args, **more)
    except Exception as error:
        note(name, error)


def fails(*_, **__):
    raised.append(LookupError('no such shop'))
    raise raised[-1]


def sets():
    yield 1,
    fails()


def connect(**more):
    con = driver.connect(url, **more)
    return con, con.cursor()


def broken():
    """A connection whose `commit` fails."""
    con, cur = connect()
    cur.execute(LATE)
    return con


def on_both():
    con, cur = connect()
    con.autocommit = True
    tried('sets', cur.executemany, 'insert into nowhere values (%s)', [(1,), (2,)])
    tried('sets of the app', lambda: cur.executemany('select %s', sets()))
    tried('no sets at all', lambda: cur.executemany('select %s', 5))
    tried('commit', broken().commit)


def on_psycopg():
    from psycopg_pool import ConnectionPool, AsyncConnectionPool

    def late(cursor):
        return fails if cursor.description else tuple

    def early(cursor):
        return fails() if cursor.description else tuple

    con, cur = connect(autocommit=True)
    tried('row of the app', con.cursor(row_factory=late).execute('select 1').fetchone)
    tried('rows of the app', con.cursor(row_factory=early).execute, 'select 1')
    cur.execute('select 1')
    tried('other rows of the app', setattr, cur, 'row_factory', early)
    tried('scroll', cur.scroll, 5)
    with con.pipeline():
        tried('rows of the app in a pipeline', con.cursor(row_factory=early).execute('select 1').fetchone)

    class Pool(ConnectionPool):
        putconn = fails

    with Pool(url, min_size=1, open=True, close_returns=True) as pool:
        tried('pool of the app', pool.getconn().close)

    async def later():
        class AsyncPool(AsyncConnectionPool):
            async def putconn(self, conn):
                fails()
        con = await driver.AsyncConnection.connect(url, autocommit=True)
        try:
            await con.cursor().executemany('insert into nowhere values (%s)', [(1,)])
        except Exception as error:
            note('sets, asynchronous', error)
        await con.close()
        async with AsyncPool(url, min_size=1, close_returns=True, open=False) as pool:
            con = await pool.getconn()
            try:
                await con.close()
            except Exception as error:
                note('pool of the app, asynchronous', error)
    with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
        runner.run(later())


def on_psycopg2():
    from psycopg2.extensions import connection, cursor

    class Connection(connection):
        def __init__(self, *args, **more):
            fails()

    class Cursor(cursor):
        def __init__(self, *args, **more):
            fails()

    con, cur = connect()
    tried('query', cur.execute, 'selec')
    con.rollback()
    tried('connection', driver.connect, url, connection_factory=Connection)
    tried('cursor', con.cursor, cursor_factory=Cursor)
    tried('no such attribute', getattr, con, 'nothing')
    tried('no such attribute of a cursor', setattr, cur, 'nothing', 1)
    tried('no such attribute to delete', delattr, cur, 'nothing')
    tried('procedure', cur.callproc, 'nowhere')
    con.rollback()
    for name in ('fetchone', 'fetchmany', 'fetchall', '__next__'):
        tried(name, getattr(cur, name))
    tried('close of a cursor', cur.close, 1)
    tried('isolation', con.set_isolation_level, 99)
    tried('close', con.close, 1)
    con.close()
    tried('rollback', con.rollback)
    tried('reset', con.reset)


on_both()
on_psycopg() if is_three else on_psycopg2()
print(json.dumps(seen))
