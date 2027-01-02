"""The library writes letters in one character set, and the server reads them in the same one or in another. Each way has a row of its own, which one request reads
and the next one writes. Prints for each way what the table holds then."""
import json
import os
import sys
from importlib import import_module

from _but_why import context, link, statement

driver = import_module(os.environ['DRIVER'])
is_pure = driver.__name__ == 'pymysql'
SEVERAL = {'client_flag': import_module(f'{driver.__name__}.constants.CLIENT').MULTI_STATEMENTS} if is_pure else {}
USER = {'user': 'anna', 'password': os.environ['PASSWORD'], 'database': 'cards'}


def connect(**more):
    return driver.connect(**{'host': '127.0.0.1', 'port': int(os.environ['PORT']), 'autocommit': True, **USER, **more})


def request(name, text, *params):
    link.send({'t': 'request', 'id': name, 'method': 'GET', 'path': '/', 'at': context.tick()})
    token = context.enter(name)
    cur.execute(text, params)
    cur.fetchall()
    statement.finish(name)
    link.send({'t': 'response', 'id': name, 'status': 200, 'at': context.tick()})
    context.leave(token)


def other_user(con):
    con.set_character_set('latin1')
    con.change_user(*USER.values())                          # the server is in utf8mb4 again, and the library goes on in latin1


WAYS = [
    ('as it comes', {}),
    ('utf8', {}, 'set names utf8'),
    ('latin1, and results in utf8mb4', {}, 'set names latin1', 'set character_set_results = utf8mb4'),
    ('latin1 in backticks', {}, 'set names `latin1`'),
    ('a variable', {}, "set @a = 'latin1'", 'set character_set_client = @a'),
    ('a prepared text', {}, "prepare x from 'set names latin1'", 'execute x'),
    ('utf8, and the library in latin1', {'charset': 'latin1'}, 'set names utf8'),
    ('a part that never ran', SEVERAL, 'set names latin1; selec; set names utf8mb4'),
    ('from the start, in bytes', {'init_command': b'set names latin1'}) if is_pure else ('another user', {}),
]
look = connect(database='').cursor()
for text in ('drop database if exists cards', 'create database cards', 'use cards', 'create table kept (id int primary key, v varchar(20), w varchar(20)) character set utf8mb4'):
    look.execute(text)
found = []
for place, (name, more, *texts) in enumerate(WAYS, 1):
    look.execute('insert into kept values (%s, %s, %s)', (place, f'letters {place}', f'plain {place}'))
    con = connect(**more)
    cur = con.cursor()
    if name == 'another user':
        other_user(con)
        cur = con.cursor()
    for text in texts:
        cur.execute(text)
        try:
            while cur.nextset():
                pass
        except driver.Error:
            pass
    con.commit()                                             # mysqlclient does not say whether one of these has begun a transaction
    request(f'read {place}', 'select id, v, w from kept where id = %s', place)
    request(f'write {place}', "update kept set v = %s, w = 'new' where id = %s", '\u00c5\u0178' if con.encoding == 'cp1252' else 'ş', place)
    con.close()
    look.execute('select v from kept where id = %s', (place,))
    found.append([name, look.fetchone()[0]])
print(json.dumps(found), flush=True)
if 'STAY' in os.environ:
    sys.stdin.read()
