"""Transactions that end in unusual ways. Prints for each whether its row is in the table then. The row holds the name of the case."""
import json
import os
import socket
import threading
import time
import warnings
from importlib import import_module

driver = import_module(os.environ['DRIVER'])
is_pure = driver.__name__ == 'pymysql'
warnings.simplefilter('ignore')
SEVERAL = {'client_flag': import_module(f'{driver.__name__}.constants.CLIENT').MULTI_STATEMENTS} if is_pure else {}
PLAIN = {'user': 'plain', 'password': '', **({'ssl_disabled': True} if is_pure else {'ssl_mode': 'DISABLED'})}
found = []


def connect(**more):
    return driver.connect(**{'host': '127.0.0.1', 'port': int(os.environ['PORT']), 'user': 'anna', 'password': os.environ['PASSWORD'], 'database': 'outcomes', **more})


look = connect(autocommit=True, database='').cursor()
for text in ('drop database if exists outcomes', 'create database outcomes', 'use outcomes', 'create table w (id int primary key auto_increment, v varchar(60), k int unique)',
             'create table beside (a int)', 'create table old (v varchar(60)) engine = myisam', "insert into w (v, k) values ('held', 7)",
             'create procedure idle() begin do 0; end', 'create procedure begins() begin start transaction; end', 'create procedure commits() begin commit; end',
             "create procedure commits_and_fails() begin commit; signal sqlstate '45000'; end", "create procedure takes_back_and_fails() begin rollback; signal sqlstate '45000'; end"):
    look.execute(text)


def tried(run, *args):
    """Goes through all results. An error is what many of the cases are about."""
    try:
        run(*args)
        while run.__name__ == 'execute' and run.__self__.nextset():
            pass
    except driver.Error:
        pass


def case(name, *texts, end='rollback', **more):
    """`INSERT` in a text stands for the write of the row, `OLD` for one into a table without transactions."""
    con = connect(**SEVERAL, **more)
    cur = con.cursor()
    for text in texts:
        tried(cur.execute, text.replace('INSERT', f"insert into w (v) values ('{name}')").replace('OLD', f"insert into old (v) values ('{name}')"))
    tried(getattr(con, end))
    tried(con.close)
    keep(name)


def keep(name):
    look.execute('select (select count(*) from w where v = %s) + (select count(*) from old where v = %s)', (name, name))
    found.append([name, look.fetchone()[0] > 0])


class Proxy:
    """Passes everything on to the server, but the answer to the first packet with `word` never comes back: it cuts the connection, or stays silent."""

    def __init__(self, word, is_silent=False):
        self.word, self.is_silent, self.is_cut = word, is_silent, False
        self.listener = socket.create_server(('127.0.0.1', 0))
        self.port = self.listener.getsockname()[1]
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        near, _ = self.listener.accept()
        far = socket.create_connection(('127.0.0.1', int(os.environ['PORT'])))
        threading.Thread(target=self.back, args=(near, far), daemon=True).start()
        while data := received(near):
            self.is_cut |= self.word in data.lower()
            far.sendall(data)

    def back(self, near, far):
        while data := received(far):
            if not self.is_cut:
                near.sendall(data)
            elif not self.is_silent:
                break
        near.close()


def received(one):
    try:
        return one.recv(65536)
    except OSError:
        return b''


def without_answer(name, word, run, **more):
    con = connect(port=Proxy(word, is_silent=bool(more)).port, **PLAIN, **more)
    con.cursor().execute('insert into w (v) values (%s)', (name,))
    tried(run, con)
    time.sleep(0.3)
    keep(name)


case('lock tables', 'INSERT', 'lock tables w write')
case('begin to commit in one text', 'begin; INSERT; commit')
case('xa commit', "xa start 'one'", 'INSERT', "xa end 'one'", "xa prepare 'one'", "xa commit 'one'")
case('xa rollback', "xa start 'two'", 'INSERT', "xa end 'two'", "xa rollback 'two'", autocommit=True)
case('prepared commit', 'INSERT', "prepare x from 'commit'", 'execute x')
case('prepared rollback', 'INSERT', "prepare x from 'rollback'", 'execute x', end='commit')
case('procedure that begins', 'call begins()', 'INSERT', autocommit=True)
case('procedure that commits', 'INSERT', 'call commits()')
case('unlock tables', 'INSERT', 'unlock tables')
case('reset persist', 'INSERT', 'reset persist')
case('lock instance', 'INSERT', 'lock instance for backup')
case('unlock instance', 'INSERT', 'unlock instance')
case('begin after it in one text', 'INSERT; begin; insert into beside values (1)', autocommit=True)
case('commit last in one text', 'INSERT', 'select 1; commit')
case('autocommit far behind', 'INSERT', 'set @a = 1, @b = 2, @c = 3, @d = 4, autocommit = 1')
case('autocommit last in one text', 'INSERT', 'select 1; set autocommit = 1')
case('table that cannot be', 'INSERT', 'create table bad (a datetime(9))')
case('table that is there', 'INSERT', 'create table beside (a int)')
case('not SQL', 'INSERT', 'create table (')
case('procedure that commits and fails', 'INSERT', 'call commits_and_fails()')
case('procedure that takes back and fails', 'INSERT', 'call takes_back_and_fails()', end='commit')
case('after a procedure', 'call commits()', 'INSERT', end='commit')
case('after a table that cannot be', 'create table bad (a datetime(9))', 'INSERT')
case('two reads in one text', 'INSERT', 'select 1; select 2')
case('second of two writes in one text fails', 'INSERT', 'insert into beside values (2); insert into w (k) values (7)', end='commit')
case('temporary table', 'INSERT', 'create temporary table own (a int)', 'drop temporary table own')
case('procedure that is made', 'INSERT', 'create procedure made() begin start transaction; rollback; end')
case('table without transactions', 'begin', 'OLD', autocommit=True)
case('table without transactions, rollback as a text', 'begin', 'OLD', 'rollback', autocommit=True)
case('table without transactions, back to a savepoint', 'insert into beside values (3)', 'savepoint a', 'OLD', 'rollback to a', end='commit')
case('table without transactions, commit', 'begin', 'OLD', end='commit', autocommit=True)
case('back to a savepoint', 'insert into beside values (4)', 'savepoint a', 'INSERT', 'rollback to a', end='commit')
case('back to before a procedure', 'savepoint a', 'call idle()', 'INSERT', 'rollback to a', end='commit')
case('back to before a procedure, begun', 'begin', 'savepoint a', 'call idle()', 'INSERT', 'rollback to a', end='commit', autocommit=True)
case('back to before a procedure, twice', 'savepoint a', 'call idle()', 'rollback to a', 'INSERT', 'rollback to a', end='commit')
case('back to before a procedure, then a write', 'savepoint a', 'call idle()', 'insert into beside values (5)', 'rollback to a', 'INSERT', end='commit')
case('back to a savepoint of a text with more in it', 'savepoint a; select 1', 'INSERT', 'rollback to a', end='commit')
case('savepoint behind it in one text', 'INSERT; savepoint a', 'rollback to a', end='commit')
case('savepoint in other letters', 'INSERT', 'savepoint `A`', 'rollback to a', end='commit')
case('savepoint set again', 'savepoint a', 'INSERT', 'release savepoint a', 'savepoint a', 'rollback to a', end='commit')
case('savepoint in quotes', "set sql_mode = 'ANSI_QUOTES'", 'INSERT', 'savepoint "a"', 'rollback to a', end='commit')
case('savepoint with an accent', 'INSERT', 'savepoint \u00e9', 'rollback to e', end='commit')
case('before a Turkish savepoint', 'INSERT', 'savepoint `adım`', 'insert into beside values (6)', 'rollback to savepoint `adım`', end='commit')
case('after a Turkish savepoint', 'insert into beside values (7)', 'savepoint `adım`', 'INSERT', 'rollback to savepoint `adım`', end='commit')
case('between two Turkish savepoints', 'savepoint `İş`', 'INSERT', 'savepoint `ödeme`', 'rollback to `İş`', end='commit')
case('before two Turkish savepoints', 'INSERT', 'savepoint `İş`', 'savepoint `ödeme`', 'rollback to `İş`', end='commit')
case('Turkish savepoint, twice', 'savepoint `Adım`', 'rollback to `adım`', 'INSERT', 'rollback to `ADıM`', end='commit')
case('before a Turkish savepoint that is released', 'INSERT', 'savepoint a', 'savepoint `ı`', 'release savepoint `ı`', 'rollback to a', end='commit')
case('Turkish savepoint that began before a procedure', 'savepoint `adım`', 'call idle()', 'INSERT', 'rollback to `adım`', end='commit')
# MySQL takes these two for the same, so the second one takes the place of the first. The next two are not the same, but Python makes one of them with `lower`.
case('savepoint that another one has replaced', 'savepoint `adım`', 'INSERT', 'savepoint adim', 'rollback to `adım`', end='commit')
case('savepoint that another one may have replaced', 'savepoint `\u1e9e`', 'INSERT', 'savepoint `\u00df`', 'rollback to `\u1e9e`', end='commit')
case('release of one or another', 'savepoint `adım`', 'INSERT', 'savepoint adim', 'release savepoint `adım`', 'insert into beside values (8)', end='commit')


# The library writes UTF-8. Where the server reads latin1, `ş` has two letters for it, and it takes them for `ay`.
def read_otherwise(name, *texts, **more):
    case(name, *texts, 'savepoint `ş`', 'INSERT', 'savepoint ay', 'rollback to `ş`', end='commit', **more)


read_otherwise('read in latin1', 'set names latin1')
read_otherwise('read in latin1, results in utf8mb4', 'set character_set_client = latin1', 'set character_set_results = utf8mb4')
read_otherwise('read in latin1, in one text with the results', 'set character_set_results = utf8mb4, character_set_client = latin1')
read_otherwise('read in latin1, in one text with names', 'set names utf8mb4, `character_set_client` = latin1')
read_otherwise('read as a variable says', "set @a = 'latin1'", 'set character_set_client = @a')
read_otherwise('read as a prepared text says', "prepare x from 'set names latin1'", 'execute x')
read_otherwise('read as the server has it', 'set names default')
read_otherwise('read in latin1 from the start', init_command='set names latin1', charset='utf8mb4')
read_otherwise('read in utf8', 'set names utf8')
read_otherwise('read in utf8mb4 again', 'set names latin1', "set names 'utf8mb4' collate utf8mb4_bin, time_zone = '+03:00'")
read_otherwise('read in latin1 by another word', 'set char set latin1')
read_otherwise('read in utf8mb4, the last one of a text', 'set @names = 3, character_set_client = latin1, names utf8mb4')
read_otherwise('only results in latin1', 'set character_set_results = latin1')


class Connection(driver.connections.Connection):
    """Of an app: its `query` can fail after the library has done its work."""
    fails = False

    def query(self, *args, **kwargs):
        result = super().query(*args, **kwargs)
        if self.fails:
            raise RuntimeError
        return result


class Older(Connection):
    """As in a version of mysqlclient that does not say whether more results come."""
    more_results = property(lambda self: getattr(self, 'no such thing'))


def given(kind, **more):
    settings = {'host': '127.0.0.1', 'port': int(os.environ['PORT']), 'user': 'anna', 'password': os.environ['PASSWORD'], 'database': 'outcomes'}
    return kind(**settings, **more)


for name, first, fails, last in (('savepoint that fails in the app', 'do 0', 'savepoint a', 'rollback to a'), ('way back that fails in the app', 'savepoint a', 'rollback to a', 'do 0')):
    con = given(Connection)
    cur = con.cursor()
    cur.execute(first)
    cur.execute('insert into w (v) values (%s)', (name,))
    con.fails = True
    try:
        cur.execute(fails)
    except RuntimeError:
        con.fails = False
    cur.execute(last)
    con.commit()
    keep(name)

con = given(Older, **SEVERAL)
cur = con.cursor()
cur.execute("insert into w (v) values ('savepoint that an older library hides'); savepoint a")
while cur.nextset():
    pass
cur.execute('rollback to a')
con.commit()
keep('savepoint that an older library hides')

con = connect()
cur = con.cursor()
cur.execute('set names latin1')
con.set_character_set('latin5')                              # now the library writes that too
for text in ('savepoint `ş`', "insert into w (v) values ('read in latin5')", 'savepoint ay', 'rollback to `ş`'):
    cur.execute(text)
con.commit()
keep('read in latin5')

if not is_pure:
    con = connect(charset='hp8')                             # Python does not know it: the app writes bytes
    cur = con.cursor()
    for text in ('savepoint `ġ`', "insert into w (v) values ('read in hp8')", 'savepoint aa', 'rollback to `ġ`'):
        cur.execute(text.encode())
    con.commit()
    keep('read in hp8')

con = connect()
cur = con.cursor()
cur.execute('savepoint s%s', (1,))
cur.execute('insert into w (v) values (%s)', ('savepoint with a number',))
cur.execute('savepoint s%s', (2,))
cur.execute('rollback to s%s', (1,))
con.commit()
keep('savepoint with a number')

con = connect()
cur = con.cursor()
cur.execute('insert into w (v) values (%s)', ('commit behind a value that ends the comment',))
cur.execute('/* %s */ commit', ('*/ do 1 /*',))              # `commit` is only the name of a column there
con.rollback()
keep('commit behind a value that ends the comment')

without_answer('commit without an answer', b'\x03commit', lambda con: con.commit())
without_answer('commit as a text without an answer', b'\x03commit', lambda con: con.cursor().execute('commit'))
without_answer('rollback without an answer', b'\x03rollback', lambda con: con.rollback())
without_answer('rollback as a text without an answer', b'\x03rollback', lambda con: con.cursor().execute('rollback'))
without_answer('table without an answer', b'\x03alter table', lambda con: con.cursor().execute("alter table beside comment 'a'"))
without_answer('table and the patience of the app', b'\x03alter table', lambda con: con.cursor().execute("alter table beside comment 'b'"), read_timeout=1)
without_answer('read without an answer', b'\x03select 1', lambda con: con.cursor().execute('select 1'))

for name, first in (('commit while results wait', 'commit'), ('rollback while results wait', 'rollback')):
    con = connect(**SEVERAL)
    cur = con.cursor()
    cur.execute('insert into w (v) values (%s)', (name,))
    cur.execute('select 1; select 2')
    tried(getattr(con, first))                               # mysqlclient refuses it
    cur.close()
    tried(con.commit)
    con.close()
    keep(name)

con = connect()
con.cursor().execute('insert into w (v) values (%s)', ('rollback on a lost connection',))
look.execute(f'kill {con.thread_id()}')
tried(con.rollback)
time.sleep(0.3)
keep('rollback on a lost connection')

for name, end, more in (('lock that does not come, alone', 'close', {'autocommit': True}), ('lock that does not come', 'commit', {}), ('lock that does not come, rollback', 'rollback', {}), ('lock that does not come, begun', 'rollback', {'autocommit': True}),
                        ('lock that does not come, closed', 'close', {})):
    holds, con = connect(), connect(**more)
    holds.cursor().execute('update w set k = 8 where k = 7')
    cur = con.cursor()
    cur.execute('set innodb_lock_wait_timeout = 1')
    if 'alone' not in name:
        cur.execute('begin')
    cur.execute('insert into w (v) values (%s)', (name,))
    tried(cur.execute, 'update w set k = 9 where k = 7')
    cur.execute('insert into w (v) values (%s)', (f'after the {name}',))
    getattr(con, end)()
    holds.rollback()
    time.sleep(0.1)
    keep(name)
    keep(f'after the {name}')
holds, con = connect(), connect()
holds.cursor().execute('update w set k = 8 where k = 7')
cur = con.cursor()
cur.execute('set innodb_lock_wait_timeout = 1')
cur.execute('insert into w (v) values (%s)', ('before the savepoint and the lock',))
cur.execute('savepoint a')
tried(cur.execute, 'update w set k = 9 where k = 7')
cur.execute('insert into w (v) values (%s)', ('after the lock, back to a savepoint',))
cur.execute('rollback to a')
con.commit()
holds.rollback()
keep('before the savepoint and the lock')
keep('after the lock, back to a savepoint')

for name, word, end in (('lock, then a commit without an answer', b'\x03commit', 'commit'), ('lock, then tables are flushed', b'never', 'flush tables')):
    holds, con = connect(), connect(port=Proxy(word).port, **PLAIN)
    holds.cursor().execute('update w set k = 8 where k = 7')
    cur = con.cursor()
    cur.execute('set innodb_lock_wait_timeout = 1')
    cur.execute('insert into w (v) values (%s)', (name,))
    tried(cur.execute, 'update w set k = 9 where k = 7')
    holds.rollback()                                         # `flush tables` waits for it
    tried(cur.execute, end)
    tried(con.close)
    time.sleep(0.3)
    keep(name)
print(json.dumps(found))
