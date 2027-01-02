"""An app that makes a file of SQLite and deletes it again, at once or a little after it has closed it. The collector wants to know the tables meanwhile."""
import json
import os
import sqlite3
import sys
import time

asked, errors, left = [], [], []
sys.addaudithook(lambda event, args: event == 'sqlite3.connect' and 'mode=ro' in str(args[0]) and asked.append(1))
for n in range(40):
    file = os.path.join(os.environ['FOLDER'], f'{n}.db')
    db = sqlite3.connect(file)
    if n % 2:
        db.execute('pragma journal_mode = wal').fetchall()
    for name in 'abcdefgh':
        db.execute(f'create table {name} (id integer primary key, name text, price real)')
    db.execute("insert into a values (1, 'new', 2.5)")
    db.commit()
    db.close()
    time.sleep((0, 0, 0, 0, 0, 0, 0.1, 0.11, 0.12, 0.13)[n % 10])
    try:
        os.remove(file)
    except OSError as error:
        errors.append(f'{n}: {type(error).__name__}')
    left += [name for name in os.listdir(os.environ['FOLDER']) if name.startswith(f'{n}.db-')]
json.dump({'asked': len(asked), 'errors': errors, 'left': left}, sys.stdout)
