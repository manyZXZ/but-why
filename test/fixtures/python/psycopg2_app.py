"""Uses psycopg2 in the ways apps do, each step as a request of its own. The test finds the tool's events by the marks in here.
It needs what psycopg_app.py needs."""
import gc
import json
import os
import sys

import psycopg2
import psycopg2.extensions
import psycopg2.extras
import psycopg2.pool
from psycopg2 import sql

from _but_why import asking, context, link, statement

url = os.environ['DATABASE_URL']
seen = {}


def request(step):
    """Runs the step as a request with its name, as the part for web servers does it."""
    token = context.enter(step.__name__)
    try:
        seen[step.__name__] = step()
    finally:
        statement.finish(step.__name__)
        link.send({'t': 'response', 'id': step.__name__, 'status': 200, 'at': context.tick()})
        context.leave(token)


def failure(step, *args, **kwargs):
    try:
        step(*args, **kwargs)
    except Exception as error:
        return type(error).__name__


con = psycopg2.connect(url)
con.autocommit = True


@request
def ways():
    cur, got = con.cursor(), []
    cur.execute('select p.name as title, o.name, p.price * 2 as twice from products p join owners o on o.product_id = p.id where p.id = %s', (1,))  # join
    got.append(cur.fetchall())
    cur.execute('select id from products where name = %(name)s and id = %(id)s and name = %(name)s', {'id': 1, 'name': 'lamp', 'more': 5})  # named
    got.append(cur.fetchone())
    cur.execute("select id, '5%%' from products where name like '%%' and id = %s", [1])  # percent
    got.append(cur.fetchone())
    cur.execute("select '5%%', id from products where id = 1")  # percent as it is
    got.append(cur.fetchone())
    cur.execute(sql.SQL('select {} from {} where id = {}').format(sql.Identifier('name'), sql.Identifier('public', 'products'), sql.Placeholder()), (1,))  # composed
    got.append(cur.fetchall())
    cur.execute(sql.SQL('select name from products where id = {} and name = {}').format(sql.Literal(1), sql.Placeholder()), ('lamp',))  # composed with a value
    got.append(cur.fetchall())
    cur.execute(b'select name from products where id = %s', (2,))  # bytes
    got.append(cur.fetchall())
    cur.execute(query='select id from products where id in %s order by id', vars=((1, 2),))  # in
    got.append([row for row in cur])
    for factory in (psycopg2.extras.RealDictCursor, psycopg2.extras.NamedTupleCursor, psycopg2.extras.DictCursor):
        with con.cursor(cursor_factory=factory) as rows:
            rows.execute('select id, name as id, name from products where id < 3 order by products.id' if factory is not psycopg2.extras.NamedTupleCursor
                         else 'select id, name from products where id < 3 order by id')  # factories
            got.append([rows.fetchone(), *rows.fetchmany(5)])
            rows.execute('select id, name from products where id < 3 order by id')  # factories in a loop
            got.append(list(rows))
    cur.callproc('upper', ['abc'])  # callproc
    got.append(cur.fetchone())
    cur.execute('select 1 as a; select name from products where id = 1')  # two statements
    got.append(cur.fetchall())
    return got


@request
def writes():
    cur = con.cursor()
    cur.execute('insert into products (id, name, price) values (%s, %s, %s)', (10, 'vase', '12.50'))  # insert
    cur.execute('update products set stock = 5 where id < 3')  # update
    cur.execute('update products set stock = 5 where id = 999')  # update none
    cur.execute("insert into products (id, name) values (11, 'bowl') returning id, name")  # returning
    got = cur.fetchone()
    con.cursor().execute("insert into products (id, name) values (12, 'cup') returning id")  # unread
    cur.execute('insert into products (id, name, details) values (%s, %s, %s)', (13, 'pot', psycopg2.extras.Json({'code': 'in the json'})))  # json
    psycopg2.extras.execute_values(cur, 'insert into owners (id, name) values %s', [(40, 'forty'), (41, '4%')])  # execute_values
    psycopg2.extras.execute_batch(cur, 'insert into owners (id, name) values (%s, %s)', [(50, 'fifty'), (51, 'x')])  # execute_batch
    return got


@request
def left():
    cur = con.cursor()
    cur.execute('select id from products order by id')  # left
    cur.fetchone()
    cur.execute('select id from products order by id')  # used again
    cur.fetchmany(2)
    with con.cursor() as closed:
        closed.execute('select id from products order by id')  # closed
        closed.fetchone()
    cur = con.cursor()
    cur.execute('select id from products order by id')  # forgotten cursor
    cur.fetchone()
    del cur
    gc.collect()
    seen['held'] = held = con.cursor()
    held.execute('select id from products order by id')  # held
    held.fetchone()


seen.pop('held').close()


@request
def many():
    cur = con.cursor()
    cur.execute('select * from generate_series(1, 200)')  # 200 rows
    cur.fetchall()
    cur.execute('select * from generate_series(1, 201)')  # 201 rows
    cur.fetchall()
    cur.execute('select * from generate_series(1, 250)')  # loop of 250
    return len([row for row in cur])


@request
def sets():
    cur = con.cursor()
    cur.executemany('insert into owners (id, name) values (%s, %s)', [(20, 'a'), (21, 'b'), [22, 'c']])  # three sets
    one = {}

    def same():
        for id in (30, 31):
            one['id'] = id
            yield one
    cur.executemany('insert into owners (id) values (%(id)s)', same())  # the same dict
    cur.executemany('insert into owners (id) values (%s)', [(id,) for id in range(100, 301)])  # 201 sets
    got = [failure(cur.executemany, 'insert into owners (id) values (%s)', [(900,), (900,), (901,)])]  # wrong set

    def broken():
        yield (910,)
        raise ZeroDivisionError
    got.append(failure(cur.executemany, 'insert into owners (id) values (%s)', broken()))  # wrong generator
    with psycopg2.connect(url) as own:
        own.cursor().executemany("insert into owners (id, name) values (%s, 'sets')", [(930,)])  # sets in a transaction
    cur.execute('select id from owners where id >= 900 order by id')
    got.append([id for id, in cur])
    return got


def run(own, text, *params):
    own.cursor().execute(text, *params)


@request
def transactions():
    own = psycopg2.connect(url)
    with own, own.cursor() as cur:
        cur.execute("insert into owners (name) values ('with')")  # with
    try:
        with own, own.cursor() as cur:
            cur.execute("insert into owners (name) values ('with an error')")  # with an error
            raise ZeroDivisionError
    except ZeroDivisionError:
        pass
    cur = own.cursor()
    cur.execute("insert into owners (name) values ('commit')")  # before commit
    own.commit()
    cur.execute("insert into owners (name) values ('rollback')")  # before rollback
    own.rollback()
    cur.execute("insert into owners (name) values ('broken')")  # before an error
    failure(cur.execute, "insert into owners (id, name) values (1, 'again')")
    own.commit()
    cur.execute('create temp table late (id int unique deferrable initially deferred, name text)')
    own.commit()
    cur.execute("insert into late values (1, 'late'), (1, '')")  # before a commit that fails
    failure(own.commit)  # a commit that fails
    cur.execute("insert into owners (name) values ('outer')")  # in transaction
    cur.execute('savepoint halfway')
    cur.execute("insert into owners (name) values ('inner')")  # in savepoint
    cur.execute('release halfway')
    own.commit()
    cur.execute("insert into owners (name) values ('the setting')")  # before the setting
    own.rollback()
    cur.execute("insert into owners (name) values ('reset')")  # before reset
    own.reset()
    cur.execute("insert into owners (name) values ('closed')")  # before close
    own.close()
    own = psycopg2.connect(url)
    run(own, "insert into owners (name) values ('forgotten')")  # not this line
    del own
    gc.collect()
    cur = con.cursor()
    cur.execute('begin')
    cur.execute("insert into owners (name) values ('words')")  # in words
    cur.execute('savepoint "Half Way"')
    cur.execute('rollback to savepoint "Half Way"')
    cur.execute('commit and chain')
    cur.execute("insert into owners (name) values ('chained')")  # chained
    cur.execute('rollback')
    cur.execute("insert into owners (name) values ('alone')")  # alone
    cur.execute("begin; insert into owners (name) values ('at once'); commit")  # at once
    own = psycopg2.connect(url)
    keeps = own.cursor()
    keeps.execute("insert into owners (name) values ('unread') returning id")  # unread before commit
    own.commit()
    other = own.cursor()
    other.execute("insert into owners (name) values ('killed')")  # killed
    cur.execute('select pg_terminate_backend(%s)', (own.info.backend_pid,))
    failure(other.execute, 'select 1')


@request
def errors():
    cur = con.cursor()
    got = [failure(cur.execute, 'insert into products (id, name) values (%s, %s)', (1, 'again'))]  # same key
    got.append(failure(cur.execute, 'selec 1'))  # not SQL
    got.append(failure(cur.execute, 'select %s, %s', (1,)))  # too few
    got.append(failure(cur.execute, 'select 1; select 1 / 0'))  # second fails
    return got


@request
def paths():
    own = psycopg2.connect(url)
    own.autocommit = True
    cur = own.cursor()
    cur.execute('select name from products where id = 1')  # before the path
    cur.execute('set search_path to other, public')
    cur.execute('select name from products where id = 1')  # after the path
    cur.execute('reset search_path')
    cur.execute('select name from products where id = 1')  # after the reset
    cur.execute('begin')
    cur.execute("select set_config('search_path', %s, true)", ('other',))  # sets it
    cur.execute('select name from products where id = 1')  # local path
    cur.execute('commit')
    cur.execute('select name from products where id = 1')  # after the local path
    own.close()
    with psycopg2.connect(url, options='-c search_path=other') as own, own.cursor() as cur:
        cur.execute('select name from products where id = 1')  # path of the connection


class Money:
    def __init__(self, text):
        self.text = text


psycopg2.extensions.register_adapter(Money, lambda money: psycopg2.extensions.AsIs(money.text))


class OwnCursor(psycopg2.extensions.cursor):
    """An app's own, which adds something to each query."""
    def execute(self, query, vars=None):
        super().execute(f'/* own */ {query}', vars)


@request
def typecasters():
    cur = con.cursor()
    psycopg2.extensions.register_type(psycopg2.extensions.new_type((25,), 'DECRYPTED', lambda text, cur: f'secret of {text}'), cur)
    psycopg2.extensions.register_type(psycopg2.extensions.new_type((1700,), 'COUNTED', lambda text, cur: len(text)), cur)
    psycopg2.extensions.register_type(psycopg2.extensions.new_type((1043,), 'COUNTED_TEXT', lambda text, cur: len(text)), cur)
    cur.execute("""select name, price, '{"a": 1}'::json, '"b"'::jsonb, 'c'::char, 'd'::varchar, '\\x6400'::bytea from products where id = 1""")  # loaders
    *got, data = cur.fetchone()
    return [str(tuple(got)), bytes(data).hex()]


@request
def own_classes():
    own = psycopg2.connect(url, connection_factory=psycopg2.extras.DictConnection)
    cur = own.cursor()
    cur.execute('select id, name from products where id = 1')  # dict connection
    got = [cur.fetchone()['name']]
    cur = own.cursor(cursor_factory=OwnCursor)
    cur.execute('update products set price = %s where id = 2', (Money('7.25'),))  # own cursor
    own.commit()
    made = psycopg2.connect(url, cursor_factory=psycopg2.extras.RealDictCursor)
    cur = made.cursor()
    cur.execute('select price from products where id = 2')  # cursor_factory
    got.append(cur.fetchone()['price'])
    made.close()
    return got


@request
def unwatched():
    own = psycopg2.connect(url)
    with own.cursor('by_name') as cur:
        cur.execute('select id from products where id < 3 order by id')  # server cursor
        got = cur.fetchall()
    own.rollback()
    with own.cursor() as cur:
        cur.copy_expert('copy (select 1) to stdout', sys.stderr)  # copy
        cur.execute("insert into owners (name) values ('after copy')")  # after copy
    own.commit()
    own.close()
    return got


db = next(name for name in asking._sources if '#' not in name)


def ask(text, *params, name=db):
    return asking.answer({'id': '1', 'do': 'ask', 'db': name, 'sql': text, 'params': list(params), 'keep': 300})


@request
def tables():
    count = "select count(*)::text from pg_class where relname = 'made'"
    with psycopg2.connect(url) as own, own.cursor() as cur:
        cur.execute('create table made (id int primary key)')  # create
        cur.execute('insert into made values (1)')  # in the new table
        got = [ask(count)]
    got.append(ask(count))
    con.cursor().execute('alter table made add name text')  # alter
    return got


@request
def questions():
    cur = con.cursor()
    got = [ask('select name::text, $2::text, null from products where id = $1::int4', '1', 'şöyle %s'), ask('insert into owners (id) values (999)'), ask('select 1 / 0'), ask('selec'),
           ask("select current_setting('transaction_read_only'), current_setting('statement_timeout')")]
    cur.execute("select count(*)::text from pg_stat_activity where application_name = 'but-why'")
    return [*got, cur.fetchone()[0], ask('select pg_sleep(5)::text'), ask('select repeat($1, 300000)', 'x')['rows'][0][0] == 'x' * 300_000, ask('select 1::text')]


@request
def pool():
    shared = psycopg2.pool.SimpleConnectionPool(1, 1, url)
    own = shared.getconn()
    with own, own.cursor() as cur:
        cur.execute("insert into owners (name) values ('pool')")  # pool
    shared.putconn(own)
    own = shared.getconn()
    own.cursor().execute("insert into owners (name) values ('given back')")  # given back
    shared.putconn(own)
    cur = shared.getconn().cursor()
    cur.execute('select name from products where id = 1')  # pool again
    got = cur.fetchone()
    shared.closeall()
    return got


con.close()
seen['versions'] = [psycopg2.__version__.split()[0], 'psycopg' in sys.modules]
json.dump(seen, sys.stdout, default=str)
