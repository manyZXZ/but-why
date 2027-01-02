"""Uses PyMySQL or mysqlclient in the ways apps do and prints all that an app can see of it. The test compares a run with the tool to one without,
and finds the tool's events by the marks in here."""
import gc
import json
import os
import re
import sys
import threading
import traceback
import warnings
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal
from importlib import import_module

from django.db.backends.utils import typecast_time

driver = import_module(os.environ['DRIVER'])
cursors, converters, CLIENT, TYPE = (import_module(f'{driver.__name__}.{name}') for name in ('cursors', 'converters', 'constants.CLIENT', 'constants.FIELD_TYPE'))
is_pure = driver.__name__ == 'pymysql'
seen, warned = {}, []
warnings.simplefilter('always')
warnings.showwarning = lambda message, category, file, line, *_: warned.append([category.__name__, str(message), os.path.basename(file), line])


def connect(**more):
    return driver.connect(**{'host': '127.0.0.1', 'port': int(os.environ['PORT']), 'user': 'anna', 'password': os.environ['PASSWORD'], 'database': 'app', **more})


def shown(value):
    """Nothing in here differs from one run to the next."""
    if isinstance(value, dict):
        return {'type': type(value).__name__, 'items': [[str(key), shown(one)] for key, one in value.items()]}
    if isinstance(value, (list, tuple)):
        return [type(value).__name__, *map(shown, value)]
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if hasattr(value, 'rowcount'):
        return {name: shown(getattr(value, name)) for name in ('rowcount', 'rownumber', 'lastrowid', 'description', 'warning_count', 'arraysize', '_executed')}
    if isinstance(value, BaseException):
        places = [line.lineno for line in traceback.extract_tb(value.__traceback__) if line.filename == __file__]
        # The ports and the numbers of connections are new in each run.
        return {'type': f'{type(value).__module__}.{type(value).__qualname__}', 'args': re.sub(r'\d{5,}', '…', str(value.args)), 'places': places, 'cause': shown(value.__cause__)}
    return f'{type(value).__name__} {value!r}'


def step(run):
    """Runs it and keeps what it gives, or its error."""
    try:
        seen[run.__name__] = shown(run())
    except Exception as error:
        seen[run.__name__] = shown(error)
    return run


def failure(run, *args, **kwargs):
    try:
        return run(*args, **kwargs)
    except Exception as error:
        return shown(error)


@step
def prepare():
    con = connect(database='', autocommit=True)
    cur = con.cursor()
    for name in ('app', 'other'):
        cur.execute(f'drop database if exists {name}')
        cur.execute(f'create database {name}')
        cur.execute(f'create table {name}.notes (id int primary key auto_increment, name varchar(40) unique, n int)')
    cur.execute('use app')
    cur.execute('create table kinds (id int primary key, at datetime(3), day date, clock time(2), doc json, word json, raw varbinary(8), price decimal(6,2), big bigint, bits bit(4), ratio double)')
    cur.execute("""insert into kinds values (1, '2026-07-27 23:30:00.5', '2026-07-27', '-26:03:04.5', '{"host": "a", "list": [1]}', '"alone"', x'01ff', 2.5, 1152921504606846976, b'101', 0.1)""")
    cur.execute("create procedure both_of(in n int) begin select n as first; select n + 1 as second; insert into notes (name) values ('called'); end")
    cur.execute('create view seen as select id, name from notes')
    con.close()


@step
def ways():
    con = connect(autocommit=True)
    cur, got = con.cursor(), []
    got += cur.execute('insert into notes (name, n) values (%s, %s)', ('one', 1)), shown(cur)  # insert
    got += cur.execute('insert into notes (name, n) values (%s, %s), (%s, %s)', ['two', 2, 'three', True]), shown(cur)  # two rows
    got += cur.execute('update notes set n = 1 where name = %s', ('one',)), shown(cur)  # same value
    got.append(cur.execute('update notes set n = 1 where id > 99'))  # update none
    got += cur.execute("insert into notes (id, name) values (1, 'one') on duplicate key update n = 1"), shown(cur)  # upsert of nothing
    got += cur.execute("insert into notes (id, name) values (1, 'one') on duplicate key update n = n + 1"), shown(cur)  # upsert
    got += cur.execute("insert ignore into notes (id, name) values (1, 'one')"), shown(cur)  # ignore
    got += cur.execute('select id, name as title, n + 1 from notes where name = %(name)s', {'name': 'one', 'more': 5}), cur.fetchall(), shown(cur)  # named
    got += cur.execute("select name from notes where name like 'o%'"), cur.fetchone(), cur.fetchone()  # without values
    got += cur.execute("select n from notes where name like 'o%%' and id = %s", (1,)), cur.fetchmany(2), shown(cur)  # two signs
    cur.execute('select id from notes where id in %s order by id', ([1, 2],))  # list
    got.append([row for row in cur])
    got.append(cur.execute('select id from notes where id = %s', (99,)))  # no rows
    got.append(cur.execute('delete from notes where name = %s', ('three',)))  # delete
    cur.execute('with recursive q as (select 1 as n union all select n + 1 from q where n < 250) select n from q')  # 250 rows
    got.append(len(cur.fetchall()))
    got += cur.execute(b"select 'as bytes'"), cur.fetchall()  # bytes
    con.query("insert into notes (name) values ('straight')")  # straight
    got.append(con.affected_rows())
    got.append(failure(cur.execute, 'select %s', ('a', 'b')))  # wrong count
    if is_pure:
        got += cur.execute('select %s', 'alone'), cur.fetchall()  # one value
    cur.close()
    got.append(failure(cur.execute, 'select 1'))
    con.close()
    return got


@step
def kinds_of_cursors():
    con = connect(autocommit=True)
    got = []
    with con.cursor(cursors.DictCursor) as cur:
        got += cur.execute('select a.id, a.name, b.id from notes a join notes b on a.id = b.id order by a.id limit 1'), cur.fetchall(), shown(cur)  # dicts
    with con.cursor(cursors.SSCursor) as cur:
        cur.execute('select id, name from notes order by id')  # not stored
        got += cur.fetchone(), cur.fetchmany(1), shown(cur), cur.fetchall(), cur.fetchone()
        cur.execute("insert into notes (name) values ('streamed')")  # insert not stored
        cur.execute('select id from notes')
    with con.cursor() as cur:
        got += cur.execute('select 1 as after_it'), cur.fetchall()  # after it
    con.close()
    return got


class Lira(float):
    pass


@step
def values():
    con = connect(autocommit=True)
    cur, got = con.cursor(), []
    cur.execute('select at, day, clock, doc, word, raw, price, big, bits, ratio from kinds')  # kinds
    got += cur.fetchall(), shown(cur)
    given = (True, 1.5, Decimal('1.50'), None, 'ş', b'\x01\x7f', date(2026, 1, 2), timedelta(hours=-2, microseconds=5), time(3, 4, 5), 2 ** 60, Lira(2))
    cur.execute('select %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s', given)  # values
    got.append(cur.fetchall())
    cur.execute('update kinds set at = %s', (datetime(2026, 1, 2, 3, 4, 5, 678000, timezone(timedelta(hours=3))),))  # zone is dropped
    cur.execute('update kinds set at = %s', ('2026-01-02 03:04:05+03:00',))  # text with a zone
    con.close()
    conv = {**converters.conversions, TYPE.NEWDECIMAL: lambda text: f'{text} TL', TYPE.LONGLONG: float, Lira: lambda value, _: f"'{value} TL'"}
    con = connect(conv=conv)
    cur = con.cursor()
    cur.execute('select price, big, %s from kinds', (Lira(3),))  # own converters
    got.append(cur.fetchall())
    con.close()
    con = connect(conv={**converters.conversions, TYPE.TIME: typecast_time, TYPE.VAR_STRING: len})
    cur = con.cursor()
    cur.execute("select cast('03:04:05.5' as time(1)), price, big, day, 'four' from kinds")  # converters of Django
    got.append(cur.fetchall())
    con.close()
    later = lambda text: datetime.fromisoformat(text if isinstance(text, str) else text.decode()) + timedelta(hours=3)
    conv = {**converters.conversions, TYPE.NEWDECIMAL: float, TYPE.DATETIME: later, TYPE.DATE: lambda _: date(2000, 1, 1), TYPE.TIME: lambda _: timedelta(5), TYPE.LONGLONG: lambda text: int(text) // 2}
    con = connect(conv=conv)
    cur = con.cursor()
    cur.execute('select price, at, day, clock, big from kinds')  # changed values
    got.append(cur.fetchall())
    con.close()
    con = connect(autocommit=True, sql_mode='NO_ENGINE_SUBSTITUTION')
    cur = con.cursor()
    cur.execute('create table zeros (at datetime not null, day date not null, part date)')
    cur.execute("insert into zeros values (0, 0, '2026-05-00')")
    cur.execute('select at, day, part from zeros')  # zeros
    got.append(cur.fetchall())
    cur.execute("insert into zeros values ('2026-07-01', '2026-07-01', null)")
    cur.execute("select part from zeros where at = '2026-07-01'")  # no date
    got.append(cur.fetchall())
    cur.execute('select part, day from zeros order by day')  # zeros in a list
    got.append(cur.fetchall())
    cur.execute('create table docs (id int primary key, doc json)')
    cur.executemany("insert into docs values (%s, json_object('token', repeat('x', 2000)))", [(n,) for n in range(100)])
    cur.execute('select doc from docs')  # documents
    got.append(len(cur.fetchall()))
    cur.execute("insert into docs values (200, json_object('a', repeat('x', 50000))), (201, json_object('a', 1)), (202, json_object('a', repeat('x', 120000))), (203, json_object('a', 3))")
    cur.execute('select doc from docs where id = 200')  # one long document
    got.append(len(cur.fetchall()))
    cur.execute('select doc from docs where id > 200')  # a document that is too long
    got.append(len(cur.fetchall()))
    con.close()
    return got


@step
def errors():
    con = connect(autocommit=True)
    cur = con.cursor()
    return [
        failure(cur.execute, 'insert into notes (name) values (%s)', ('one',)),  # same key
        failure(cur.execute, 'selec 1'),  # not SQL
        failure(cur.execute, 'select nothing from notes'),  # no column
        failure(cur.execute, 'select * from nothing'),  # no table
        failure(cur.execute, "select cast('x' as json)"),  # without a name
        shown(cur),
        failure(connect, password='g3heim-wrong'),
        failure(connect, database='nowhere'),
    ]


@step
def deadlock():
    one, two = connect(), connect()
    first, second, got = one.cursor(), two.cursor(), []
    first.execute('select id from notes order by id limit 2')
    (low,), (high,) = first.fetchall()
    first.execute('update notes set n = 5 where id = %s', (low,))  # held
    first.execute("update notes set n = 5 where name = 'streamed'")
    second.execute('update notes set n = 6 where id = %s', (high,))  # taken back
    waits = threading.Thread(target=lambda: got.append(first.execute('update notes set n = 7 where id = %s', (high,))))  # waits
    waits.start()
    watcher = connect(autocommit=True).cursor()
    while not watcher.execute("select 1 from performance_schema.data_lock_waits"):
        pass
    got.append(failure(second.execute, 'update notes set n = 8 where id = %s', (low,)))  # deadlock
    waits.join()
    second.execute("update notes set n = 9 where name = 'nobody'")  # after the deadlock
    one.rollback()
    two.close()
    return got[::-1] if isinstance(got[0], int) else got


@step
def transactions():
    con = connect()
    cur = con.cursor()
    cur.execute("insert into notes (name) values ('kept')")  # committed
    con.commit()
    cur.execute("insert into notes (name) values ('gone')")  # rolled back
    con.rollback()
    con.rollback()
    cur.execute("insert into notes (name) values ('before table')")  # before table
    cur.execute('create table made (id int primary key)')  # table
    cur.execute("insert into notes (name) values ('before autocommit')")  # before autocommit
    con.autocommit(True)
    cur.execute("insert into notes (name) values ('alone')")  # alone
    con.begin()
    cur.execute("insert into notes (name) values ('begun')")  # begun
    con.commit()
    cur.execute('start transaction')
    cur.execute("insert into notes (name) values ('by text')")  # by text
    cur.execute('savepoint halfway')
    cur.execute("insert into notes (name) values ('half')")  # in savepoint
    cur.execute('rollback to savepoint halfway')
    cur.execute('release savepoint halfway')
    cur.execute('commit')
    cur.execute('set autocommit = 0')
    cur.execute('savepoint first_of_all')
    cur.execute("insert into notes (name) values ('by setting')")  # by setting
    cur.execute('set autocommit = 1')
    con.autocommit(False)
    cur.execute('select count(*) from notes')  # read
    cur.execute('alter table made add name text')  # alter
    cur.execute("insert into notes (name) values ('closed')")  # closed
    con.close()
    con = connect()
    con.cursor().execute("insert into notes (name) values ('forgotten')")  # forgotten
    del con
    gc.collect()
    con = connect(autocommit=True)
    cur = con.cursor()
    cur.execute("select group_concat(name order by id separator ' ') from notes")
    return cur.fetchall(), failure(cur.execute, 'rollback to savepoint nowhere')  # no savepoint


class Counted:
    """Counts how often the driver walks through it."""
    def __init__(self, sets):
        self.sets, self.walks = sets, 0

    def __iter__(self):
        self.walks += 1
        return iter(self.sets)


class Queue:
    """Of an app: what has been walked through is gone, and then it says nothing of itself any more."""
    def __init__(self, *sets):
        self.sets = list(sets)

    def __iter__(self):
        while self.sets:
            yield self.sets.pop(0)

    def __bool__(self):
        if not self.sets:
            raise LookupError('it is empty')
        return True


def broken():
    yield ('before', 1)
    raise LookupError('no more')


@step
def many():
    con = connect(autocommit=True)
    cur, got = con.cursor(), []
    cur.execute('create table sets (id int primary key auto_increment, name varchar(20) unique, n int)')
    sets = Counted([('a', 1), ('b', 2), ('c', 3)])
    got += cur.executemany('insert into sets (name, n) values (%s, %s)', sets), sets.walks, shown(cur)  # bulk
    got += cur.executemany('update sets set n = %s where name = %s', [(1, 'a'), (5, 'b'), (5, 'nobody')]), shown(cur)  # loop
    got.append(cur.executemany('insert into sets (name, n) values (%(name)s, %(n)s) on duplicate key update n = n + 1', ({'name': name, 'n': 1} for name in 'cd')))  # upserts
    cur.max_stmt_length = 75
    got += cur.executemany('insert into sets (name, n) values (%s, %s)', [(name, 1) for name in 'efghi']), shown(cur)  # split
    cur.max_stmt_length = 64_000
    got.append(failure(cur.executemany, 'insert into sets (name, n) values (%s, %s)', [('j', 1), ('a', 1)]))  # bulk fails
    got.append(failure(cur.executemany, 'insert into sets set name = %s', [('k',), ('a',), ('l',)]))  # loop fails
    got.append(cur.executemany('insert ignore into sets (name, n) values (%s, %s)', [('a', 1), ('m', 1)]))  # bulk leaves one out
    got.append(failure(cur.executemany, 'insert into sets (name, n) values (%s, %s)', broken()))  # broken bulk
    got.append(failure(cur.executemany, 'insert into sets set name = %s, n = %s', broken()))  # broken loop
    got.append(cur.executemany('insert into sets (name) values (%s)', []))  # empty
    got.append(cur.executemany('insert into sets (n) values (%s)', [(n,) for n in range(201)]))  # 201 sets
    got.append(cur.executemany('insert into sets (name, n) values (%s, %s)', Queue(('q', 1), ('r', 2))))  # bulk of a queue
    got.append(failure(cur.executemany, 'insert into sets (name, n) values (%s, %s)', Queue(('s', 1), ('a', 1))))  # bulk of a queue fails
    other = connect(autocommit=True)
    other.query = None
    got.append(failure(other.cursor().executemany, 'insert into sets (name, n) values (%s, %s)', Queue(('t', 1))))  # bulk of a queue fails in the app
    other.close()
    cur.execute("select group_concat(coalesce(name, '') order by id separator '') from sets")
    got.append(cur.fetchall())
    if not is_pure:
        con.executemany_fallback = 'multi'
        got += cur.executemany('update sets set n = %s where name = %s', [(7, 'a'), (7, 'b'), (7, 'c')]), shown(cur)  # in one text
        got += cur.executemany('update sets set n = %s where name = %s', Queue((8, 'a'), (8, 'b'))), shown(cur)  # a queue in one text
        got.append(failure(cur.executemany, 'update sets set name = %s where name = %s', [('z', 'a'), ('b', 'c'), ('y', 'd')]))  # in one text fails
    con.close()
    return got


@step
def several():
    con = connect(autocommit=True, **({'client_flag': CLIENT.MULTI_STATEMENTS} if is_pure else {}))
    cur, got = con.cursor(), []
    cur.execute("insert into notes (name) values ('several'); select %s as a; select 2 as b", ('one',))  # several
    got.append(cur.fetchall())
    while cur.nextset():
        got.append(cur.fetchall())
    got += cur.callproc('both_of', (5,)), cur.fetchall(), cur.nextset(), cur.fetchall(), cur.nextset()  # called
    cur.execute("select 1; selec 2")  # second fails
    got.append(failure(cur.nextset))
    cur.execute('select 3 as good;')  # one with its end
    got.append(cur.fetchall())
    cur.execute("select 4 as later; create temporary table kinds (id int, doc text); set time_zone = '+05:00'; insert into kinds values (1, 'own')")
    while cur.nextset():
        pass
    cur.execute('select id from kinds')  # after several
    got.append(cur.fetchall())
    cur.execute("select 5; selec 6; set time_zone = '+03:00'")
    got.append(failure(cur.nextset))
    cur.execute('select @@time_zone')  # after one that never ran
    got.append(cur.fetchall())
    cur.execute("set `time_zone` = '+03:00'")
    cur.execute('select @@time_zone')  # zone in backticks
    got.append(cur.fetchall())
    cur.execute('set global sort_buffer_size = @@global.sort_buffer_size, time_zone = @@global.time_zone')
    cur.execute('select @@time_zone')  # zone of all others
    got.append(cur.fetchall())
    cur.execute("set @names = 'latin1'")
    for text in ('character_set_results = latin1', '`character_set_results` = latin1', "character_set_results = @names"):
        cur.execute('set names utf8mb4')
        cur.execute(f'set {text}')
        cur.execute("select '?'")  # results in latin1
        got.append(cur.fetchall())
    con.close()
    return got


SETS = [
    "@x = concat('a', @@time_zone = '+09:00', ', names latin1'), @`names` = 2",
    'global sort_buffer_size = @@global.sort_buffer_size, character_set_results = @@global.character_set_results, time_zone = @@global.time_zone',
    "@@global.time_zone = @@global.time_zone, time_zone = '+01:00'",
    "global sort_buffer_size = @@global.sort_buffer_size, session time_zone := '+02:00', names latin1",
    'global sort_buffer_size = @@global.sort_buffer_size, names utf8mb4, @@global.time_zone = @@global.time_zone',
    "@@session.time_zone = '+03:00', @@character_set_results := latin1",
    'character_set_results = default',
    "names utf8mb4, time_zone = ('+04:00')",
    "`time_zone` = '+05:00', character_set_connection = latin1, character_set_client = utf8",
    'character_set_client = utf8mb4, collation_connection = utf8mb4_bin, time_zone = default',
]


@step
def sets():
    """What each of them sets, as the server has it."""
    con = connect(autocommit=True, **({'client_flag': CLIENT.MULTI_STATEMENTS} if is_pure else {}), init_command="set time_zone = '+05:30'; set time_zone = '+06:30'")
    cur, got = con.cursor(), []
    ask = 'select @@character_set_client, @@character_set_connection, @@character_set_results, @@time_zone'
    for text in (None, *SETS):
        cur.execute(f'set {text}' if text else 'select 1')
        cur.execute(ask)  # what it has set
        got.append(cur.fetchall())
    cur.execute("prepare x from 'set character_set_results = latin1, character_set_connection = latin1'")
    for text in ('execute x', 'set character_set_client = utf8mb4'):
        cur.execute(text)
    cur.execute(ask)  # behind a prepared text
    got.append(cur.fetchall())
    for text in ('create database names', 'set names utf8mb4', 'use names'):
        cur.execute(text)
    cur.execute(ask)  # in a database called names
    got.append(cur.fetchall())
    for text in ('use app', 'drop database names'):
        cur.execute(text)
    cur.execute('create temporary table letters (name varchar(20)) character set utf8mb4')
    cur.execute('set charset utf8mb4')
    cur.executemany('insert into letters values (%s)', [('ş',), ('ğ',)])  # all letters arrive
    cur.execute('set names utf8mb4, character_set_connection = latin1')
    cur.executemany('insert into letters values (%s)', [('ş',), ('ğ',)])  # letters get lost
    con.executemany_fallback = 'multi'
    cur.executemany('update letters set name = %s where name = %s', [('ı', 'a'), ('ğ', 'b')])  # letters perhaps get lost
    cur.execute("set sql_mode = '', names utf8")
    cur.execute('insert into letters values (%s), (%s)', ('ş', 'x' * 100_001))  # a letter and a long text
    cur.execute('insert into letters values (%s), (%s)', ('\U0001f600', 'x' * 100_001))  # a sign and a long text
    cur.execute('insert into letters values (%(sign)s), (%(long)s)', {'sign': '\U0001f600', 'long': 'x' * 100_001})  # a sign under a name
    cur.execute("insert into letters values ('\U0001f600')")  # a sign in the text
    cur.execute('select name from letters')
    got.append(cur.fetchall())
    con.close()
    return got


@step
def settings():
    con = connect(autocommit=True, init_command="set time_zone = '+05:30'")
    cur, got = con.cursor(), []
    cur.execute('select id from notes limit 1')  # zone of the start
    con.close()
    con = connect(autocommit=True)
    cur = con.cursor()
    cur.execute('select id from notes limit 1')  # as the server
    cur.execute('set time_zone = %s', ('+03:00',))  # sets the zone
    cur.execute('select id from notes limit 1')  # in a zone
    cur.execute("set session sql_mode = ''")
    cur.execute('select id from notes limit 1')  # in a mode
    con.select_db('other')
    cur.execute('select id from notes')  # other
    cur.execute('use `app`')
    cur.execute('select a.id, b.id from notes a, other.notes b')  # back
    cur.execute('select id from seen limit 1')  # view
    cur.execute('select q.id from (select n as id from notes) q limit 1')  # subquery
    cur.execute('select @@sql_mode, @@time_zone')
    got.append(cur.fetchall())
    con.close()
    con = connect(autocommit=True, charset='latin1', sql_mode='ANSI')
    cur = con.cursor()
    got += cur.execute("select '?'"), cur.fetchall()  # few letters
    con.set_character_set('utf8mb4')
    got += cur.execute("select '?'"), cur.fetchall()  # all letters
    con.close()
    return got


@step
def temporary():
    con = connect(autocommit=True)
    cur = con.cursor()
    cur.execute('select id from notes limit 1')  # before temporary
    cur.execute('create temporary table notes (id int primary key, name text)')  # temporary
    cur.execute("insert into notes values (1, 'own')")  # in temporary
    cur.execute('select id from notes')  # from temporary
    got = cur.fetchall()
    cur.execute('select id from kinds')  # beside temporary
    con.close()
    return got


@step
def reconnected():
    if not is_pure:
        return None
    con = connect(defer_connect=True)
    con.connect()
    con.cursor().execute("insert into notes (name) values ('lost')")  # lost
    con.cursor().execute("set time_zone = '+01:00'")
    con._force_close()
    got = [failure(con.cursor().execute, 'select 1')]  # not connected
    con.ping(reconnect=True)
    got.append(con.cursor().execute('select 2'))  # connected again
    con.close()
    return [*got, failure(con.close)]


seen['warned'] = warned
seen['names'] = [[one.__name__, one.__doc__] for one in (cursors.Cursor.execute, cursors.Cursor.executemany, type(connect()).commit, type(connect()).close)]
print(json.dumps(seen, ensure_ascii=True), flush=True)
if os.environ.get('STAY'):
    kept = connect(autocommit=True)
    kept.cursor().execute('select name from notes where id = %s', (1,))
    sys.stdin.read()
