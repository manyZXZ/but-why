"""An app that opens its file for each request and closes it again, as in the tutorial of Flask, and an app that writes without a pause. Our questions come meanwhile."""
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import threading
import time

from _but_why import asking

folder = tempfile.mkdtemp(prefix='but-why-requests-')
VALUE, LONG = 'select n from notes where id = 7', 'select count(*) from notes a, notes b where a.id <= 48 and b.id <= 20000'      # the second takes about 20 ms
out = {}


def asked(file, sql, times):
    """How often there was no answer, and the longest time until there was one."""
    db, failed, longest = next(one for one in asking._sources if f':{os.path.basename(file)}:' in one), [], 0
    for _ in range(times):
        began = time.monotonic()
        answer = asking.answer({'id': '1', 'do': 'ask', 'db': db, 'sql': sql, 'params': [], 'keep': 0})
        longest = max(longest, time.monotonic() - began)
        if 'rows' not in answer:
            failed.append(answer['error'])
        time.sleep(0.01)
    return failed, longest


def app(name, mode, step, times=(20, 8), **how):
    file, over, errors, slowest = os.path.join(folder, f'{name}.db'), [], [], [0]
    db = sqlite3.connect(file)
    db.execute(f'pragma journal_mode = {mode}').fetchall()
    db.execute('create table notes (id integer primary key, n integer)')
    db.executemany('insert into notes values (?, ?)', [(n, n) for n in range(1, 20_001)])
    db.commit()
    db.close()

    def serve():
        kept = sqlite3.connect(file, **how)
        kept.execute(VALUE).fetchall()
        if 'timeout' not in how:
            kept.close()
        while not over:
            began = time.monotonic()
            try:
                step(file, kept)
            except sqlite3.Error as error:
                errors.append(str(error))
            slowest[0] = max(slowest[0], time.monotonic() - began)
        kept.close()
    server = threading.Thread(target=serve)
    server.start()
    time.sleep(0.05)
    out[name] = {'value': asked(file, VALUE, times[0]), 'long': asked(file, LONG, times[1])}
    over.append(True)
    server.join()
    out[name].update(errors=errors, slowest=slowest[0])


def reads(file, _):
    db = sqlite3.connect(file)
    db.execute(VALUE).fetchall()
    db.close()
    time.sleep(0.02)


def writes(file, _):
    db = sqlite3.connect(file)
    with db:
        db.execute('update notes set n = n + 1 where id = 9')
    db.close()
    time.sleep(0.02)


app('reads', 'delete', reads)
app('writes', 'delete', writes)
app('reads, with a log', 'wal', reads)
app('writes, with a log', 'wal', writes)
app('without a pause', 'delete', lambda _, db: db.execute('update notes set n = n + 1 where id = 9'), timeout=0, isolation_level=None, check_same_thread=False)
shutil.rmtree(folder, ignore_errors=True)
json.dump(out, sys.stdout)
sys.stdout.flush()
sys.stdin.read()
