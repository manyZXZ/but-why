"""Errors on their way from the library, or from a part of the app that it calls, to the app. Prints for each the frames that the error page of Django shows, and all
that Python knows. Werkzeug leaves out the same frames."""
import json
import os
import traceback
from importlib import import_module

from django.conf import settings
from django.views.debug import ExceptionReporter

settings.configure(DEBUG=True)
driver = import_module(os.environ['DRIVER'])
SEVERAL = {'client_flag': import_module(f'{driver.__name__}.constants.CLIENT').MULTI_STATEMENTS} if driver.__name__ == 'pymysql' else {}
raised, seen = [], {}


def connect(**more):
    return driver.connect(**{'host': '127.0.0.1', 'port': int(os.environ['PORT']), 'user': 'anna', 'password': os.environ['PASSWORD'], **SEVERAL, **more})


def fails(*_):
    raised.append(LookupError('no such shop'))
    raise raised[-1]


def sets():
    yield 1,
    fails()


class Sets(list):
    def __bool__(self):
        fails()


def tried(name, run, *args):
    raised.clear()
    try:
        run(*args)
    except Exception as error:
        seen[name] = {
            'page': [[frame['filename'], frame['function']] for frame in ExceptionReporter(None, type(error), error, error.__traceback__).get_traceback_frames()],
            'python': [[frame.f_code.co_filename, frame.f_code.co_name] for frame, _ in traceback.walk_tb(error.__traceback__)],
            'error': error is raised[0] if raised else type(error).__name__}


con = connect(autocommit=True)
cur = con.cursor()
tried('connection', lambda: connect(password='wrong'))
tried('query', cur.execute, 'selec')
tried('query without a cursor', con.query, 'selec' if driver.__name__ == 'pymysql' else b'selec')
tried('sets', cur.executemany, 'insert into nowhere.nothing values (%s)', [(1,), (2,)])
tried('sets of the app', lambda: cur.executemany('do %s', sets()))
tried('whether there are sets', lambda: cur.executemany('do %s', Sets()))
tried('converter of the app', connect(conv={**import_module(f'{driver.__name__}.converters').conversions, 8: fails}).cursor().execute, 'select 1')
tried('database', con.select_db, 'nowhere')
cur.execute('do 1; selec')
tried('next result', cur.nextset)
print(json.dumps(seen))
