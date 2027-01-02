"""An app that never closes its file, as most short scripts. At the very end of Python a thread of the tool can have been stopped anywhere, also while it held a lock."""
import os
import sqlite3
import sys
import threading
import time

file, how = sys.argv[1:3]
db = sqlite3.connect(file)


def later():
    return db                                                # so it lives until the very end


class Last:
    """Its end comes when Python takes the modules apart, and it still works with the file."""

    def __init__(self, db):
        self.db = db

    def __del__(self, remove=os.remove, connect=sqlite3.connect):
        self.db.execute("insert into a (name) values ('last')")
        self.db.commit()
        self.db.close()
        connect(file + ' too').close()
        remove(file + ' too')


for name in 'abcdefgh':
    db.execute(f'create table {name} (id integer primary key, name text)')
db.commit()
if how in ('held', 'clock'):
    from _but_why import asking, context
    if how == 'held':
        last = Last(sqlite3.connect(file))
    else:
        db.execute("insert into a (name) values ('taken back')")
    holder = threading.Thread(target=asking._room.acquire if how == 'held' else context._lock.acquire)       # and nobody ever lets go of it
    holder.start()
    holder.join()
else:
    time.sleep(int(how) / 2000)
