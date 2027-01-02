"""What SQLite does only while nobody else reads the file, while the tool has a long question running there. The same with and without the tool."""
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import threading
import time

try:
    from _but_why import asking, sqlite
    sqlite.LIMIT = 0.25                                      # of the long question: most of them run into it
except ImportError:
    asking = None

ENDLESS = 'with recursive n(i) as (select 1 union all select i + 1 from n, (select 1 from notes limit 1)) select count(*) from n'
folder = tempfile.mkdtemp(prefix='but-why-alone-')
INSERT, LOOK = "insert into notes values (3, 'new')", 'select count(*) from notes'
seen, heard, held, turns, calls = {}, {}, {}, {}, []


class Question:
    """One of the collector that is running when this returns."""

    def __init__(self, file, sql=ENDLESS):
        self.answer, self.file = None, file
        self.thread = threading.Thread(target=self.ask, args=(sql,))
        if asking is not None:
            self.thread.start()
            end = time.monotonic() + 10
            while self.thread.is_alive() and not any(line.running for line in list(asking._lines)) and time.monotonic() < end:
                time.sleep(0.001)
            time.sleep(0.01)

    def ask(self, sql):
        db = next(name for name in asking._sources if f':{os.path.basename(self.file)}:' in name)
        self.answer = asking.answer({'id': '1', 'do': 'ask', 'db': db, 'sql': sql, 'params': [], 'keep': 0})

    def end(self):
        if asking is not None:
            self.thread.join()
        return self.answer


if asking is not None and hasattr(asking, 'alone'):
    alone = asking.alone
    asking.alone = lambda db, call, *may_wait: calls.append(may_wait) or alone(db, call, *may_wait)


def new(name, mode='delete'):
    """A file with a table of two rows."""
    file = os.path.join(folder, name)
    db = sqlite3.connect(file, isolation_level=None)
    db.execute(f'pragma journal_mode = {mode}').fetchall()
    db.execute('create table notes (id integer primary key, name text)')
    db.execute("insert into notes (name) values ('one'), ('two')")
    db.execute('create table old (id integer)')
    db.close()
    return file


def case(name, *steps, before=(), first=LOOK, mode='delete', **how):
    """`steps`, each a text or a function that gets the connection, run while the question does. What came of each, and what is in the table then."""
    file = new(name, mode)
    db = sqlite3.connect(file, **how)
    for step in (first, *before):
        db.execute(step).fetchall() if isinstance(step, str) else step(db)
    came, question = [], Question(file)
    calls.clear()
    for step in steps:
        try:
            came.append(db.execute(step).fetchall() if isinstance(step, str) else step(db))
        except Exception as error:
            came.append(f'{type(error).__name__}: {error}')
    held[name] = len(calls)
    turns[name] = [all(may_wait) for may_wait in calls]
    db.close()
    question.end()
    other = sqlite3.connect(file)
    seen[name] = came, other.execute('select id, name from notes').fetchall(), other.execute('select name from sqlite_master').fetchall()
    other.close()


def leave(db):
    with db:
        db.execute("insert into notes values (3, 'new')")


def half(db, *then):
    """Reads one row of a write that gives three. SQLite saves it when the cursor is done with it."""
    cursor = db.cursor()
    row = cursor.execute("insert into notes (name) values ('a'), ('b'), ('c') returning name").fetchone()
    time.sleep(0.05)                                         # the question has begun again
    then[0](cursor)
    return row


by_hand, short = {'isolation_level': None, 'timeout': 0}, {'timeout': 0}
case('insert', INSERT, **by_hand)
case('update of no row', 'update notes set name = 1 where id = 99', **by_hand)
case('insert, a short timeout', INSERT, isolation_level=None, timeout=0.1)
case('insert returning', INSERT + ' returning id', **by_hand)
case('insert returning, half read', lambda db: half(db, lambda cursor: cursor.close()), **by_hand)
case('insert returning, half read, then another query', lambda db: half(db, lambda cursor: cursor.execute('select 1')), **by_hand)
case('create', 'create table more (id integer)', **short)
case('alter', 'alter table old add column name text', **short)
case('drop', 'drop table old', **short)
case('vacuum', 'vacuum', **short)
case('a pragma that writes', 'pragma user_version = 7', 'pragma user_version', **short)
case('commit', lambda db: db.commit(), before=[INSERT], **short)
case('commit as a text', ' /* now */ commit', before=['begin', INSERT], **by_hand)
case('end', 'END transaction', before=['begin', INSERT], **by_hand)
case('release', 'release a', before=['savepoint a', INSERT], **by_hand)
case('begin exclusive', 'begin exclusive', 'rollback', **by_hand)
case('with', leave, **short)
case('a transaction of Python that is exclusive', INSERT, lambda db: db.commit(), isolation_level='exclusive', **short)
case('isolation_level', lambda db: setattr(db, 'isolation_level', None), before=[INSERT], **short)
case('executemany', lambda db: db.executemany('insert into notes (name) values (?)', [('a',), ('b',)]).rowcount, **by_hand)
case('script', lambda db: db.executescript(f'{INSERT}; drop table old;') and None, **short)
case('busy_timeout', INSERT, before=['pragma busy_timeout = 0'], isolation_level=None)
case('busy_timeout in a script', INSERT, before=[lambda db: db.executescript('select 1; pragma main.busy_timeout(0);')], isolation_level=None)
case('a long busy_timeout', INSERT, before=['pragma busy_timeout = 6000'], **by_hand)
case('journal_mode', 'pragma journal_mode = delete', mode='wal')
case('journal_mode of main', 'PRAGMA main . "journal_mode" ( truncate )', mode='wal')
case('journal_mode in a script', lambda db: db.executescript('select 1; pragma journal_mode = delete;') and None, 'pragma journal_mode', mode='wal')
case('journal_mode, to wal', 'pragma journal_mode = wal', **short)
case('a checkpoint', lambda db: db.execute('pragma wal_checkpoint(truncate)').fetchone()[0], before=[INSERT, lambda db: db.commit()], mode='wal', **short)
if sys.version_info < (3, 15):                               # from then on it has to have its name
    case('the timeout by its place', INSERT, before=[lambda db: setattr(db, 'isolation_level', None)], timeout=0)
if hasattr(sqlite3.Connection, 'autocommit'):
    case('autocommit', lambda db: setattr(db, 'autocommit', True), before=[INSERT], autocommit=False, **short)
    case('autocommit, insert', INSERT, autocommit=True, **short)
case('the first look', LOOK, LOOK, first='pragma foreign_keys = on', mode='wal', **short)       # with a log nobody else may come or go meanwhile
case('the first look at a new journal', 'pragma journal_mode = wal', LOOK, LOOK, **short)
# These do not need it alone.
case('insert in a transaction', INSERT, 'rollback', before=['begin'], **by_hand)
case('insert with a transaction of Python', INSERT, lambda db: db.rollback(), **short)
case('select', 'select name from notes', 'with a as (select 1) select * from a', 'explain select 1', **short)
case('commit of nothing', lambda db: db.commit(), **short)
case('begin immediate', 'begin immediate', 'rollback', **by_hand)
case('insert, with a log', INSERT, mode='wal', **by_hand)
case('commit, with a log', lambda db: db.commit(), before=[INSERT], mode='wal', **short)
case('insert, usual', INSERT, 'create table more (id integer)', lambda db: db.commit(), lambda db: db.executescript('drop table old') and None)

file, over, errors = new('first looks', 'wal'), [], []
first = sqlite3.connect(file)
first.execute('select 1')


def ask():
    while asking is not None and not over:
        Question(file, LOOK).end()


asker = threading.Thread(target=ask)
asker.start()
for _ in range(200):
    db = sqlite3.connect(file, **by_hand)
    try:
        db.execute('begin')
        db.execute(LOOK).fetchall()
    except sqlite3.OperationalError as error:
        errors.append(str(error))
    db.close()
over.append(True)
asker.join()
first.close()
seen['first looks'] = errors

if asking is not None:
    file, sqlite.LIMIT = new('answered'), 1.8
    db = sqlite3.connect(file, **by_hand)
    db.execute('select 1')
    question = Question(file, 'with recursive n(i) as (select 1 union all select i + 1 from n where i < 999999) select count(*), (select count(*) from notes) from n')
    try:
        db.execute(INSERT)
    except sqlite3.OperationalError as error:
        heard['error'] = str(error)
    heard['answered'] = question.end()
    db.close()
    file, closing, closes = new('closes', 'wal'), asking.closing, []
    asking.closing = lambda db, user, *may_wait: closes.append(all(may_wait)) or closing(db, user, *may_wait)
    for step in (LOOK, 'begin immediate'):
        db = sqlite3.connect(file, isolation_level=None)
        db.execute(step).fetchall()
        db.close()
    turns['closes'] = closes

shutil.rmtree(folder, ignore_errors=True)
json.dump({'seen': seen, 'heard': heard, 'held': held, 'turns': turns, 'left': os.path.exists(folder)}, sys.stdout)
sys.stdout.flush()
sys.stdin.read()
