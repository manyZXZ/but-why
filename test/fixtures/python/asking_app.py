"""Runs the code in its first argument with asking.py and, in the place of the link, a list of what it was given."""
import json
import os
import sqlite3
import sys
import threading
import time
import types

import _but_why

sent, listening = [], []
link = types.ModuleType('_but_why.link')
link.send = lambda event, lasting=None: sent.append([event, lasting])
link.listen = listening.append
link.join_answers = lambda limit: None
sys.modules['_but_why.link'] = _but_why.link = link

import asking_sqlite
from _but_why import asking

file = sys.argv[2]


class Conn:
    """A connection that only notes that it was closed."""

    def __init__(self, log=None):
        self.log = log

    def close(self):
        if self.log is not None:
            self.log.append('close')


def shop(db='shop', connect=None, run=None, stop=None):
    asking.offer(db, {'dialect': 'sqlite', 'file': file}, connect or (lambda: asking_sqlite.connect(file)), run or asking_sqlite.run, *([stop] if stop else []))


def until(what, limit=20):
    end = time.monotonic() + limit
    while not what() and time.monotonic() < end:
        time.sleep(0.01)


def ask(sql, params=(), db='shop', keep=0):
    return asking.answer({'id': '1', 'do': 'ask', 'db': db, 'sql': sql, 'params': list(params), 'keep': keep})


def threads():
    """The tool's own."""
    return len([thread for thread in threading.enumerate() if thread.name == 'but-why ask'])


def say(value):
    sys.stdout.write(json.dumps(value, allow_nan=False) + '\n')
    sys.stdout.flush()


exec(compile(sys.argv[1], '<app>', 'exec'))
