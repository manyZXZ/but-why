"""What an app does with its SQLite file right after it has closed it, while the tool has a long question running there. The same with and without the tool."""
import contextlib
import gc
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor

try:
    from _but_why import asking
except ImportError:
    asking = None

ENDLESS = 'with recursive n(i) as (select 1 union all select i + 1 from n) select count(*) from n'
folder = tempfile.mkdtemp(prefix='but-why-closes-')
seen, heard, waited = {}, {}, {}


class Question:
    """One of the collector that is running when this returns."""

    def __init__(self, file, sql=ENDLESS, keep=500):
        self.answer, self.file, self.keep = None, file, keep
        self.thread = threading.Thread(target=self.ask, args=(sql,))
        if asking is not None:
            self.thread.start()
            end = time.monotonic() + 10
            while self.thread.is_alive() and not any(line.running for line in list(asking._lines)) and time.monotonic() < end:
                time.sleep(0.001)
            time.sleep(0.01)

    def ask(self, sql):
        db = next(name for name in asking._sources if f':{os.path.basename(self.file)}:' in name)
        self.answer = asking.answer({'id': '1', 'do': 'ask', 'db': db, 'sql': sql, 'params': [], 'keep': self.keep})

    def end(self):
        if asking is not None:
            self.thread.join()
        return self.answer


def connect(name, mode='delete', **how):
    file = os.path.join(folder, name)
    db = sqlite3.connect(file, **how)
    db.execute(f'pragma journal_mode = {mode}').fetchall()
    db.execute('create table if not exists notes (id integer primary key, name text)')
    db.execute("insert into notes (name) values ('kept')")
    db.commit()
    return file, db


def attempt(*steps):
    """The error of the first step that has one."""
    for step in steps:
        try:
            step()
        except Exception as error:
            return type(error).__name__
    return None


def files(file):
    return sorted(name for name in os.listdir(folder) if name.startswith(os.path.basename(file)))


def timed(name, step):
    began = time.perf_counter()
    step()
    waited[name] = (time.perf_counter() - began) * 1000


def case(name, modes=('delete', 'wal')):
    def run(step):
        for mode in modes:
            it = f'{name}-{mode}'
            try:
                seen[it] = step(it, mode)
            except Exception as error:
                seen[it] = f'{type(error).__name__}: {error}'
    return run


def finish(file, question):
    """The app deletes its file, and then the question has to have an answer."""
    error, left = attempt(lambda: os.remove(file)), files(file)
    heard[os.path.basename(file)] = question.end()
    return error, left


@case('closed')
def _(name, mode):
    file, db = connect(name, mode)
    question = Question(file)
    timed(name, db.close)
    return finish(file, question)


@case('closing')
def _(name, mode):
    file, db = connect(name, mode)
    with contextlib.closing(db):
        question = Question(file)
    return finish(file, question)


@case('forgotten')
def _(name, mode):
    """Nothing waits for a question here, and with a write-ahead log one that runs at this moment is noticed: see `forgotten meanwhile`. One that has its
    answer is not."""
    file, db = connect(name, mode)
    question = Question(file) if mode == 'delete' else Question(file, 'select 1')
    if mode == 'wal':
        question.end()
    del db
    gc.collect()                                             # the library's own objects point at each other
    left = files(file)
    shutil.copy(file, file + ' copy')
    with contextlib.closing(sqlite3.connect(file + ' copy')) as copy:
        rows = copy.execute('select name from notes').fetchall()
    return left, rows, attempt(lambda: os.remove(file + ' copy')), finish(file, question)


@case('address', modes=('delete',))
def _(name, mode):
    file = os.path.join(folder, name)
    connect(name)[1].close()
    db = sqlite3.connect(f"file:{file.replace(os.sep, '/')}?mode=rw", uri=True)
    db.execute('select * from notes').fetchall()
    question = Question(file)
    db.close()
    return finish(file, question)


@case('two in threads', modes=('delete',))                    # with a write-ahead log two that close at once leave it behind, also without the tool
def _(name, mode):
    (file, first), (_, second) = connect(name, mode, check_same_thread=False), connect(name, mode, check_same_thread=False)
    question, here = Question(file), threading.Thread(target=first.close)
    here.start()
    second.close()
    here.join()
    return finish(file, question)


@case('one of two')
def _(name, mode):
    (file, first), (_, second) = connect(name, mode), connect(name, mode)
    first.close()
    question = Question(file)
    rows = second.execute('select count(*) from notes').fetchall()
    second.close()
    return rows, finish(file, question)


@case('wrong thread', modes=('delete',))
def _(name, mode):
    file, db = connect(name, mode)
    errors = []
    other = threading.Thread(target=lambda: errors.append(attempt(db.close)))
    other.start()
    other.join()
    if asking is not None:
        heard[name + ' short'] = Question(file, 'select name from notes').end()
    question = Question(file)
    rows = db.execute('select count(*) from notes').fetchall()
    db.close()
    return errors, rows, finish(file, question)


@case('copied')
def _(name, mode):
    """A backup of the one file. With a write-ahead log it has everything only when the last connection has written that into it."""
    file, db = connect(name, mode)
    question = Question(file)
    db.close()
    left = files(file)
    shutil.copy(file, file + ' copy')
    with contextlib.closing(sqlite3.connect(file + ' copy')) as copy:
        rows = attempt(lambda: copy.execute('select count(*) from notes').fetchall())
    return left, rows, attempt(lambda: os.remove(file + ' copy')), finish(file, question)


@case('replaced')
def _(name, mode):
    file, db = connect(name, mode)
    question = Question(file)
    db.close()
    with open(file + '.new', 'wb') as new:
        new.write(b'')
    return attempt(lambda: os.replace(file + '.new', file)), finish(file, question)


@case('attached', modes=('delete',))
def _(name, mode):
    other, second = connect(name + ' other', mode)
    second.close()
    file, db = connect(name, mode)
    db.execute('attach database ? as other', [other])
    rows = db.execute('select count(*) from other.notes').fetchall()
    question = Question(file)
    db.commit()
    db.execute('detach database other')
    gone = attempt(lambda: os.remove(other))
    db.close()
    return rows, gone, finish(file, question)


@case('asked later')
def _(name, mode):
    """The app has closed its file a while ago."""
    file, db = connect(name, mode)
    db.close()
    time.sleep(0.3)
    if asking is not None:
        heard[name + ' short'] = Question(file, 'select name from notes').end()
    left, question = files(file), Question(file)
    return left, finish(file, question)


@case('folder')
def _(name, mode):
    """A folder is renamed, with the file in it."""
    inner = os.path.join(folder, 'in ' + name)
    os.mkdir(inner)
    file, db = connect(os.path.join('in ' + name, name), mode)
    db.close()
    time.sleep(0.3)
    question = Question(file)
    moved = attempt(lambda: os.rename(inner, inner + ' moved'))
    question.end()
    return moved, attempt(lambda: shutil.rmtree(inner + ' moved'))


def names(file):
    with contextlib.closing(sqlite3.connect(file)) as db:
        try:
            return db.execute('select name from notes').fetchall()
        except sqlite3.Error as error:
            return str(error)


class Held:
    """A connection of ours to a file that the app has for itself, for so many attempts."""
    still, is_over = None, False

    def __init__(self, code, times):
        self.code, self.times, self.attempts = code, times, 0

    def set_progress_handler(self, *_):
        pass

    def execute(self, *_):
        self.attempts += 1
        if self.attempts > self.times:
            return self
        error = sqlite3.OperationalError('of SQLite')
        error.sqlite_errorname = self.code
        raise error

    def fetchall(self):
        return [[1]]

    def asked(self):
        began = time.monotonic()
        try:
            return sqlite._ask(self, 'select 1', [])
        except Exception as error:
            return getattr(error, 'code', str(error)), 0.25 < time.monotonic() - began < 1, self.attempts > 1


if asking is not None:
    from _but_why import sqlite
    # A question that runs just when the app forgets its last connection: nobody writes the log into the file then. Nothing is lost, but the file alone is not all.
    file, db = connect('forgotten meanwhile', 'wal')
    question = Question(file)
    del db
    gc.collect()
    left = files(file)
    for end in ('', '-wal'):
        shutil.copy(file + end, os.path.join(folder, 'both' + end))
    shutil.copy(file, os.path.join(folder, 'alone'))
    heard['forgotten meanwhile'] = [left, names(os.path.join(folder, 'alone')), names(os.path.join(folder, 'both'))]
    question.end()
    heard['forgotten meanwhile, later'] = [names(file), files(file)]
    for code in ('SQLITE_BUSY', 'SQLITE_BUSY_RECOVERY', 'SQLITE_READONLY_ROLLBACK', 'SQLITE_READONLY'):
        heard[code] = [Held(code, 2).asked(), Held(code, 10 ** 6).asked()]
    sqlite.is_on, is_on = lambda: False, sqlite.is_on
    heard['turned off'] = Held('SQLITE_BUSY', 10 ** 6).asked()
    sqlite.is_on = is_on
    # A question that comes while the app has the file for itself, as at the end of each of its writes.
    file, db = connect('locked meanwhile', 'delete')
    db.execute('begin exclusive')
    asked = {'id': '1', 'do': 'ask', 'db': next(name for name in asking._sources if ':locked meanwhile:' in name), 'sql': 'select count(*) from notes', 'params': [], 'keep': 0}
    with ThreadPoolExecutor(1) as others:
        came = others.submit(asking.answer, asked)
        time.sleep(0.1)
        db.execute("insert into notes (name) values ('new')")
        db.commit()
        heard['locked meanwhile'] = came.result()
    db.close()
    file, db = connect('written meanwhile', 'wal')
    db.close()
    own, other = asking._sources[next(name for name in asking._sources if ':written meanwhile:' in name)].connect(), sqlite3.connect(file)
    with other:
        other.execute("insert into notes (name) values ('new')")
    other.close()
    try:
        heard['written meanwhile'] = sqlite._ask(own, 'select name from notes', [])
    except asking.Failed as error:
        heard['written meanwhile'] = error.code
    own.stop()                                               # before its question has begun
    began = time.monotonic()
    try:
        sqlite._ask(own, ENDLESS, [])
    except (asking.Failed, asking.NoAnswer):
        heard['stopped too early'] = time.monotonic() - began
    own.close()

shutil.rmtree(folder, ignore_errors=True)
json.dump({'seen': seen, 'heard': heard, 'waited': waited, 'left': os.path.exists(folder)}, sys.stdout)
sys.stdout.flush()
sys.stdin.read()
