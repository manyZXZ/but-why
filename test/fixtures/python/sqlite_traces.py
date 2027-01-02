"""Errors of `sqlite3`, or of a part of the app that it calls, on their way to the app. Prints for each the steps that the error page of Django shows, and all that
Python knows. Werkzeug leaves out the same ones."""
import gc
import json
import os
import sqlite3
import sys
import tempfile
import traceback

from django.conf import settings
from django.views.debug import ExceptionReporter

settings.configure(DEBUG=True)
raised, seen = [], {}


def note(name, error):
    seen[name] = {
        'page': [[one['filename'], one['function']] for one in ExceptionReporter(None, type(error), error, error.__traceback__).get_traceback_frames()],
        'python': [[one.filename, one.name] for one in traceback.extract_tb(error.__traceback__)],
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


def late():
    """A connection whose `commit` fails."""
    con = sqlite3.connect(':memory:', detect_types=sqlite3.PARSE_DECLTYPES)
    con.executescript('pragma foreign_keys = on; create table late (id integer primary key, at int references late deferrable initially deferred)')
    con.execute('insert into late values (1, 2)')
    return con


def with_it(con):
    with con:
        pass


def rows(factory=fails):
    cur = con.cursor()
    cur.row_factory = factory
    return cur.execute('select id from notes')


class Thing:
    pass


def shop():
    class Shop(sqlite3.Connection):
        def __init__(self, *args, **more):
            fails()
    return Shop


def dated(base):
    class Dated(base, day=1):
        pass


with tempfile.TemporaryDirectory(prefix='but-why-traces-') as folder:
    con = sqlite3.connect(os.path.join(folder, 'a.db'), detect_types=sqlite3.PARSE_DECLTYPES)
    con.execute('create table notes (id integer primary key, thing thing)')
    con.execute("insert into notes values (1, 'a')")
    con.commit()
    cur = con.cursor()
    tried('connect', sqlite3.connect, os.path.join(folder, 'no', 'a.db'))
    for name, one in (('a connection', con), ('a cursor', cur)):
        for step, *more in ((getattr,), (setattr, 5), (delattr,)):
            tried(f'{step.__name__} of {name}', step, one, 'nothing', *more)
    tried('connection of the app', sqlite3.connect, ':memory:', factory=shop())
    tried('class of the app', dated, sqlite3.Connection)
    tried('class of the app, a cursor', dated, sqlite3.Cursor)
    tried('cursor of the app', con.cursor, fails)
    tried('query', cur.execute, 'selec')
    tried('query of a connection', con.execute, 'selec')
    tried('sets', cur.executemany, 'insert into notes (id) values (?)', [(1,)])
    tried('sets of a connection', con.executemany, 'insert into notes (id) values (?)', [(1,)])
    tried('sets of the app', lambda: cur.executemany('insert into notes (id) values (? + 5)', sets()))
    tried('no sets at all', lambda: cur.executemany('insert into notes (id) values (?)', 5))
    tried('script', cur.executescript, 'selec')
    tried('script of a connection', con.executescript, 'selec')
    for name in ('fetchone', 'fetchmany', 'fetchall', '__next__'):
        tried(f'row of the app, {name}', getattr(rows(), name))
    tried('size', rows(None).fetchmany, 'many')
    sqlite3.register_adapter(Thing, fails)
    sqlite3.register_converter('thing', fails)
    tried('adapter of the app', con.execute, 'select ?', (Thing(),))
    tried('converter of the app', lambda: con.execute('select thing from notes').fetchall())
    tried('no converter', sqlite3.register_converter, 1, str)
    tried('commit', late().commit)
    tried('with', with_it, late())
    tried('level', setattr, con, 'isolation_level', 'NONE')
    if sys.version_info >= (3, 12):
        tried('autocommit', setattr, con, 'autocommit', 5)
    tried('other content', con.deserialize, 5)
    tried('close of a cursor', cur.close, 1)
    unread = con.execute('select id from notes')
    tried('close of a cursor that is not read', unread.close, 1)
    tried('close', con.close, 1)
    con.close()
    del cur, unread, one
    gc.collect()                                             # the file is open until the last query is gone
    tried('rollback', con.rollback)
    tried('query after the end', con.execute, 'select 1')

print(json.dumps(seen))
