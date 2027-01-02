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


LATIN = {'database': 'cards_latin1'}                         # of its own, in latin1. The table is the same one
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
    ('the three steps of many apps', LATIN, 'SET NAMES utf8mb4', 'SET CHARACTER SET utf8mb4', 'SET character_set_connection=utf8mb4'),
    ('a mode and names from the start', {'init_command': "SET sql_mode='STRICT_TRANS_TABLES', NAMES 'utf8mb4'"}),
    ('all three in one text', {}, 'set character_set_client = utf8mb4, character_set_results = utf8mb4, character_set_connection = utf8mb4'),
    ('a zone and names', {}, "set time_zone = '+03:00', names utf8mb4"),
    ('the client alone', {}, 'set character_set_client = utf8mb4'),
    ('charset', {}, 'set charset utf8mb4'),
    ('a variable of the app', {}, 'set @names = 3'),
    ('a variable that is kept', {}, 'SET @OLD=@@CHARACTER_SET_CLIENT'),
    ('the last one counts', {}, 'set character_set_client = latin1, names utf8mb4'),
    # A warning of another kind, as many an app gets it with each INSERT.
    ('utf8, and a warning', {'charset': 'utf8'}),
    ('a warning', {}, "set character_set_client = utf8mb4, collation_connection = 'utf8mb4_bin'"),
    ('a warning, and the connection in utf8', {}, 'SET character_set_connection=utf8, collation_connection=utf8_unicode_ci'),
    # Nobody knows: a setting of the server says what this is.
    ('as the server has it', {}, 'set names default'),
    ('latin1 in another word', {}, 'set char set latin1'),
    # The server reads each letter as it was written, but then it puts a `?` in the place of one that latin1 does not have.
    ('a database in latin1', LATIN, 'set character set utf8mb4'),
    ('a connection in latin1', {}, 'set character_set_connection = latin1'),
    ('a collation of latin1', {}, 'set collation_connection = latin1_swedish_ci'),
    ('a sign that utf8 does not have', {}, "set sql_mode = '', names utf8"),
    ('a sign, and both in utf8', {'charset': 'utf8'}, "set sql_mode = ''"),
    ('a sign, and the connection in utf8', {}, 'SET character_set_connection=utf8, collation_connection=utf8_unicode_ci'),
    ('an older server', LATIN, 'set character set utf8mb4'),
]
look = connect(database='').cursor()
for text in ('drop database if exists cards', 'create database cards', 'drop database if exists cards_latin1', 'create database cards_latin1 character set latin1', 'use cards', 'create table kept (id int primary key, v varchar(20), w varchar(20)) character set utf8mb4'):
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
    request(f'read {place}', 'select id, v, w from cards.kept where id = %s', place)
    if name == 'an older server':
        con.get_server_info = lambda: '5.7.44'               # it puts the same `?` there, and says nothing
        con.cursor().execute('set max_error_count = 0')
    letter = '\u00c5\u0178' if con.encoding == 'cp1252' else '\U0001f600' if 'sign' in name else 'ş'
    if 'a warning' in name:
        request(f'write {place}', "insert into cards.kept (id, v, w) values (%s, %s, 'new') on duplicate key update v = values(v), w = values(w)", place, letter)
    else:
        request(f'write {place}', "update cards.kept set v = %s, w = 'new' where id = %s", letter, place)
    con.close()
    look.execute('select v from kept where id = %s', (place,))
    found.append([name, look.fetchone()[0]])
print(json.dumps(found), flush=True)
if 'STAY' in os.environ:
    sys.stdin.read()
