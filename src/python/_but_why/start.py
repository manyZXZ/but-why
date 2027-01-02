"""What the tool does when a Python process of the app starts. It runs while this module is loaded, so once in a process."""
import sys
from importlib import import_module

from .guard import load, quietly, turn_off
from .hooks import when_loaded

# The parts of the tool: the module, the step in it that begins its work, and the library of the app that it waits for. Then the step
# gets the module of that library. No library: it begins at once. No step: the module is only loaded.
PARTS: list[tuple[str, str | None, str | None]] = [
    ('link', None, None),                                    # first, so that it can tell of a failure in the others, and says its last word after them
    ('site', None, None),                                    # a file that was saved before it is loaded counts as the one that runs
    ('asking', None, None),                                  # before the link starts: Python runs the steps before a fork in reverse order, and the link has to stop first
    ('link', 'start', None),
    ('frameworks', 'flask', 'flask'),
    ('frameworks', 'debugger', 'werkzeug.debug'),
    ('frameworks', 'proxy', 'werkzeug.middleware.proxy_fix'),
    ('logs', 'uvicorn', 'uvicorn.server'),
    ('logs', 'handler', 'werkzeug.serving'),
    ('logs', 'handler', 'django.core.servers.basehttp'),
    ('asgi', 'starlette', 'starlette.applications'),
    ('asgi', 'fastapi', 'fastapi.applications'),
    ('asgi', 'uvicorn', 'uvicorn.middleware.proxy_headers'),
    ('asgi', 'uvicorn_server', 'uvicorn.server'),
    ('django_', 'settings', 'django.conf'),
    ('django_', 'wsgi', 'django.core.handlers.wsgi'),
    ('django_', 'asgi', 'django.core.handlers.asgi'),
    ('django_', 'threads', 'asgiref.sync'),
    ('sqlite', 'watch', 'sqlite3'),
    ('psycopg3', 'watch', 'psycopg'),
    ('psycopg3', 'watch_psycopg2', 'psycopg2'),
    ('mysql', 'watch', 'pymysql.connections'),
    ('mysql', 'load', 'MySQLdb'),
    ('mysql', 'watch', 'MySQLdb.connections'),
]


def _begin(part: str, step: str | None, *library) -> None:
    name = f'{__package__}.{part}'
    file = name not in sys.modules and load(part, name)
    if file:
        turn_off(f'file {file}')                             # the command has a text for it
    elif step:
        getattr(import_module(name), step)(*library)         # another thread may still be loading it: this waits


for _part, _step, _library in PARTS:
    if _library is None:
        quietly(_begin, _part, _step)
    else:
        when_loaded(_library, lambda module, part=_part, step=_step: _begin(part, step, module))
