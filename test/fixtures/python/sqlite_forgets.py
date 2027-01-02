"""Connections that an app forgets, and Python lets go of wherever it is: inside of the locked lines of the tool, or while the app holds a lock of Python."""
import faulthandler
import gc
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import threading
import time

from _but_why import asking

faulthandler.dump_traceback_later(20, exit=True)
folder = tempfile.mkdtemp(prefix='but-why-forgets-')
file = os.path.join(folder, 'a.db')
db = sqlite3.connect(file)
db.execute('create table notes (id integer primary key, name text)')
db.commit()
name, over, out = next(iter(asking._sources)), [], {}
ENDLESS = 'with recursive n(i) as (select 1 union all select i + 1 from n) select count(*) from n'


class Box:
    """Python finds it only by a search, because it points at itself."""

    def __init__(self, db):
        self.me, self.db = self, db


def forget():
    other = sqlite3.connect(file)
    other.execute('select 1')
    Box(other)


def ask(sql='select count(*) from notes'):
    return asking.answer({'id': '1', 'do': 'ask', 'db': name, 'sql': sql, 'params': [], 'keep': 0})


def timed(step):
    began = time.monotonic()
    step()
    return time.monotonic() - began


def until(what):
    while not what():
        time.sleep(0.001)


gc.disable()
# The lock of `threading` is held by who starts a thread. A question starts one too.
def ask_on():
    while not over:
        ask()


askers = [threading.Thread(target=ask_on) for _ in range(2)]
for asker in askers:
    asker.start()
end, slowest = time.monotonic() + 2, 0
while time.monotonic() < end:
    forget()
    with threading._active_limbo_lock:
        slowest = max(slowest, timed(gc.collect))
over.append(True)
for asker in askers:
    asker.join()
out['while a thread starts'] = slowest
held, free = threading.Event(), threading.Event()


def hold():
    with asking._room:
        held.set()
        free.wait(1)


forget()
holder = threading.Thread(target=hold)
holder.start()
held.wait()
out['while another thread holds our lock'] = timed(gc.collect)
free.set()
holder.join()
# A question runs, and its thread needs the lock that this one holds to come to its end.
for how, step in {'forgotten': lambda other: None, 'closed': lambda other: other.close()}.items():
    db.close()
    db = sqlite3.connect(file)
    db.execute('pragma journal_mode = wal').fetchall()
    asker = threading.Thread(target=ask, args=(ENDLESS,))
    asker.start()
    until(lambda: any(line.running for line in list(asking._lines)))
    box = Box(db)
    del db
    with asking._room:
        def let_go():
            global box
            step(box.db)
            del box
            gc.collect()
        out[f'{how} in our own locked lines'] = timed(let_go)
    db = sqlite3.connect(file)
    asker.join()
    out[f'the users after {how}'] = [len(asking._users[name]), ask()]
db.close()
gc.collect()
shutil.rmtree(folder, ignore_errors=True)
json.dump(out, sys.stdout)
sys.stdout.flush()
faulthandler.cancel_dump_traceback_later()
os._exit(0)
