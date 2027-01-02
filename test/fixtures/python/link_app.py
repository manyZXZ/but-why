"""Runs the code in its first argument as an app in which the tool has been started. `word()` waits for a line from the test."""
import os
import sys
import threading
import time

from _but_why import context, guard, link


def word():
    return sys.stdin.readline().strip()


def say(text):
    sys.stdout.write(f'{text}\n')
    sys.stdout.flush()


def event(n):
    return {'t': 'text', 'n': n}


def shop(db, name=None):
    link.send({'t': 'database', 'db': db, 'name': name or db}, f'database {db}')


def read(n, rows=200, request=None):
    """A read of 200 rows, 14 KB."""
    return {'t': 'sql', 'requestId': request, 'text': 'select * from items', 'n': n, 'truncated': False, 'error': None,
            'rows': [[i, f'title of item {i}', 'an author', 12.5, '2026-12-27T09:30:00.000+03:00'] for i in range(rows)]}


def insert(n=None, request=None):
    return {'t': 'sql', 'requestId': request, 'text': 'insert into items default values', 'n': n, 'rows': [], 'truncated': False, 'error': None}


def wait_for(what, limit=20):
    end = time.monotonic() + limit
    while not what():
        if time.monotonic() > end:
            raise TimeoutError('it did not happen')
        time.sleep(0.01)


def threads():
    """The tool's own."""
    return [thread for thread in threading.enumerate() if thread.name == 'but-why']


link.start()
exec(compile(sys.argv[1], '<app>', 'exec'))
