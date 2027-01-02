"""Uses `sqlite3` in the ways apps do, each step as a request of its own. The test finds the tool's events by the marks in here."""
import gc
import json
import os
import sqlite3
import sys
import time
import traceback
from base64 import b64decode
from datetime import date, datetime, timezone
from decimal import Decimal
from threading import Thread

from _but_why import asking, context, link, statement

folder = os.environ['FOLDER']
file = os.path.join(folder, 'dükkân.db')
seen, kept = {}, []


def request(step):
    """Runs the step as a request with its name, as the part for web servers does it."""
    token = context.enter(step.__name__)
    try:
        seen[step.__name__] = step()
    finally:
        statement.finish(step.__name__)
        link.send({'t': 'response', 'id': step.__name__, 'status': 200, 'at': context.tick()})
        context.leave(token)
        kept.clear()


def failure(step):
    try:
        step()
    except Exception as error:
        return type(error).__name__


@request
def prepare():
    con = sqlite3.connect(file)
    con.execute('create table notes (id integer primary key, name text, n int)')  # create
    con.execute('create table numbers (n integer primary key)')
    con.executemany('insert into numbers values (?)', ((n,) for n in range(1, 251)))
    con.commit()
    con.close()


@request
def ways():
    con = sqlite3.connect(file)
    cur = con.cursor()
    cur.execute('insert into notes (name, n) values (?, ?)', ('ways', 1))  # insert
    con.execute('insert into notes (name, n) values (?, ?), (?, ?)', ['two', 2, 'three', True])  # two rows
    con.execute('insert into notes (id, name) values (1, ?) on conflict do update set n = 1', ('ways',))  # upsert
    got = [con.execute('select id, name from notes where name = ?', ('ways',)).fetchall()]  # fetchall
    got.append(con.execute('select n from notes where name = :name and n = $n', {'n': 1, 'name': 'ways', 'more': 5}).fetchone())  # named
    got.append([row for row in cur.execute('select name from notes order by id')])  # loop
    got.append(cur.execute('select id from notes order by id').fetchmany(2))  # fetchmany
    got.append(cur.execute('insert into notes (name) values (?) returning id, name', ('back',)).fetchone())  # returning
    con.execute('insert into notes (name) values (?) returning id', ('unread',))  # unread
    con.execute('update notes set n = 5 where id < 3')  # update
    con.execute('update notes set n = 5 where id > 99')  # update none
    con.execute('with q as (select 9 as n) insert into notes (n) select n from q')  # with
    con.execute('select count(*) from notes')  # never read
    con.execute('select ?, ?, ?, ?', (date(2026, 1, 2), datetime(2026, 1, 2, 3, 4, 5), b'\x01', 2 ** 60)).fetchall()  # values
    con.commit()
    con.close()
    return got


@request
def left():
    con = sqlite3.connect(file)
    cur = con.execute('select n from numbers')  # left
    kept.append(cur)
    first = cur.fetchone()
    other = con.cursor()
    other.execute('select n from numbers where n > 1')  # used again
    other.fetchmany(3)
    other.execute('select 1')
    other.fetchall()
    other.execute('select n from numbers where n > 2')  # closed
    other.fetchone()
    other.close()
    return first


@request
def many():
    con = sqlite3.connect(file)
    con.execute('select n from numbers where n <= 200').fetchall()  # 200 rows
    con.execute('select n from numbers where n <= 201').fetchall()  # 201 rows
    count = sum(1 for _ in con.execute('select n from numbers'))  # loop of 250
    con.row_factory = sqlite3.Row
    names = {tuple(row.keys()) for row in con.execute('select n as x from numbers').fetchall()}  # Row of 250
    return count, [list(one) for one in names]


@request
def sets():
    con = sqlite3.connect(file)
    con.executemany('insert into notes (name, n) values (?, ?)', [('a', 1), ('b', 2), ('c', True)])  # three sets
    one = {}

    def same():
        for n in range(3):
            one['n'] = n
            yield one
    con.cursor().executemany('insert into notes (n) values (:n)', same())  # the same dict
    con.executemany('insert into notes (n) values (?)', ((n,) for n in range(201)))  # 201 sets
    wrong = failure(lambda: con.executemany('insert into notes (id, n) values (?, ?)', iter([(900, 1), (900, 2), (901, 3)])))  # wrong set
    own = failure(lambda: con.executemany('insert into notes (n) values (?)', ((1 // (1 - n),) for n in range(3))))  # wrong generator
    con.executemany('update notes set n = ? where id = ?', [(7, 900), (8, 1)])  # two found
    con.executemany('update notes set n = ? where id = ?', [(7, 900), (8, -1)])  # one found
    con.executemany('update notes set n = ? where id > ?', [(7, 0), (8, -1)])  # all found twice
    con.executemany('update notes set n = ? where id = ?', [(7, 900)])  # one set
    con.commit()
    con.close()
    return wrong, own


@request
def slow_to_fetch():
    con = sqlite3.connect(file)
    con.execute('create table late (id integer primary key, n int)')
    con.execute('insert into late values (1, 50), (2, 50)')  # before it
    read = con.execute('select id, n from late where id = 1')  # taken late
    several = con.execute('select id, n from late where id < 3 order by id')  # several taken late
    one_by_one = con.execute('select id, n from late where id < 3 order by id')  # taken one by one
    back = con.execute('insert into late values (3, 1), (4, 1) returning id')  # returned late
    con.execute('update late set n = n + 40 where id < 3')  # in between
    rows = [read.fetchall(), several.fetchall(), [one_by_one.fetchone(), one_by_one.fetchone()], back.fetchall()]
    for id, n in con.execute('select id, n from late order by id'):  # a loop that writes
        con.execute('update late set n = ? where id = ?', (n + 7, id))  # in the loop
    con.commit()
    closed = con.execute('select n from late order by id')  # closed before the fetch
    con.close()
    return rows, failure(closed.fetchall)


def in_with(con):
    with con:
        con.execute("insert into notes (name) values ('with an error')")  # with an error
        raise KeyError('of the app')


@request
def transactions():
    con = sqlite3.connect(file)
    with con:
        con.execute("insert into notes (name) values ('with')")  # with con
    failed = failure(lambda: in_with(con))
    con.execute("insert into notes (name) values ('commit')")  # before commit
    con.commit()
    con.commit()
    con.execute("insert into notes (name) values ('rollback')")  # before rollback
    con.rollback()
    con.execute("insert into notes (name) values ('script')")  # before script
    con.executescript("insert into notes (name) values ('in script'); select 1")  # script
    con.executescript("begin; insert into notes (name) values ('own'); commit")  # script with its own
    con.isolation_level = None
    con.execute("insert into notes (name) values ('alone')")  # alone
    con.execute('BEGIN IMMEDIATE')
    con.execute("insert into notes (name) values ('one')")  # in begin
    con.execute('SAVEPOINT "Halfway"')
    con.execute("insert into notes (name) values ('two')")  # in savepoint
    con.execute('rollback to halfway')
    con.execute('release savepoint [halfway]')
    con.execute('COMMIT')
    con.execute('savepoint outer_one')
    con.execute("insert into notes (name) values ('three')")  # in a savepoint alone
    con.execute('release outer_one')
    con.isolation_level = ''
    con.execute("insert into notes (name) values ('setting')")  # before the setting
    con.isolation_level = None
    con.execute('begin')
    failure(lambda: con.execute("insert or rollback into notes (id, name) values (1, 'taken back')"))  # rolls back
    con.isolation_level = 'DEFERRED'
    con.execute("insert into notes (name) values ('closed')")  # before close
    con.close()
    con = sqlite3.connect(file)
    con.execute("insert into notes (name) values ('forgotten')")  # forgotten
    del con
    gc.collect()
    return failed


if sys.version_info >= (3, 12):
    @request
    def autocommit():
        con = sqlite3.connect(file, autocommit=False)
        con.execute("insert into notes (name) values ('first')")  # without autocommit
        con.commit()
        con.execute("insert into notes (name) values ('second')")  # without autocommit again
        con.rollback()
        con.execute("insert into notes (name) values ('third')")  # until autocommit
        con.autocommit = True
        con.execute("insert into notes (name) values ('fourth')")  # with autocommit
        con.close()
        con = sqlite3.connect(file, autocommit=False)
        failure(lambda: con.executescript("insert into notes (id) values (950); insert or rollback into notes (id) values (950)"))  # script without autocommit
        got = con.execute('select count(*) from notes where id = 950').fetchone()
        # SQLite has thrown it out of its transaction: nothing is open now, although it has no `autocommit`.
        failure(lambda: con.executescript("insert into notes (id) values (951); insert or rollback into notes (id) values (951)"))  # script outside of it
        con.close()
        con = sqlite3.connect(file)
        got += con.execute('select count(*) from notes where id = 951').fetchone()
        con.close()
        return got

    @request
    def saved_by_a_script():
        con = sqlite3.connect(file, autocommit=False)
        con.execute("insert into notes (id, name) values (960, 'open')")  # open before a script
        failure(lambda: con.executescript("commit; insert into notes (id) values (961); insert or rollback into notes (id) values (961)"))  # script that saves it
        con.execute('select 1')  # after such a script
        con.close()
        con = sqlite3.connect(file)
        got = [con.execute('select count(*) from notes where id = ?', (id,)).fetchone()[0] for id in (960, 961)]
        got.append(int(con.in_transaction))
        con.close()
        return got

    @request
    def ended_by_a_script():
        con = sqlite3.connect(file, autocommit=False)
        con.execute("insert into notes (id) values (970)")  # taken back by a script
        failure(lambda: con.executescript("rollback; begin; insert into notes (id) values (971); select * from nowhere"))  # script that takes it back
        con.execute("insert into notes (id) values (972)")  # saved by a script
        con.commit()
        con.execute("insert into notes (id) values (973)")  # saved by the next one
        failure(lambda: con.executescript("commit; begin; insert into notes (id) values (974); select * from nowhere"))  # script that begins again
        con.execute("insert into notes (id) values (975)")  # after that script
        con.rollback()
        con.execute("insert into notes (id) values (976)")  # before a script that stops
        failure(lambda: con.executescript("insert into notes (id) values (977); select * from nowhere; commit; select 1"))  # script that stops
        con.rollback()
        con.execute("insert into notes (id) values (978)")  # before a good script
        con.executescript("rollback; begin; insert into notes (id) values (979)")  # good script
        con.commit()
        con.execute("insert into notes (id) values (980)")  # saved with a trigger
        failure(lambda: con.executescript("create trigger some after delete on notes begin select 1; select case when 1 then 2 end; end; commit; select * from nowhere"))  # script with a trigger
        con.close()
        con = sqlite3.connect(file, autocommit=True)
        con.execute('drop trigger some')
        con.execute('savepoint one')
        con.execute("insert into notes (id) values (981)")  # saved by a release
        failure(lambda: con.executescript("/* saves it */ release one; select * from nowhere"))  # script that releases it
        con.execute('savepoint one')
        con.execute("insert into notes (id) values (982)")  # released by a good script
        con.executescript("/* saves it */ release one; begin; insert into notes (id) values (983); rollback")  # good script that releases it
        con.execute('savepoint one')
        con.execute("insert into notes (id) values (984)")  # released before a savepoint
        con.executescript("/* saves it */ release one; savepoint two; insert into notes (id) values (985)")  # script that begins with a savepoint
        con.execute('rollback')
        con.close()
        con = sqlite3.connect(file, autocommit=False)
        con.execute("insert into notes (id) values (986)")  # before a savepoint
        failure(lambda: con.executescript("/* goes back */ savepoint one; insert into notes (id) values (987); rollback to one; select * from nowhere"))  # script that goes back
        con.commit()
        con.close()
        con = sqlite3.connect(file, autocommit=True)
        con.execute('begin')
        con.execute("insert into notes (id) values (988)")  # before a script that cannot begin
        failure(lambda: con.executescript("begin; insert into notes (id) values (989); commit; begin; commit"))  # script that cannot begin
        con.execute('commit')
        con.close()
        con = sqlite3.connect(file)
        got = [id for id, in con.execute('select id from notes where id between 970 and 989 order by id')]
        con.close()
        return got


@request
def scripts():
    con = sqlite3.connect(file, isolation_level=None)
    con.executescript("insert into notes (id) values (990); begin; insert into notes (id) values (991)")  # script that begins in its middle
    con.execute("insert into notes (id) values (992)")  # after such a begin
    con.rollback()
    failure(lambda: con.executescript("insert into notes (id) values (993); begin; insert into notes (id) values (994); select * from nowhere"))  # the same with an error
    con.rollback()
    con.executescript("begin; insert into notes (id) values (995); rollback; insert into notes (id) values (996)")  # script taken back in part
    con.executescript("insert into notes (id) values (997); begin; insert into notes (id) values (998); commit")  # script saved on two ways
    con.executescript("begin; insert into notes (id) values (999); rollback")  # script that is for nothing
    con.executescript("create trigger another after delete on notes begin select 1; select 2; end; insert into notes (id) values (1000)")  # good script with a trigger
    failure(lambda: con.executescript("begin; insert into notes (id) values (1001); insert or rollback into notes (id) values (990); commit; insert into notes (id) values (1002)"))  # script that SQLite takes back
    failure(lambda: con.executescript("begin; commit; begin; insert into notes (id) values (1003); insert or rollback into notes (id) values (990)"))  # script that begins with nothing
    failure(lambda: con.executescript("begin; insert into notes (id) values (1004); begin; insert into notes (id) values (1005); commit; begin; commit"))  # script that begins twice
    con.rollback()
    failure(lambda: con.executescript("pragma foreign_keys = off; select 1; begin; insert into notes (id) values (1006); select * from nowhere; commit"))  # dump with an error
    con.rollback()
    failure(lambda: con.executescript("pragma foreign_keys = off; begin; insert into notes (id) values (1007); commit; select * from nowhere"))  # dump with an error at its end
    got = [id for id, in con.execute('select id from notes where id between 990 and 1009 order by id')]
    con.close()
    return got


@request
def errors():
    con = sqlite3.connect(file)
    names = [failure(lambda: con.execute('insert into notes (id) values (?)', (1,))),  # same key
             failure(lambda: con.execute('selec 1')),  # not SQL
             failure(lambda: con.execute('select ?', (object(),))),  # no value of SQLite
             failure(lambda: con.executescript('insert into notes (name) values (1); select * from nowhere'))]  # wrong script
    con.create_function('fails', 1, lambda n: 1 // (3 - n))
    names.append(failure(lambda: con.execute('select fails(n) from numbers').fetchall()))  # fails later
    try:
        con.execute('selec 2')
    except sqlite3.Error as error:
        seen['frames'] = [one.filename for one in traceback.extract_tb(error.__traceback__)]
    con.close()
    names.append(failure(lambda: con.execute('select 1')))
    return names


@request
def temporary():
    con, other = sqlite3.connect(file), sqlite3.connect(file)
    con.execute('select name from notes').fetchone()  # before temp
    con.execute('create temp table notes (id integer primary key, name text)')
    con.execute('select name from notes').fetchone()  # after temp
    con.execute('select n from numbers').fetchone()  # another table
    other.execute('select name from notes').fetchone()  # other connection
    con.execute('create table if not exists temp."Shown" (id)')
    con.execute('select id from shown').fetchone()  # after temp in quotes


@request
def converted():
    sqlite3.register_converter('price', lambda text: text.decode().upper())
    sqlite3.register_adapter(Decimal, lambda value: f'{value} TL')
    con = sqlite3.connect(file, detect_types=sqlite3.PARSE_DECLTYPES | sqlite3.PARSE_COLNAMES)
    con.execute('create table goods (id integer primary key, price price, name text, day date)')
    con.execute('insert into goods (price, name, day) values (?, ?, ?)', (Decimal('1.50'), 'x', date(2026, 1, 2)))  # adapted
    con.executemany('insert into goods (price, name) values (?, ?)', [(Decimal('2.50'), 'y')])  # adapted set
    got = con.execute('select id, price, name, day from goods').fetchall()  # converted
    got.append(con.execute('select price from goods').fetchone())  # converted alone
    con.text_factory = lambda text: text.decode().title()
    got.append(con.execute('select id, name from goods').fetchone())  # own texts
    con.commit()
    return repr(got)


class Thing:
    def __init__(self, raw):
        self.raw = raw


def refuse(raw):
    if raw == b'2':
        raise ValueError('not this one')
    return raw.decode()


@request
def converters():
    for name, own in {
        'number': int, 'cents': lambda raw: Decimal(raw.decode()) / 100, 'real': float, 'exact': lambda raw: Decimal(raw.decode()), 'yes': b'Y'.__eq__, 'nothing': lambda raw: None,
        'day': lambda raw: datetime.strptime(raw.decode(), '%d.%m.%Y').date(), 'unix': lambda raw: datetime.fromtimestamp(int(raw), timezone.utc),
        'text': bytes.decode, 'small': lambda raw: raw.decode().lower(), 'raw': bytes, 'thing': Thing, 'refuse': refuse,
        'sealed': lambda raw: b64decode(raw).decode(), 'sealed_raw': b64decode, 'sealed_number': lambda raw: int(b64decode(raw)), 'sealed_day': lambda raw: date.fromisoformat(b64decode(raw).decode()),
    }.items():
        sqlite3.register_converter(name, own)
    con = sqlite3.connect(file, detect_types=sqlite3.PARSE_COLNAMES)
    got = [con.execute('select 1 as plain, 1 as "a [number]", 150 as "b [cents]", 1e100 as "c [real]", \'1.50\' as "d [exact]", null as "e [number]"').fetchone()]  # numbers
    got.append(con.execute('select \'02.01.2026\' as "a [day]", 1767323045 as "b [unix]"').fetchone())  # days
    got.append(con.execute('select \'Tea\' as "a [text]", \'Tea\' as "b [small]", \'Tea\' as "c [raw]"').fetchone())  # texts
    got.append(con.execute('select \'Y\' as "a [yes]", \'x\' as "b [nothing]"').fetchone())  # no number there
    con.execute('select \'x\' as "a [thing]"').fetchone()  # thing
    got.append(con.execute('select \'aHVudGVyMg==\' as "a [sealed]", \'NDgyMQ==\' as "b [sealed_number]", \'MTk5MC0wNS0wMQ==\' as "c [sealed_day]", \'YWJj\' as "d [sealed_raw]"').fetchone())  # sealed
    got.append(con.execute('select \'a\' as plain, \'YQ==\' as "a [sealed]", 2 as other, 2 as "b [number]"').fetchone())  # the same object
    cur = con.execute('select n, n as "a [refuse]" from numbers order by n limit 3')  # refused
    got.append([cur.fetchone(), failure(cur.fetchone)])
    con.row_factory = sqlite3.Row
    got.append(dict(con.execute('select 1 as "a [number]", \'aHVudGVyMg==\' as "b [sealed]"').fetchone()))  # in a Row
    return repr(got)


@request
def database():
    con = sqlite3.connect(f'file:{os.path.join(folder, "b.db").replace(os.sep, "/")}', uri=True, isolation_level=None)
    con.execute('create table t (id integer primary key, n)')  # table of b
    con.execute('insert into t values (1, 1)')
    con.execute('begin')
    con.execute('alter table t add m')  # in a transaction
    con.execute('update t set n = 2')
    db = next(name for name in asking._sources if ':b.db:' in name)
    endless = 'with recursive a(n) as (select 1 union all select n + 1 from a) select count(*) from a'
    answers = [asking.answer({'id': '1', 'do': 'ask', 'db': db, 'sql': sql, 'params': params, 'keep': 0})
               for sql, params in (('select id, n from t where id = ?', ['1']), ('delete from t', []), ('select * from t2', []), (endless, []))]
    con.execute('commit')
    con.close()
    os.replace(os.path.join(folder, 'b.db'), os.path.join(folder, 'away.db'))             # not removed: Linux would give its inode to the next file
    con = sqlite3.connect(os.path.join(folder, 'b.db'))
    con.execute('create table u (id)')  # table of another b
    con.close()
    return answers


@request
def memory():
    for name in (':memory:', ''):
        con = sqlite3.connect(name)
        con.execute('create table t (id)')
        con.execute('select * from t').fetchall()


@request
def another_driver():
    session = statement.Session('another')
    statement.begun(session)
    one = statement.Statement(session, 'select id, 1 from t where n = %s', (2,), (None, None))
    one.fields(['id', '?'], [{'tableId': 7, 'columnId': 1}, None])
    one.row((5, 1))
    for _ in range(2):
        one.done(1)
    one.failed('no', 'it is done')
    statement.ended(session, 'commit')
    statement.ended(session, 'rollback')


@request
def taken_back():
    con = sqlite3.connect(os.path.join(folder, 'e.db'))
    con.execute('create table r (id integer primary key, n text)')
    con.execute("create trigger no before insert on r when new.n = 'bad' begin select raise(rollback, 'no'); end")
    con.commit()
    failure(lambda: con.executemany('insert or rollback into r values (?, ?)', [(1, 'a'), (2, 'b'), (1, 'c')]))  # sets taken back
    failure(lambda: con.executemany('insert into r values (?, ?)', [(1, 'a'), (2, 'b'), (3, 'bad')]))  # sets taken back by a trigger
    con.isolation_level = None
    failure(lambda: con.executescript("begin; insert into r values (5, 'x'); insert or rollback into r values (5, 'y'); commit"))  # script taken back
    failure(lambda: con.executemany('insert or rollback into r values (?, ?)', [(7, 'a'), (7, 'b')]))  # sets saved one by one
    failure(lambda: con.executescript("begin; insert into r values (8, 'x'); commit; insert into r values (8, 'y')"))  # script saved in part
    failure(lambda: con.executescript("begin; insert into r values (9, 'x'); commit; commit"))  # script saved and ended twice
    failure(lambda: con.executescript("begin; insert into r values (10, 'x'); commit; begin; insert or rollback into r values (10, 'y'); commit"))  # script saved and begun again
    failure(lambda: con.executescript("begin; insert into r values (11, 'x'); rollback; begin; insert into r values (11, 'x'); insert or rollback into r values (11, 'y')"))  # script with a rollback
    failure(lambda: con.executescript("-- again\ncommit"))  # script with nothing to end
    con.isolation_level = ''

    def sets():
        yield 12, 'a'
        con.commit()
        yield 13, 'b'
        yield 12, 'c'
    failure(lambda: con.executemany('insert into r values (?, ?)', sets()))  # sets saved on the way
    return [id for id, in con.execute('select id from r order by id')]


@request
def deaf_cursor():
    asked = []

    class Deaf(sqlite3.Cursor):
        def __getattr__(self, name):
            asked.append(name)
            raise KeyError(name)

        def __setattr__(self, name, value):
            asked.append(name)
            raise KeyError(name)
    cur = sqlite3.connect(file).cursor(Deaf)
    try:
        return [cur.execute('select 1, 2').fetchone(), cur.fetchone(), cur.execute('select 3').fetchall(), asked]  # a cursor of the app
    except KeyError as error:
        return repr(error)


@request
def results():
    con = sqlite3.connect(os.path.join(folder, 'f.db'), detect_types=sqlite3.PARSE_DECLTYPES)
    con.execute('create table s (id integer primary key, name text, at timestamp)')
    con.executemany('insert into s values (?, ?, ?)', [(n, f'name {n}', '2026-01-02 03:04:05.123') for n in range(5)])
    con.commit()
    got = []
    for id, name in con.execute('with q as (select id, name from s) select * from q where id > 1'):  # with and select
        con.execute('update s set name = ? where id = ?', ('new ' + name, id))
        con.commit()
        got.append(id)
    got.append(str(con.execute('select at from s where id = 1').fetchone()[0]))  # by the library
    cur = con.execute("select 'sealed'")  # texts later
    con.text_factory = lambda text: 'hunter2'
    got.append(cur.fetchone())
    con.text_factory = str
    cur = con.execute('select id from s order by id')  # two at once
    cur.row_factory = lambda at, row: (row, at.fetchone()) if row[0] % 2 == 0 else row
    got.append(cur.fetchone())
    got.append(cur.fetchall())
    con.close()
    return got


class Sealed:
    def __conform__(self, protocol):
        raise ValueError('wrong password hunter2')


@request
def own_error():
    return failure(lambda: sqlite3.connect(file).execute('select ?', (Sealed(),)))  # an error of the app


@request
def large_script():
    con = sqlite3.connect(os.path.join(folder, 'g.db'))
    con.execute('create table w (a, b, c)')
    text = 'insert into w (a, b, c) values ' + ', '.join(f"('name {n}', 'text {n}', 'c')" for n in range(33_000))
    at = time.perf_counter()
    con.executescript(text)
    return [len(text), time.perf_counter() - at]


@request
def forgotten_database():
    con = sqlite3.connect(os.path.join(folder, 'h.db'))
    con.execute('select 1').fetchall()  # before it was forgotten
    for n in range(asking.DATABASES):
        asking.offer(f'another {n}', {}, None, None)
    con.execute('select 2').fetchall()  # after it was forgotten


@request
def another_thread():
    session, send, got = statement.Session('threads'), statement.send, []
    statement.begun(session)

    def send_and_finish(event):
        send(event)
        for one in ones:
            thread = Thread(target=one.done, args=(None,))
            thread.start()
            thread.join()
    for n, step in enumerate((lambda: statement.finish('another_thread'), lambda: statement.ended(session, 'commit'))):
        ones = [statement.Statement(session, f'update t set n = {n} returning {at}', (), (None, None)) for at in range(2)]
        for one in ones:
            one.fields(['n'], None)
        statement.send = send_and_finish
        got.append(failure(step))
        statement.send = send
        ones.clear()
    return got


if sys.platform != 'win32':
    @request
    def replaced():
        con = sqlite3.connect(os.path.join(folder, 'c.db'))
        con.execute('create table t (id)')
        con.execute('select 1').fetchall()  # not replaced yet
        sqlite3.connect(os.path.join(folder, 'd.db')).execute('create table t (id)')
        os.replace(os.path.join(folder, 'd.db'), os.path.join(folder, 'c.db'))
        con.execute('select 2').fetchall()  # replaced


@request
def old():
    sqlite3.sqlite_version, sqlite3.sqlite_version_info = '3.36.0', (3, 36, 0)
    con = sqlite3.connect(file)
    con.execute('select 1').fetchall()  # old
    con.close()


print(json.dumps(seen))
