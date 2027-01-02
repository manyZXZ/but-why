"""
An app whose server does not answer in UTF-8. mysqlclient then leaves an empty place in the error where a message with such a letter would stand, and a process
that reads that place dies. The number and `str(error)` are safe, and apps use them. Prints what the app sees.
"""
import json
import os
import traceback
from importlib import import_module

driver = import_module(os.environ['DRIVER'])
cursors = import_module(f'{driver.__name__}.cursors')
SEVERAL = {'client_flag': import_module(f'{driver.__name__}.constants.CLIENT').MULTI_STATEMENTS} if driver.__name__ == 'pymysql' else {}
seen = []


def connect(**more):
    return driver.connect(**{'host': '127.0.0.1', 'port': int(os.environ['PORT']), 'user': 'anna', 'password': os.environ['PASSWORD'], 'database': 'letters', **SEVERAL, **more})


def refused(run, *args):
    try:
        run(*args)
    except driver.Error as error:
        seen.append([type(error).__name__, error.args[0], len(error.args), str(error), traceback.format_exc().splitlines()[-1]])
    else:
        seen.append('no error')


admin = connect(database='', autocommit=True).cursor()
for text in ('drop database if exists letters', 'create database letters character set utf8mb4', 'use letters', 'create table p (name varchar(40) primary key)',
             "create procedure complains() begin signal sqlstate '45000' set message_text = 'Zoë is not here'; end"):
    admin.execute(text)

for charset, setting in (('latin1', 'do 0'), ('latin5', 'do 0'), ('utf8mb4', "set character_set_results = 'latin1'")):
    con = connect(charset=charset)
    cur = con.cursor()
    cur.execute(setting)
    cur.execute('delete from p')
    cur.execute('insert into p values (%s)', ('Zoë',))
    con.commit()
    refused(cur.execute, 'insert into p values (%s)', ('Zoë',))
    refused(cur.executemany, 'insert into p values (%s)', [('Ben',), ('Zoë',)])
    refused(cur.executemany, 'update p set name = %s where noë = 1', [('Ben',), ('Zoë',)])
    refused(con.cursor(cursors.SSCursor).execute, 'select Zoë from p')
    refused(cur.execute, 'select 1 Zoë Zoë')
    refused(cur.callproc, 'complains')
    refused(con.select_db, 'Zoë')
    refused(con.query, 'select Zoë from p' if driver.__name__ == 'pymysql' else 'select Zoë from p'.encode(con.encoding))
    cur.execute('select 1; insert into p values (%s)', ('Zoë',))
    refused(cur.nextset)
    cur = con.cursor()
    cur.execute('insert into p values (%s)', ('Ada',))
    con.commit()
    cur.execute('select count(*) from p')
    seen.append(cur.fetchone()[0])
    con.close()

if driver.__name__ != 'pymysql':                             # which cannot connect in a character set that Python does not know
    con = connect(charset='binary')
    con.cursor().execute("insert into p values ('Şule')".encode())
    con.commit()

print(json.dumps(seen))
