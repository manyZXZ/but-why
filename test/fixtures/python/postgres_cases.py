"""Things an app does that are rare or go wrong, one of them in each run: DRIVER says with which library, CASE which one. It prints what the app saw.
It needs the tables products and owners (id, name)."""
import enum
import gc
import json
import os
import sys
import threading
import time
import weakref
from datetime import date, datetime
from decimal import Decimal
from uuid import UUID

from _but_why import asking, guard, psycopg3

name, url = os.environ['DRIVER'], os.environ['DATABASE_URL']
driver, is_three = __import__(name), name == 'psycopg'
WRITE = "insert into owners (name) values ('{}')"


def connect(**options):
    con = driver.connect(url, **options)
    con.autocommit = True
    return con


def attempt(step, *args):
    try:
        return step(*args)
    except Exception as error:
        return f'{type(error).__name__}: {error}'


# What becomes of a write. The last word of each name says it, and the write has the name as its value.
TEXTS = {
    'body back': ['begin', WRITE, 'create function two() returns void begin atomic insert into owners (id) values (71); insert into owners (id) values (72); end', 'rollback'],
    'case back': ['begin', WRITE, 'create function three() returns int begin atomic select case when true then 1 end; select 2; end', 'rollback'],
    'quoted back': ['begin', WRITE, r"select E'it\'s; commit; '", 'rollback'],
    'nested back': ['begin', WRITE, '/* a /* b */ ; commit; */ select 1', 'rollback'],
    'hidden back': ['begin', WRITE, 'rollback /* to */ work', 'select 1'],
    'failed text saved': ['begin', WRITE, 'commit; begin; select 1 / 0', 'rollback'],
    'refused text saved': ['begin', WRITE, 'commit; begin; copy products to stdout', 'rollback'],                # it is the library that fails here, after all has run
    'end saved': ['begin', WRITE, 'end transaction'],
    'abort back': ['begin', WRITE, 'abort'],
    'prepared saved': ['begin', WRITE, "prepare transaction 'text'", "commit prepared 'text'"],
    'no chain saved': ['begin', WRITE, 'COMMIT AND NO CHAIN'],
    'chained back': ['begin', 'select 1', 'commit and chain', WRITE, 'rollback'],
    'undone back': ['begin', f'savepoint a; {WRITE}', 'rollback to a', 'commit'],
    'kept saved': ['begin', f'savepoint a; {WRITE}', 'release a', 'commit'],
    'broken back': ['begin', WRITE, 'select 1 / 0', 'commit'],
    'broken text back': ['begin', WRITE, 'select 1 / 0', 'commit; select 1'],
    'healed saved': ['begin', WRITE, 'savepoint a', 'select 1 / 0', 'rollback to a; commit'],
    'at once back': [f'begin; {WRITE}; rollback'],
    'no begin back': [f'{WRITE}; rollback'],
    'after saved': ['begin', f'rollback; {WRITE}'],
    'joined saved': [f'{WRITE}; begin', 'commit'],
    'joined back': [f'{WRITE}; begin', 'rollback'],
    'after both saved': ['begin', f'rollback; begin; {WRITE}', 'commit'],
    'other letters back': ['begin', 'savepoint é', WRITE, 'savepoint É', 'rollback to é', 'commit'],         # Postgres makes only A to Z small
    'long saved': ['begin', f'savepoint {"x" * 63}1', WRITE, f'savepoint {"x" * 63}2', f'rollback to {"x" * 63}1', 'commit'],        # and keeps 63 bytes, so both have one name
    'quoted name back': ['begin', 'savepoint "A b"', WRITE, 'savepoint "a b"', 'rollback to "A b"', 'commit'],
    'escaped saved': ['begin', 'savepoint a', WRITE, r'savepoint U&"\0061"', 'rollback to a', 'commit'],
    'commented saved': ['begin', 'savepoint a', WRITE, 'savepoint a--b', 'rollback to a', 'commit'],
    'commented way saved': ['begin', WRITE, 'savepoint a', 'rollback --b\n to a', 'commit'],
    'older back': ['begin', 'savepoint a', 'savepoint U&"b"', WRITE, 'rollback to a', 'commit'],
    'older twice back': ['begin', 'savepoint a', 'savepoint U&"b"', 'rollback to a', WRITE, 'rollback to a', 'commit'],
    'mixed saved': [f'begin; insert into owners (id) values (73); rollback; {WRITE}'],
    'failed late saved': ['begin', f'{WRITE}; commit; select 1 / 0'],
}


class Code(str):
    """The app puts it into the text just as it is."""


# With a cursor that puts the values into the text itself. One that ends its quotes or its comment is more than a value.
FILLED = {
    'numbered back': ['begin', ('savepoint s%s', 1), WRITE, ('savepoint s%s', 2), ('rollback to s%s', 1), 'commit'],
    'name in quotes back': ['begin', ('savepoint "%s"', 'a'), WRITE, ('savepoint "%s"', 'b'), ('rollback to savepoint "%s"', 'a'), 'commit'],
    'part of a name back': ['begin', ('savepoint "s_%s"', 1), WRITE, ('savepoint "s_%s"', 2), ('rollback to "s_%s"', 1), 'commit'],
    'percent back': ['begin', ('savepoint "50%%"',), WRITE, ('rollback to "50%%"',), 'commit'],
    'quotes end back': ['begin', WRITE, ("select '%s'", '; rollback; begin; select '), 'commit'],
    'quotes end saved': ['begin', WRITE, ("select '%s'", '; commit; begin; select '), 'rollback'],
    'dollars end back': ['begin', WRITE, ('select $$%s$$', '$$; rollback; begin; select $$'), 'commit'],
    'comment ends back': ['begin', WRITE, ('select 1 /* /* */ %s */', '*/; rollback; begin; select 1 /*'), 'commit'],
    'line ends back': ['begin', WRITE, ('-- %s\nselect 1', '\nselect 1; rollback; begin; --'), 'commit'],
    'only a value back': ['begin', WRITE, ('select %s /* %% */', '; commit; begin; select '), 'rollback'],
    'code back': ['begin', WRITE, ('%s', Code('rollback; begin')), 'commit'],
    'code in a select saved': ['begin', WRITE, ('select 1 %s', Code('; commit; begin; select 1')), 'rollback'],
}


def filling(con):
    """A cursor that puts the values into the text itself. A `Code` stays as it is."""
    if not is_three:
        driver.extensions.register_adapter(Code, driver.extensions.AsIs)
        return con.cursor()

    class AsItIs(driver.adapt.Dumper):
        def dump(self, obj):
            return obj.encode()
        quote = dump
    con.adapters.register_dumper(Code, AsItIs)
    return driver.ClientCursor(con)


def ends():
    for fate, texts in TEXTS.items():
        con = connect()
        cur = con.cursor()
        for text in texts:
            attempt(cur.execute, text.replace('{}', fate))
        con.close()
    for fate, steps in FILLED.items():
        con = connect()
        cur = filling(con)
        for step in steps:
            cur.execute(step.replace('{}', fate)) if type(step) is str else cur.execute(step[0], step[1:])
        con.close()

    def write(fate, **options):
        con = driver.connect(url, **options)
        con.cursor().execute(WRITE.format(fate))
        return con

    def prepared(fate, name):
        con = driver.connect(url)
        con.tpc_begin(con.xid(1, name, 'b'))
        con.cursor().execute(WRITE.format(fate))
        return con
    con = prepared('two-phase closed saved', 'one')
    con.tpc_prepare()
    con.tpc_commit()
    con.close()
    con = prepared('two-phase dropped saved', 'two')
    con.tpc_prepare()
    con.tpc_commit()
    del con
    con = prepared('one phase saved', 'three')
    con.tpc_commit()
    con.close()
    con = prepared('two-phase back', 'four')
    con.tpc_prepare()
    con.tpc_rollback()
    con.cursor().execute(WRITE.format('after two-phase saved'))
    con.commit()
    con.close()
    con = prepared('two-phase before saved', 'five')
    con.tpc_prepare()
    con.tpc_commit()
    con.tpc_begin(con.xid(1, 'six', 'b'))
    con.cursor().execute(WRITE.format('two-phase again back'))
    con.close()
    con = write('by hand saved')
    con.cursor().execute('commit')
    con.cursor().execute(WRITE.format('after by hand back' if is_three else 'after by hand saved'))       # psycopg2 does not see that a new transaction would have to begin
    con.rollback()
    con.close()
    con = write('closed back')
    con.close()
    con = write('dropped back')
    del con
    con = write('commit saved')
    con.commit()
    con.cursor().execute(WRITE.format('rollback back'))
    con.rollback()
    con.close()
    if is_three:
        con = write('pipeline saved')
        with con.pipeline():
            con.execute('commit')
        con.close()
        con = write('pipeline twice saved')
        with con.pipeline():
            con.execute('commit')
            con.execute('begin')
        con.rollback()
        con.close()
        con = write('pipeline back')
        with con.pipeline():
            con.execute('rollback')
        con.close()
        con = connect()
        for fate, end in (('often back', 'rollback'), ('often and broken back', 'commit')):
            con.execute('begin')
            for _ in range(7):                               # from the sixth time on it is prepared, and after the end psycopg sends a `DEALLOCATE`
                con.execute(WRITE.format(fate))
            if 'broken' in fate:
                attempt(con.execute, 'select 1 / 0')
            con.execute(end)
        con.close()
    else:
        con = connect()
        thread = threading.Thread(target=con.cursor().execute, args=(WRITE.format('beside saved') + ' returning pg_sleep(0.4)',))
        thread.start()
        time.sleep(0.1)
        con.commit()                                         # sends nothing, so it ends nothing of the other thread
        thread.join()
        con.close()
        con = connect()
        con.cursor().execute('begin')
        con.cursor().execute(WRITE.format('not sent back'))
        con.commit()                                         # does nothing here
        con.cursor().execute('rollback')
        con.close()
        con = write('level back')
        con.set_isolation_level(driver.extensions.ISOLATION_LEVEL_AUTOCOMMIT)
        con.cursor().execute(WRITE.format('after level saved'))
        con.close()
        con = write('encoding back')
        con.set_client_encoding('LATIN1')
        con.cursor('its name').execute('select 1')           # begins a new one, and is not watched
        con.cursor().execute(WRITE.format('after encoding saved'))
        con.commit()
        con.close()
    gc.collect()
    cur = connect().cursor()
    cur.execute('select name from owners /* the truth */')
    return [fate for fate, in cur.fetchall()]


def cut_off():
    """The server is gone in the middle of an `executemany`. Gives the names that are in the table."""
    admin = connect()
    for mode in ('autocommit', 'default'):
        con = driver.connect(url)
        con.autocommit, number = mode == 'autocommit', con.info.backend_pid

        def sets():
            yield f'{mode}, first',
            yield f'{mode}, second',
            admin.cursor().execute(f'select pg_terminate_backend({number}, 5000)')
            yield f'{mode}, third',
        attempt(con.cursor().executemany, 'insert into owners (name) values (%s)', sets())
        attempt(con.commit)
        con.close()
    cur = admin.cursor()
    cur.execute("select name from owners where name like '%, %' order by id /* the truth */")
    return [name for name, in cur.fetchall()]


def interrupted():
    """A timeout of the app, which a signal handler raises, or Ctrl+C comes right after Postgres has done what it was told."""
    if is_three:
        from psycopg._connection_base import BaseConnection
        from psycopg._cursor_base import BaseCursor

        def through(owner, step, change, call):
            watched = vars(owner)[step]

            def run(con, text, kind):
                def late(self, *args, **options):
                    yield from watched.__wrapped__(self, *args, **options)
                    raise kind
                setattr(owner, step, change(late))
                try:
                    call(con, text)
                finally:
                    setattr(owner, step, watched)
            return run
        ways = {'cursor': through(BaseCursor, '_execute_gen', psycopg3._execute, lambda con, text: con.cursor().execute(text)),
                'library': through(BaseConnection, '_exec_command', psycopg3._command, lambda con, text: con.wait(con._exec_command(text.encode())))}
    else:
        from _but_why import psycopg2_

        def run(con, text, kind):
            cur = con.cursor()

            def late(*args):
                driver.extensions.cursor.execute(cur, *args)
                raise kind
            psycopg2_._execute(cur, late, (text,), {}, psycopg2_._Asked)
        ways = {'cursor': run}
    count = 0
    for way, run in ways.items():
        for kind in (TimeoutError, KeyboardInterrupt):
            for name, *texts in (['way back, back', 'savepoint a', WRITE, ('rollback to a',), 'commit'], ['second mark, saved', 'savepoint a', WRITE, ('savepoint a',), 'rollback to a', 'commit'],
                                 ['chained, saved', WRITE, ('commit and chain',), 'rollback'], ['commit, saved', WRITE, ('commit',)], ['rollback, back', WRITE, ('rollback',)]):
                con = connect()
                con.cursor().execute('begin')
                for text in texts:
                    if type(text) is str:
                        con.cursor().execute(text.format(f'{way}, {kind.__name__}, {name}'))
                        continue
                    try:
                        run(con, *text, kind)
                    except kind:
                        count += 1
                con.close()
    cur = connect().cursor()
    cur.execute("select name from owners where name like '%, %, %' /* the truth */")
    return [count, [name for name, in cur.fetchall() if not name.endswith('saved')]]


def between():
    """The query of another thread fails right before the COMMIT of psycopg2, after the tool has looked at the connection: Postgres takes everything back."""
    from _but_why import psycopg2_
    own, con = psycopg2_._call_of, driver.connect(url)

    def late(connection, may_end=False, *rest):
        call = own(connection, may_end, *rest)
        if may_end:
            thread = threading.Thread(target=attempt, args=(con.cursor().execute, 'select 1 / 0'))
            thread.start()
            thread.join()
        return call
    con.cursor().execute(WRITE.format('between'))
    psycopg2_._call_of = late
    con.commit()
    psycopg2_._call_of = own
    cur = con.cursor()
    cur.execute("select count(*) from owners where name = 'between'")
    return cur.fetchone()[0]


def race():
    """Two threads with one connection: one writes, the other takes everything back all the time."""
    con, is_over = driver.connect(url), False

    def take_back():
        while not is_over:
            con.rollback()
    thread = threading.Thread(target=take_back)
    thread.start()
    for i in range(600):
        if i % 2:
            attempt(con.cursor().execute, WRITE.format(f'race {i}'))
        else:
            attempt(con.cursor().executemany, 'insert into owners (name) values (%s)', [(f'race {i}',)])
    is_over = True
    thread.join()
    con.rollback()
    cur = con.cursor()
    cur.execute("select count(*) from owners where name like 'race%'")
    return cur.fetchone()[0]


class Key:
    """A parameter that only the app knows how to write."""
    def __conform__(self, protocol):
        raise ValueError('cannot encrypt with key sk-live-geheim')


class OwnError(driver.Error):
    """An error that the app has derived from the one of the driver."""


class Other:
    def __conform__(self, protocol):
        raise OwnError('cannot encrypt with key sk-live-geheim')


def errors():
    con = connect()
    if is_three:
        class KeyDumper(driver.adapt.Dumper):
            def dump(self, obj):
                obj.__conform__(None)
        con.adapters.register_dumper(Key, KeyDumper)
        con.adapters.register_dumper(Other, KeyDumper)
    insert = 'insert into owners (name) values (%s)'
    return [attempt(con.cursor().execute, insert, (Key(),)), attempt(con.cursor().executemany, insert, [('fine',), (Key(),)]), attempt(con.cursor().execute, insert, (Other(),))]


class Level(enum.IntEnum):
    LOW = 1
    HIGH = 3


QUERIES = {'enum': "select 'HIGH'::level", 'cents': 'select 1250::int', 'none': "select ''::varchar, null::varchar", 'zero': 'select null::smallint, 7::smallint',
           'same': 'select 2.50::numeric, 2.55::numeric', 'encrypted': "select 'lamp'::text", 'list': "select '{a,b}'::text[]", 'raw json': """select '{"page": "start"}'::json, '"word"'::json""",
           'native': "select 1, 2.50, 'a', true, null::int, '{1,2}'::int[], '{\"a\": [1]}'::jsonb, '\"b\"'::jsonb, date '2026-05-04', timestamp '2026-05-04 01:02:03', 1.5::float8, 'NaN'::float8, 9007199254740993, "
                     "'çığ', '11111111-2222-3333-4444-555555555555'::uuid, 'NaN'::numeric, 1e30::numeric, repeat('a', 3000)"}


def converters():
    con = connect()
    cur = con.cursor()
    cur.execute("drop type if exists level; create type level as enum ('LOW', 'HIGH')")
    cur.execute("select 'level'::regtype::oid::int8 /* its number */")
    level, = cur.fetchone()
    if is_three:
        from psycopg.types.enum import EnumInfo, register_enum
        register_enum(EnumInfo.fetch(con, 'level'), con, Level)

        def loader(make):
            class Own(driver.adapt.Loader):
                def load(self, data):
                    return make(bytes(data).decode())
            return Own
        for kind, make in {'int4': lambda text: Decimal(text) / 100, 'varchar': lambda text: text or None, 'numeric': float, 'text': lambda text: f'secret of {text}', 'json': str}.items():
            con.adapters.register_loader(kind, loader(make))
    else:
        import psycopg2.extras
        new, register = driver.extensions.new_type, driver.extensions.register_type
        psycopg2.extras.register_uuid(conn_or_curs=con)
        psycopg2.extras.register_default_json(con, loads=str)
        secret = new((25,), 'SECRET', lambda text, cur: text and f'secret of {text}')
        for own in (new((level,), 'LEVEL', lambda text, cur: text and Level[text]), new((23,), 'CENTS', lambda text, cur: text and Decimal(text) / 100), new((1043,), 'NONE', lambda text, cur: text or None),
                    new((21,), 'ZERO', lambda text, cur: int(text or 0)), new((1700,), 'FLOAT', lambda text, cur: text and float(text)), secret, driver.extensions.new_array_type((1009,), 'SECRETS', secret)):
            register(own, con)
    got = {}
    for what, text in QUERIES.items():
        cur = (connect() if what == 'native' else con).cursor()
        cur.execute(f'{text} /* {what} */')
        got[what] = repr(cur.fetchone())[:200]
    return got


def ordinary():
    """Results that are right but rare. They must not end the tool."""
    got = []
    if is_three:
        con = connect()
        got.append(con.execute("""select '"b"'::jsonb, '{"a": 1}'::jsonb, convert_to('\\xyz', 'UTF8') /* binary */""", binary=True).fetchone())
        con.adapters.register_loader('json', driver.types.string.TextLoader)
        got.append(len(con.execute("select repeat('9', 5000)::json /* long number */").fetchone()[0]))
        got.append(connect(client_encoding='SQL_ASCII').execute(r"select '\xampp\htdocs'::text /* ascii */").fetchone())
        cur = con.cursor()
        con.adapters.register_loader('varchar', driver.types.string.TextLoader)
        cur.adapters.register_loader('varchar', type('Mine', (driver.types.string.TextLoader,), {}))
        cur.execute("select unnest(array['one', 'two', 'three'])::varchar /* scroll */")
        got.append(cur.fetchone())
        cur.scroll(-1)
        got.append(cur.fetchmany(2))
        cur.row_factory = lambda _: lambda values: 1 // 0
        got.append(attempt(cur.fetchone))
        cur.row_factory = driver.rows.tuple_row
        got.append(cur.fetchone())
    con = connect()
    con.close()
    got.append(attempt(con.cursor))
    return repr(got)


class Secret(str):
    """A text that the app encrypts on its way to the database."""


class Safe(str):
    """As `SafeString` of Django: the class of the driver writes it."""


class Setting(str):
    """The app writes it just as it is."""


class Size(str, enum.Enum):
    SMALL = 's'


class Color(str, enum.Enum):
    RED = 'r'


def own_ways():
    """What the app itself writes for the database. Gives what the database got."""
    con, got = connect(), {}

    def send(con, what, value, kind='text'):
        cur = con.cursor()
        cur.execute(f'select %s::{kind}::text /* {what} */', (value,))
        got[what], = cur.fetchone()
    for what, value, kind in (('date', date(2026, 5, 4), 'date'), ('float', 1.5, 'float8'), ('text', 'abc', 'text'), ('subclass', Secret('abc'), 'text'), ('enum', Size.SMALL, 'text'), ('bytes', b'abc', 'bytea')):
        send(con, f'plain {what}', value, kind)
    if is_three:
        from psycopg.types import datetime as dates, enum as enums, json as of_json, string

        class OwnDate(dates.DateDumper):                     # from the manual of psycopg
            def dump(self, obj):
                return b'infinity' if obj == date.max else super().dump(obj)

        class OwnText(string.StrDumper):
            def dump(self, obj):
                return b'enc:' + bytes(super().dump(obj))[::-1]

        class Same(string.StrDumper):
            pass

        class OwnBytes(driver.adapt.Dumper):
            def dump(self, obj):
                return b'enc'

        class OwnJson(of_json.JsonbDumper):
            pass
        con.execute("drop type if exists color; create type color as enum ('RED')")
        enums.register_enum(enums.EnumInfo.fetch(con, 'color'), con, Color)
        for kind, dumper in ((date, OwnDate), (Secret, OwnText), (Setting, Same), (Safe, string.StrDumper), (bytes, OwnBytes), (of_json.Jsonb, OwnJson)):
            con.adapters.register_dumper(kind, dumper)
        send(con, 'label', Color.RED, 'color')
        value = of_json.Jsonb({'a': 1})
        other = connect()
        other.adapters.register_dumper(str, OwnText)
        send(other, 'every text', 'plain text')
        send(other, 'number beside', 5, 'int')
    else:
        from psycopg2 import extensions as ext, extras

        class OwnDate:                                       # from the manual of psycopg2
            def __init__(self, wrapped):
                self.wrapped = wrapped

            def getquoted(self):
                return b"'infinity'::date" if self.wrapped == date.max else ext.DateFromPy(self.wrapped).getquoted()

        class OwnBinary(ext.Binary):
            def getquoted(self):
                return b"'enc'"

        class Itself(str):
            def __conform__(self, protocol):
                return ext.QuotedString('enc')

        class OwnJson(extras.Json):
            pass
        for kind, adapter in ((date, OwnDate), (float, lambda value: ext.Float(value) if value == value else ext.AsIs('NULL')), (Secret, lambda text: ext.QuotedString('enc:' + text[::-1])),
                              (Setting, lambda text: ext.QuotedString(str(text))), (Safe, ext.QuotedString), (Code, ext.AsIs), (bytes, lambda _: ext.QuotedString('enc'))):
            ext.register_adapter(kind, adapter)
        send(con, 'nan', float('nan'), 'float8')
        send(con, 'own binary', OwnBinary(b'plain'), 'text')
        send(con, 'itself', Itself('plain text'))
        send(con, 'code', Code("'a' || 'b'"))
        cur = con.cursor()
        cur.execute("select 1 where 'x' in %s /* in */", ((Secret('plain text'), 'x'),))
        value = OwnJson({'a': 1})
    send(con, 'infinity', date.max, 'date')
    send(con, 'secret', Secret('plain text'))
    send(con, 'own bytes', b'plain', 'text')
    send(con, 'safe', Safe('abc'))
    send(con, 'json', value, 'jsonb')
    send(con, 'list', [Secret('plain text')], 'text[]')
    con.cursor().executemany('insert into owners (name) values (%s) /* sets */', [(Secret('plain text'),), ('abc',)])
    cur = con.cursor()
    cur.execute('select set_config(%s, %s, false)', ('application_name', 'shop'))
    cur.execute('select count(*) from owners /* same path */')
    cur.execute('select set_config(%s, %s, false)', (Setting('search_path'), 'public'))
    cur.execute('select count(*) from owners /* other path */')
    cur = filling(con)
    for where, text, value in (('in quotes', "select '%s'", '; set search_path to public; select '), ('as code', 'set %s to public', Code('search_path'))):
        cur.execute('reset search_path')
        cur.execute(f'select count(*) from owners /* before {where} */')
        cur.execute(text, (value,))
        cur.execute(f'select count(*) from owners /* after {where} */')
    return got


def wrapped():
    """Every class that the library has for a parameter: each goes to Postgres, and the mark of the query is its name."""
    con, day = connect(), datetime(2026, 5, 4, 1, 2, 3)
    given = {'bytes': (driver.Binary(b'abc-123'), 'bytea'), 'view': (driver.Binary(memoryview(b'abc')), 'bytea'), 'bytes in a list': ([driver.Binary(b'abc')], 'bytea[]'),
             'date': (driver.Date(2026, 5, 4), 'date'), 'timestamp': (driver.Timestamp(2026, 5, 4, 1, 2, 3), 'timestamp')}
    if is_three:
        from psycopg.types import json as of_json, multirange, numeric, range as ranges
        given |= {'json': (of_json.Json({'a': 1}), 'json'), 'jsonb': (of_json.Jsonb('a'), 'jsonb'), 'json in a list': ([of_json.Jsonb({'a': 1})], 'jsonb[]'), 'int': (numeric.Int8(5), 'int8'),
                  'float': (numeric.Float8(1.5), 'float8'), 'range': (ranges.Int4Range(1, 3), 'int4range'), 'dates': (ranges.Range(day.date(), None), 'daterange'), 'empty': (ranges.Int4Range(empty=True), 'int4range'),
                  'ranges': (multirange.Int4Multirange([ranges.Range(1, 3), ranges.Range(5, 7)]), 'int4multirange')}
    else:
        from psycopg2 import extensions as ext, extras
        given |= {'json': (extras.Json({'a': 1}), 'json'), 'jsonb': (extras.Json('a'), 'jsonb'), 'json in a list': ([extras.Json({'a': 1})], 'jsonb[]'), 'int': (ext.Int(5), 'int8'),
                  'float': (ext.Float(1.5), 'float8'), 'range': (extras.NumericRange(1, 3), 'int4range'), 'dates': (extras.DateRange(day.date(), None), 'daterange'), 'empty': (extras.NumericRange(empty=True), 'int4range'),
                  'bool': (ext.Boolean(True), 'bool'), 'number in bool': (ext.Boolean(1), 'bool'), 'text': (ext.QuotedString('abc'), 'text'), 'inet': (extras.Inet('10.0.0.1'), 'inet'), 'uuid': (extras.UUID_adapter(UUID(int=5)), 'uuid'),
                  'adapted list': (ext.adapt([1, 2]), 'int[]'), 'time': (driver.Time(1, 2, 3), 'time'), 'number as it is': (ext.AsIs(5), 'int'), 'code': (ext.AsIs('now()'), 'timestamptz')}
    got = {what: attempt(lambda: con.cursor().execute(f'select %s::{kind} /* {what} */', (value,)) and None) for what, (value, kind) in given.items()}
    endless = []
    endless.append(endless)
    got['endless'] = type(attempt(lambda: con.cursor().execute('select %s /* endless */', (endless,)))).__name__
    return got


def classes():
    """Classes of the app's own, with properties that the library never asks for."""
    ext, got = driver.extensions, []

    class Odd(ext.cursor):
        @property
        def row_factory(self):
            raise RuntimeError('mine')
        rowcount = description = statusmessage = query = connection = row_factory

    class OddConnection(ext.connection):
        @property
        def info(self):
            raise RuntimeError('mine')
        closed = autocommit = status = encoding = info

        def get_parameter_status(self, name):
            raise RuntimeError('mine')
    con = driver.connect(url, connection_factory=OddConnection)
    cur = con.cursor(cursor_factory=Odd)
    cur.execute('select 1 /* odd */')
    got.append(cur.fetchall())
    con.rollback()
    con, held = connect(), []
    for _ in range(150):
        class Own(ext.cursor):
            pass
        cur = con.cursor(cursor_factory=Own)
        cur.execute('select 2')
        cur.fetchall()
        held.append(weakref.ref(Own))
        del cur, Own
    gc.collect()
    return [*got, sum(its() is not None for its in held)]


def forgotten():
    """The collector's list of databases is not endless. One that fell out of it and is used again must come back: at once with a new connection, and after a while
    with one that is open all the time."""
    con, got = connect(), []
    con.cursor().execute('select 1')
    db = next(iter(asking._sources))
    for is_new in (True, False):
        for i in range(asking.DATABASES + 1):
            asking.offer(f'other {is_new} {i}', {}, None, None)
        got.append(asking.knows(db))
        con.cursor().execute('select 2')
        got.append(asking.knows(db))
        if is_new:
            con = connect()
        else:
            for line in [one for one in gc.get_objects() if type(one) is psycopg3.Line]:
                line.silent -= psycopg3.AGAIN                           # a minute later
        con.cursor().execute('select 3')
        got.append(asking.knows(db))
    return got


def questions():
    con = connect()
    con.cursor().execute('select 1')
    db = next(iter(asking._sources))

    def ask(text, *params):
        begin = time.monotonic()
        got = asking.answer({'id': '1', 'do': 'ask', 'db': db, 'sql': text, 'params': list(params), 'keep': 300})
        assert time.monotonic() - begin < (3 if 'CI' in os.environ else 1), f'{text}: {got}'
        return got
    got = [ask('copy products to stdout'), ask('select 3::text'), ask('commit; delete from products'), ask('select $1::text, 4', 'a;b'), ask("select ';'::text")]
    cur = con.cursor()
    cur.execute('select count(*) from products')
    return [*got, cur.fetchone()[0]]


def settings():
    """With settings whose letters are not those of UTF-8."""
    cur = connect().cursor()
    cur.execute('select 1 /* settings */')
    cur.fetchall()
    return asking.answer({'id': '1', 'do': 'ask', 'db': next(iter(asking._sources)), 'sql': 'select current_user::text', 'params': [], 'keep': 0})


def other_build():
    return driver.connect(url)


def other_names():
    return connect().cursor().execute('select 1').fetchall()


def left_open():
    global con                                               # it is there until Python ends, with an open transaction
    con = driver.connect(url)
    con.cursor().execute(WRITE.format('left open'))
    return True


got = globals()[os.environ['CASE']]()
json.dump({'got': got, 'on': guard._on}, sys.stdout, default=repr)
sys.stdout.flush()
