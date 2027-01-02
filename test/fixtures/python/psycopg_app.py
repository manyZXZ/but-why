"""Uses psycopg 3 in the ways apps do, each step as a request of its own. The test finds the tool's events by the marks in here.
It needs the tables products (id, name, price, stock, details jsonb) and owners (id, name, product_id), and the schema other with a table products."""
import asyncio
import gc
import ipaddress
import json
import os
import sys

import psycopg
from psycopg import sql
from psycopg.rows import class_row, dict_row, scalar_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool, ConnectionPool

from _but_why import asking, context, link, statement

url = os.environ['DATABASE_URL']
seen = {}


def answered(name):
    statement.finish(name)
    link.send({'t': 'response', 'id': name, 'status': 200, 'at': context.tick()})


def request(step):
    """Runs the step as a request with its name, as the part for web servers does it."""
    token = context.enter(step.__name__)
    try:
        seen[step.__name__] = step()
    finally:
        answered(step.__name__)
        context.leave(token)


def failure(step, *args, **kwargs):
    try:
        step(*args, **kwargs)
    except Exception as error:
        return type(error).__name__


class Product:
    def __init__(self, id, name):
        self.id, self.name = id, name


@request
def first():
    with psycopg.connect(url) as con:
        return con.execute('select id, name from products order by id').fetchone()  # first query


con = psycopg.connect(url, autocommit=True)


@request
def ways():
    cur = con.cursor()
    got = [cur.execute('select p.name as title, o.name, p.price * 2 as twice from products p join owners o on o.product_id = p.id where p.id = %s', (1,)).fetchall()]  # join
    got.append(cur.execute('select id from products where name = %(name)s and id = %(id)s and name = %(name)s', {'id': 1, 'name': 'lamp', 'more': 5}).fetchone())  # named
    got.append(cur.execute("select id, '5%%' from products where name like '%%' and id = %s", [1]).fetchone())  # percent
    got.append(cur.execute("select '5%%', id from products where id = 1").fetchone())  # percent as it is
    composed = sql.SQL('select {} from {} where id = {} and stock > {}').format(sql.Identifier('name'), sql.Identifier('products'), sql.Placeholder(), sql.Literal(-5))
    got.append(cur.execute(composed, (1,)).fetchall())  # composed
    composed = sql.SQL('select id from products where id = {} and name = {name}').format(sql.Placeholder('id'), name=sql.Placeholder('name'))
    got.append(cur.execute(composed, {'name': 'lamp', 'id': 1}).fetchall())  # composed with names
    got.append(cur.execute(b'select name from products where id = %s', (2,)).fetchall())  # bytes
    with con.cursor(row_factory=dict_row) as rows:
        got.append(rows.execute('select id, name, name from products where id < 3 order by id').fetchall())  # dict_row
    got.append([vars(one) for one in con.cursor(row_factory=class_row(Product)).execute('select id, name from products where id = 1')])  # class_row
    got.append(con.cursor(row_factory=scalar_row).execute('select name from products where id = 1').fetchone())  # scalar_row
    cur.execute('select id, name from products order by id limit 2')  # the factory changes
    cur.row_factory = dict_row
    got.append(cur.fetchall())
    got.append(psycopg.ClientCursor(con).execute('select name from products where id = %s', (1,)).fetchall())  # client cursor
    got.append(psycopg.ClientCursor(con).execute(sql.SQL('select name from products where id = {}').format(sql.Placeholder()), (1,)).fetchall())  # composed client cursor
    got.append(psycopg.RawCursor(con).execute("select name, $2::text from products where id = $1 and name like '%'", [1, '5%']).fetchall())  # raw cursor
    got.append([row for one in con.cursor().execute('select 1 as a; select name from products where id = 1').results() for row in one.fetchall()])  # two statements
    return got


@request
def writes():
    cur = con.cursor()
    cur.execute('insert into products (id, name, price) values (%s, %s, %s)', (10, 'vase', '12.50'))  # insert
    cur.execute('update products set stock = 5 where id < 3')  # update
    cur.execute('update products set stock = 5 where id = 999')  # update none
    got = cur.execute("insert into products (id, name) values (11, 'bowl') returning id, name").fetchone()  # returning
    con.cursor().execute("insert into products (id, name) values (12, 'cup') returning id")  # unread
    cur.execute('insert into products (id, name, details) values (%s, %s, %s)', (13, 'pot', Jsonb({'code': 'in the json'})))  # json
    cur.execute('select %s::inet, details from products where id = 13', (ipaddress.ip_address('10.0.0.1'),)).fetchone()  # address
    return got


@request
def left():
    cur = con.cursor()
    cur.execute('select id from products order by id').fetchone()  # left
    cur.execute('select id from products order by id').fetchmany(2)  # used again
    with con.cursor() as closed:
        closed.execute('select id from products order by id').fetchone()  # closed
    con.execute('select id from products order by id').fetchone()  # forgotten cursor
    gc.collect()
    seen['held'] = held = con.execute('select id from products order by id')  # held
    held.fetchone()


seen.pop('held').close()


@request
def many():
    cur = con.cursor()
    cur.execute('select * from generate_series(1, 200)').fetchall()  # 200 rows
    cur.execute('select * from generate_series(1, 201)').fetchall()  # 201 rows
    return len([row for row in cur.execute('select * from generate_series(1, 250)')])  # loop of 250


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
    cur.executemany('insert into owners (id) values (%s) returning id', [(920,), (921,)], returning=True)  # returning sets
    got.append([row for _ in cur.results() for row in cur.fetchall()])
    with psycopg.connect(url) as own:
        own.cursor().executemany("insert into owners (id, name) values (%s, 'sets')", [(930,)])  # sets in a transaction
    got.append([id for id, in con.execute('select id from owners where id >= 900 order by id')])
    return got


@request
def transactions():
    with psycopg.connect(url) as own:
        own.execute("insert into owners (name) values ('with')")  # with
    try:
        with psycopg.connect(url) as own:
            own.execute("insert into owners (name) values ('with an error')")  # with an error
            raise ZeroDivisionError
    except ZeroDivisionError:
        pass
    own = psycopg.connect(url)
    own.execute("insert into owners (name) values ('commit')")  # before commit
    own.commit()
    own.execute("insert into owners (name) values ('rollback')")  # before rollback
    own.rollback()
    own.execute("insert into owners (name) values ('broken')")  # before an error
    failure(own.execute, "insert into owners (id, name) values (1, 'again')")
    own.commit()
    own.execute('create temp table late (id int unique deferrable initially deferred, name text)')
    own.commit()
    own.execute("insert into late values (1, 'late'), (1, '')")  # before a commit that fails
    failure(own.commit)  # a commit that fails
    with own.transaction():
        own.execute("insert into owners (name) values ('outer')")  # in transaction
        with own.transaction(savepoint_name='halfway'):
            own.execute("insert into owners (name) values ('inner')")  # in savepoint
        try:
            with own.transaction():
                own.execute("insert into owners (name) values ('lost')")  # in a lost savepoint
                raise ZeroDivisionError
        except ZeroDivisionError:
            pass
    own.execute("insert into owners (name) values ('closed')")  # before close
    own.close()
    con.execute('begin')
    con.execute("insert into owners (name) values ('words')")  # in words
    con.execute('savepoint "Half Way"')
    con.execute('rollback to savepoint "Half Way"')
    con.execute('commit and chain')
    con.execute("insert into owners (name) values ('chained')")  # chained
    con.execute('rollback')
    con.execute("insert into owners (name) values ('alone')")  # alone
    con.execute("begin; insert into owners (name) values ('at once'); commit")  # at once
    own = psycopg.connect(url)
    own.execute("insert into owners (name) values ('unread') returning id")  # unread before commit
    own.commit()
    own.execute("insert into owners (name) values ('killed')")  # killed
    con.execute('select pg_terminate_backend(%s)', (own.info.backend_pid,))
    failure(own.execute, 'select 1')


@request
def pipelines():
    with con.pipeline():
        con.execute('begin')
        got = con.execute("insert into owners (name) values ('not watched') returning name").fetchone()  # in a pipeline
        con.execute('commit')
    con.execute("insert into owners (name) values ('after the pipeline')")  # after the pipeline
    with psycopg.connect(url) as own:
        own.execute("insert into owners (name) values ('before the pipeline')")  # before the pipeline
        with own.pipeline():
            own.execute("insert into owners (name) values ('not watched')")  # in another pipeline
            own.commit()
    return got


class Decrypting(psycopg.adapt.Loader):
    """An app's own. What it gives back never stood in the database."""
    def load(self, data):
        return f'secret of {bytes(data).decode()}'


class Counting(psycopg.adapt.Loader):
    def load(self, data):
        return len(data)


@request
def loaders():
    cur = con.cursor()
    cur.adapters.register_loader('text', Decrypting)
    cur.adapters.register_loader('numeric', Counting)
    cur.adapters.register_loader('varchar', Counting)
    cur.adapters.register_loader('json', psycopg.types.string.TextLoader)
    got = [cur.execute("""select name, price, '{"a": 1}'::json, '"b"'::jsonb, 'c'::char, 'd'::varchar, '\\x6400'::bytea from products where id = 1""").fetchone()]  # loaders
    return [str(got[0][:-1]), got[0][-1].hex()]


@request
def errors():
    got = [failure(con.execute, 'insert into products (id, name) values (%s, %s)', (1, 'again'))]  # same key
    got.append(failure(con.execute, 'selec 1'))  # not SQL
    got.append(failure(con.execute, 'select %s, %s', (1,)))  # too few
    got.append(failure(con.execute, 'select 1; select 1 / 0'))  # second fails
    return got


@request
def paths():
    own = psycopg.connect(url, autocommit=True)
    own.execute('select name from products where id = 1').fetchall()  # before the path
    own.execute('set search_path to other, public')
    own.execute('select name from products where id = 1').fetchall()  # after the path
    own.execute('reset search_path')
    own.execute('select name from products where id = 1').fetchall()  # after the reset
    with own.transaction():
        own.execute("select set_config('search_path', %s, true)", ('other',)).fetchall()  # sets it
        own.execute('select name from products where id = 1').fetchall()  # local path
    own.execute('select name from products where id = 1').fetchall()  # after the local path
    own.close()
    with psycopg.connect(url, options='-c search_path=other') as own:
        own.execute('select name from products where id = 1').fetchall()  # path of the connection


@request
def unwatched():
    own = psycopg.connect(url)
    with own.cursor('by_name') as cur:
        got = cur.execute('select id from products where id < 3 order by id').fetchall()  # server cursor
    got += own.cursor().stream('select id from products where id < 3 order by id')  # stream
    own.rollback()
    with own.cursor().copy('copy owners (name) from stdin') as copy:  # copy
        copy.write_row(('copied',))
    own.execute("insert into owners (name) values ('after copy')")  # after copy
    own.commit()
    own.close()
    return got


db = next(name for name in asking._sources if 'search_path' not in name and '#' not in name)


def ask(text, *params, name=db):
    return asking.answer({'id': '1', 'do': 'ask', 'db': name, 'sql': text, 'params': list(params), 'keep': 300})


@request
def tables():
    count = "select count(*)::text from pg_class where relname = 'made'"
    with psycopg.connect(url) as own:
        own.execute('create table made (id int primary key)')  # create
        own.execute('insert into made values (1)')  # in the new table
        got = [ask(count)]
    got.append(ask(count))
    con.execute('alter table made add name text')  # alter
    return got


@request
def questions():
    lines = "select count(*)::text from pg_stat_activity where application_name = 'but-why'"
    return [ask('select name::text, $2::text, null from products where id = $1::int4', '1', 'şöyle %s'), ask('insert into owners (id) values (999)'), ask('select 1 / 0'), ask('selec'),
            ask("select current_setting('transaction_read_only'), current_setting('statement_timeout')"), con.execute(lines).fetchone()[0], ask('select pg_sleep(5)::text'),
            ask('select repeat($1, 300000)', 'x')['rows'][0][0] == 'x' * 300_000, ask('select 1::text')]


async def in_async():
    """Two requests at the same time, each in a task of its own."""
    async with AsyncConnectionPool(url, min_size=1, max_size=2, open=False) as pool:
        async def one(name, id):
            context.enter(name)
            async with pool.connection() as own:
                cur = await own.execute('select id, name, pg_sleep(0.1)::text from products where id = %s', (id,))  # async
                got = await cur.fetchone()
                async with own.transaction():
                    await own.execute("insert into owners (name) values ('async')")  # async write
                cur = own.cursor()
                await cur.executemany('insert into owners (name) values (%s)', [('async set',)])  # async sets
                async for _ in await cur.execute('select id from products where id < 3 order by id'):  # async loop
                    pass
            answered(name)
            return got[:2]
        return await asyncio.gather(one('async one', 1), one('async two', 2))


with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
    seen['async'] = runner.run(in_async())


@request
def pool():
    with ConnectionPool(url, min_size=1, max_size=1, open=True) as shared:
        with shared.connection() as own:
            own.execute("insert into owners (name) values ('pool')")  # pool
        own = shared.getconn()
        own.execute("insert into owners (name) values ('given back')")  # given back
        shared.putconn(own)
        with shared.connection() as own:
            return own.execute('select name from products where id = 1').fetchone()  # pool again


con.close()
seen['versions'] = [psycopg.__version__, 'psycopg2' in sys.modules]
json.dump(seen, sys.stdout, default=str)
