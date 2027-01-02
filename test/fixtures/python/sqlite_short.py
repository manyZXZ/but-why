"""An app whose SQLite waits for nobody, and one that changes the kind of its journal. The collector wants to know the tables after each change of them."""
import json
import os
import sqlite3
import sys
import time

asked, errors = [], {}
sys.addaudithook(lambda event, args: event == 'sqlite3.connect' and 'mode=ro' in str(args[0]) and asked.append(1))


def rounds(name, *steps, before='delete', later=(), **how):
    errors[name] = []
    for n in range(20):
        db = sqlite3.connect(os.path.join(os.environ['FOLDER'], f'{name} {n}.db'), isolation_level=None, **how)
        db.execute(f'pragma journal_mode = {before}').fetchall()
        for step in later:
            db.execute(step)
        time.sleep(n % 5 * 0.003)
        for step in [f'create table {table} (id integer primary key, name text, price real)' for table in 'abcdefgh'] + list(steps):
            try:
                db.execute(step).fetchall()
            except sqlite3.Error as error:
                errors[name].append(f'{n}, {step[:20]}: {error}')
        db.close()


WRITES = ["insert into a values (1, 'new', 2.5)", "insert into a values (2, 'new', 2.5)", 'begin', 'update a set price = 1', 'commit', 'vacuum']
rounds('no timeout', *WRITES, timeout=0)
rounds('busy_timeout', *WRITES, later=['pragma busy_timeout = 0'])
rounds('journal_mode', 'pragma journal_mode = delete', before='wal')
rounds('journal_mode, no timeout', 'pragma journal_mode = wal', timeout=0)
rounds('a log, no timeout', *WRITES, before='wal', timeout=0)
json.dump({'asked': len(asked), 'errors': errors}, sys.stdout)
