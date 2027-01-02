import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { startCollector as startRealCollector } from '../dist/collector/server.js';
import { startApp, stopTree, until, watchedEnv } from './support/app.mjs';
import { startCollector } from './support/collector.mjs';

// A Python process runs the questions of the collector. Python and its files are real, only the link is a list in the tests that do not need it.

const root = fileURLToPath(new URL('..', import.meta.url));
const fixtures = path.join(root, 'test/fixtures/python');
const environment = { ...process.env, PYTHONPATH: [path.join(root, 'src/python'), fixtures].join(path.delimiter), PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', NODE_ENV: '' };

let folder, files = 0;
before(async () => { folder = await mkdtemp(path.join(os.tmpdir(), 'but-why-asking-')); });
after(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));

function database(t, sql = 'create table products (id integer primary key, stock int); insert into products values (7, 142)') {
  const file = path.join(folder, `${++files} şöyle.db`), own = new Database(file);
  t.after(() => own.close());
  own.exec(sql);
  return { file, own };
}

/** Runs the code in fixtures/python/asking_app.py and gives what it says. */
async function run(program, file, code) {
  const { stdout, stderr } = await promisify(execFile)(program, ['-S', '-W', 'error', path.join(fixtures, 'asking_app.py'), code, file], { env: environment, timeout: 30_000 });
  assert.equal(stderr, '');
  return stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const STOCK = 'select stock from products where id = ?';

const { BUT_WHY_PYTHON, BUT_WHY_PYTHON_OLD } = process.env;
const without = (variable) => `no Python: set ${variable} to its program`;

for (const [version, program, variable] of [['3.15', BUT_WHY_PYTHON, 'BUT_WHY_PYTHON'], ['3.11', BUT_WHY_PYTHON_OLD, 'BUT_WHY_PYTHON_OLD']]) {
  describe(`Python ${version}`, { skip: !program && without(variable) }, () => {
    test('offering a database says so to the collector, and only questions about it are answered', async (t) => {
      const { file } = database(t);
      const [sent, listens, ...answers] = await run(program, file, `
shop()
say(sent); say(len(listening) > 0)
say(ask('${STOCK}', ['7']))
say(ask('${STOCK}', ['7'], db='of another process'))
say(asking.answer({'id': '1', 'do': 'catalog', 'db': 'shop'}))`);
      assert.deepEqual(sent, [[{ dialect: 'sqlite', file, t: 'database', db: 'shop' }, 'database shop']]);
      assert.equal(listens, true);
      assert.deepEqual(answers, [{ rows: [[142]] }, null, null]);
    });

    test('a question runs on a connection of its own that only reads, also while the app is in the middle of a write', async (t) => {
      const { file } = database(t);
      const [during, write, after] = await run(program, file, `
own = sqlite3.connect(file, isolation_level=None)
own.execute('begin immediate'); own.execute('update products set stock = 1')
shop()
say(ask('${STOCK}', ['7']))
say(ask('update products set stock = 2'))
own.execute('commit')
say(ask('${STOCK}', ['7']))
own.close()`);
      assert.deepEqual([during, after], [{ rows: [[142]] }, { rows: [[1]] }]);
      assert.equal(write.error.code, 'SQLITE_READONLY');
    });

    test('a file that is gone is an error, and the file is free again after an answer', async (t) => {
      const { file, own } = database(t);
      own.close();
      const [rows, free, kept, held, freed, gone] = await run(program, file, `
shop()
say(ask('${STOCK}', ['7']))
os.rename(file, file + '.moved'); os.rename(file + '.moved', file); say(threads())
opened = []
def connect():
    opened.append(1)
    return asking_sqlite.connect(file)
shop(connect=connect)
ask('${STOCK}', ['7'], keep=500); ask('${STOCK}', ['7'], keep=500)
say([len(opened), threads()])
say(threads())
time.sleep(0.8)
os.remove(file); say(threads())
say(ask('${STOCK}', ['7']))`);
      assert.deepEqual([rows, free, kept, held, freed], [{ rows: [[142]] }, 0, [1, 1], 1, 0]);
      assert.equal(gone.error.code, 'SQLITE_CANTOPEN');
    });

    test('after five attempts without an answer nobody connects, until the app has a new connection', async (t) => {
      const { file } = database(t);
      const [late, rested, opened, sentBefore, back, sentAfter] = await run(program, file, `
asking.CONNECT = asking.LIMIT = 0.3
opened, free = [], threading.Event()
def connect():
    opened.append(1)
    free.wait(0.5)
    return asking_sqlite.connect(file)
shop(connect=connect)
late = []
for _ in range(5):
    late.append(ask('select 1')['error']['message'])
    until(lambda: not threads())
say(late)
before = time.monotonic(); answers = [ask('select 1') for _ in range(3)]
say([time.monotonic() - before < 0.25, answers[0]['error']['code']])
say(len(opened)); say(len(sent))
free.set(); asking.try_again('shop'); asking.CONNECT = asking.LIMIT = 5
say(ask('select 1')); say(len(sent))`);
      assert.deepEqual(late, Array(5).fill('timeout'));
      assert.deepEqual([rested, opened, sentBefore, back, sentAfter], [[true, null], 5, 1, { rows: [[1]] }, 2]);
    });

    test('at most three connections are open at once, and one that is only kept gives up its place', async (t) => {
      const { file } = database(t);
      const [kept, opened, refused] = await run(program, file, `
for name in 'abcd':
    shop(name)
    ask('select 1', db=name, keep=500)
say(threads() <= 3)
asking.CONNECT = asking.LIMIT = 0.3
opened, free = [], threading.Event()
def connect():
    opened.append(1)
    free.wait()
    return asking_sqlite.connect(file)
for name in 'efgh':
    shop(name, connect=connect)
    answered = ask('select 1', db=name)
say(len(opened)); say(answered['error']['message'])
free.set()`);
      assert.deepEqual([kept, opened, refused], [true, 3, 'timeout']);
    });

    test('an error has its code and its message, never a connection string or a password', async (t) => {
      const { file } = database(t);
      const answers = await run(program, file, `
class Refused(Exception):
    sqlstate = '28P01'
def refuse(*_): raise Refused('no way to postgres://anna:geheim@db/shop with password=geheim2 PWD = "ge heim"')
def unknown(): raise ValueError('invalid dsn: geheim')
shop(connect=refuse); say(ask('select 1'))
shop(connect=unknown); say(ask('select 1'))
shop(); say(ask('select * from absent'))`);
      assert.equal(answers[0].error.code, '28P01');
      assert.doesNotMatch(JSON.stringify(answers), /geheim|ge heim|anna/);
      assert.deepEqual(answers[1], { error: { code: null, message: 'Could not connect: ValueError' } });
      assert.deepEqual(answers[2], { error: { code: 'SQLITE_ERROR', message: 'no such table: absent' } });
    });

    test('a limit of the driver that passes is an attempt without an answer, and is not asked again', async (t) => {
      const { file } = database(t);
      const results = await run(program, file, `
def silent(*_): raise asking.NoAnswer()
def timed_out(*_): raise TimeoutError('timed out')
for name, connect, how in (('a', silent, None), ('b', timed_out, None), ('c', Conn, silent), ('d', Conn, timed_out)):
    calls = []
    def counted(*args, step=how or connect):
        calls.append(1)
        return step(*args)
    shop(name, connect=connect if how else counted, run=counted if how else None)
    answers = [ask('select 1', db=name, keep=500) for _ in range(8)]
    say([len(calls), answers[0]['error']])`);
      assert.deepEqual(results, Array(4).fill([5, { code: null, message: 'timeout' }]));
    });

    test('a question that is given up is ended by the driver, and its place is free again', async (t) => {
      const { file } = database(t);
      const [given, healthy, left, closed, stopped] = await run(program, file, `
asking.LIMIT = 0.3
log, stopped = [], []
class Hanging(Conn):
    def __init__(self): super().__init__(log); self.over = threading.Event()
def hang(connection, *_):
    connection.thread = threading.current_thread()
    connection.over.wait()
    raise ValueError('cancelled')
def stop(connection):
    stopped.append(threading.current_thread() is not connection.thread); connection.over.set()
for name in 'abc':
    shop(name, connect=Hanging, run=hang, stop=stop)
    given = ask('x', db=name, keep=500)
say(given['error']['message'])
shop(); say(ask('select 1'))
until(lambda: not threads()); say(threads()); say(len(log)); say(stopped)`);
      assert.deepEqual([given, healthy, left, closed, stopped], ['timeout', { rows: [[1]] }, 0, 3, [true, true, true]]);
    });

    test('only what a closed connection says is asked again, once, and all of it ends at one time', async (t) => {
      const { file } = database(t);
      const [counts, closed, long] = await run(program, file, `
class Refused(Exception):
    def __init__(self, code): super().__init__('no'); self.sqlstate = code
counts = []
for code in ('57014', '42P01', None, '08006', '57P01'):
    calls = []
    def once(connection, sql, params):
        calls.append(sql)
        if calls.count('x') == 1 and sql == 'x': raise Refused(code)
        return [[1]]
    shop(str(code), connect=Conn, run=once)
    ask('first', db=str(code), keep=500)
    answer = ask('x', db=str(code), keep=500)
    counts.append([code, calls.count('x'), 'rows' in answer])
say(counts)
log, dead = [], []
def server(connection, sql, params):
    if connection in dead: raise Exception('server closed the connection unexpectedly')
    dead.append(connection) if sql == 'die' else None
    return [[1]]
shop('s', connect=lambda: Conn(log), run=server)
ask('die', db='s', keep=500)
say([ask('x', db='s', keep=500), len(log)])
asking.LIMIT, asking.TOGETHER = 30, 0.6
calls, free = [], threading.Event()
def slow(connection, sql, params):
    calls.append(sql)
    if sql == 'first': return [[1]]
    if len(calls) == 2:
        time.sleep(0.4); raise Exception('gone')
    free.wait()
shop('t', connect=Conn, run=slow)
ask('first', db='t', keep=500)
before = time.monotonic(); answer = ask('x', db='t', keep=500)
say([len(calls), time.monotonic() - before < 5, 'error' in answer]); free.set()`);
      assert.deepEqual(counts, [['57014', 1, false], ['42P01', 1, false], [null, 2, true], ['08006', 2, true], ['57P01', 2, true]]);
      assert.deepEqual([closed, long], [[{ rows: [[1]] }, 1], [3, true, true]]);
    });

    test('what signs in does not go out in any of the ways it is written', async (t) => {
      const { file } = database(t);
      const [leaks, ordinary, connecting, failed, raises, long] = await run(program, file, `
class Refused(Exception):
    sqlstate = '08001'
def with_text(text):
    def refuse(*_): raise Refused(text)
    return refuse
texts = ['host=db password=gizli,parola1 user=a', 'x password=gizli;parola1 y', 'password=gizli&parola1', "postgres://anna:gizli'parola1@db/shop",
    "password='gizli parola1' host=a",
    r"password='gizli\\'parola1' host=a", "{'user': 'anna', 'password': 'parola1'}", '{"password": "parola1"}', 'password: parola1', 'PGPASSWORD=parola1', 'passphrase=parola1',
   
    "alter role a password 'parola1'", "near 'identified by 'parola1''", 'Authorization: Bearer parola1', 'api_key=parola1', 'anna:parola1@db:5432/shop', 'mysql://h/x?password=parola1',
    'x ' * 995 + "password='gizli parola1'", 'x ' * 995 + 'anna:parola1parola1parola1@db/shop']
leaks = []
for text in texts:
    shop(run=with_text(text))
    if 'parola' in ask('x')['error']['message']: leaks.append(text[-60:])
say(leaks)
shop(run=with_text('password authentication failed for user "anna"')); say(ask('x')['error']['message'])
shop(connect=with_text('anything parola1')); say(ask('x'))
def known(*_): raise asking.Failed('42501', 'permission denied for table products')
shop(connect=known); say(ask('x'))
class Odd(Exception):
    @property
    def sqlstate(self): raise RuntimeError('x')
def odd(*_): raise Odd('no')
shop(run=odd); say(ask('x'))
shop(run=with_text('x "' + 'a' * 400_000 + '"'))
before = time.monotonic(); ask('x'); say(time.monotonic() - before < 2)`);
      assert.deepEqual([leaks, ordinary], [[], 'password authentication failed for user "anna"']);
      assert.deepEqual(connecting, { error: { code: '08001', message: 'Could not connect: Refused' } });
      assert.deepEqual(failed, { error: { code: '42501', message: 'permission denied for table products' } });
      assert.deepEqual([raises, long], [{ error: { code: null, message: 'Odd' } }, true]);
    });

    test('an offer and the end of the tool close a connection that is only kept', async (t) => {
      const { file } = database(t);
      const results = await run(program, file, `
from _but_why import guard
log = []
shop(connect=lambda: Conn(log), run=lambda *_: [[1]])
ask('x', keep=500)
shop(connect=lambda: Conn(log), run=lambda *_: [[1]]); until(lambda: not threads()); say(len(log))
ask('x', keep=500); guard.turn_off('test'); until(lambda: not threads()); say(len(log))
say(ask('x'))`);
      assert.deepEqual(results, [1, 2, null]);
    });

    test('a question that the app is in the way of all the time is not asked again after the end of the tool', async (t) => {
      const { file } = database(t);
      const results = await run(program, file, `
from _but_why import guard
opens, answers = [], []
def changed(*_):
    time.sleep(0.01); raise asking.Meanwhile('SQLITE_BUSY', 'database is locked')
shop(connect=lambda: opens.append(1) or Conn([]), run=changed)
asker = threading.Thread(target=lambda: answers.append(ask('x'))); asker.start(); until(lambda: len(opens) > 2)
guard.turn_off('test'); time.sleep(0.1); at = len(opens); asker.join(1); say(asker.is_alive()); say(len(opens) - at); say(answers)`);
      assert.deepEqual(results, [false, 0, [{ error: { code: 'SQLITE_BUSY', message: 'database is locked' } }]]);
    });

    test('a file is ours for no longer than one question takes, and while the app closes it for the last time a question waits', async (t) => {
      const { file } = database(t);
      const [one, two, waiting, after, again] = await run(program, file, `
log, answers = [], []
shop(connect=lambda: Conn(log), run=lambda *_: [[1]])
asking.opened('shop', 1); asking.opened('shop', 2)
ask('x', keep=500); say(log)
asking.closing('shop', 1); asking.closed('shop', 1); ask('x', keep=500); say(log)
asking.closing('shop', 2)
asker = threading.Thread(target=lambda: answers.append(ask('x', keep=500))); asker.start(); time.sleep(0.3); say(answers)
began = time.monotonic(); asking.closed('shop', 2); asker.join(); took = time.monotonic() - began
say([answers, took < 0.5, log])
asking.opened('shop', 3); ask('x', keep=500); say(log)`);
      assert.deepEqual([one, two, waiting], [['close'], ['close', 'close'], []], 'it is closed before the answer goes out');
      assert.deepEqual(after, [[{ rows: [[1]] }], true, ['close', 'close', 'close']]);
      assert.equal(again.length, 4, 'also when the app has it open again');
    });

    test('a question that runs when the app closes its file is ended, and asked once more', async (t) => {
      const { file } = database(t);
      const [left, took, answers, attempts, stuck, late, own] = await run(program, file, `
free, runs, log = threading.Event(), [], []
def wait(*_):
    runs.append(1)
    if len(runs) == 1:
        free.wait()
        raise asking.NoAnswer
    return [[2]]
def close(user=1):
    began = time.monotonic(); asking.closing('shop', user); took = time.monotonic() - began; asking.closed('shop', user)
    return took
shop(connect=lambda: Conn(log), run=wait, stop=lambda _: free.set())
asking.opened('shop', 1)
answers = []
asker = threading.Thread(target=lambda: answers.append(ask('x'))); asker.start()
until(lambda: runs); asking.closing('shop', 1); say(log); took = close(); say(took < 0.5); asker.join(); say(answers); say([len(runs), asking._sources['shop'].unanswered])
shop(connect=Conn, run=lambda *_: time.sleep(3) or [[3]])
asking.opened('shop', 2)
asker = threading.Thread(target=lambda: answers.append(ask('x'))); asker.start()
until(lambda: any(line.running for line in asking._lines)); say(0.9 < close(2) < 2); asker.join(); say(answers[1]); until(lambda: not threads())
asking.opened('shop', 3); shop(connect=Conn, run=lambda *_: [[close(3)]])      # Python may let go of a forgotten connection in any thread
say(ask('x')['rows'][0][0] < 0.5)`);
      assert.deepEqual([left, took, answers, attempts], [['close'], true, [{ rows: [[2]] }], [2, 0]]);
      assert.deepEqual([stuck, late], [true, { error: { code: null, message: 'timeout' } }], 'one that nothing can end holds the app up for a second');
      assert.equal(own, true);
    });

    test('while the app needs a file for itself nothing of ours reads it, and a question waits and is asked as often as it takes', async (t) => {
      const { file } = database(t);
      const [took, left, early, answers, attempts, often, child] = await run(program, file, `
free, runs, answers, log = threading.Event(), [], [], []
def wait(*_):
    runs.append(1)
    if len(runs) == 1:
        free.wait()
        raise asking.NoAnswer
    return [[2]]
shop(connect=lambda: Conn(log), run=wait, stop=lambda _: free.set())
asking.opened('shop', 1); asking.opened('shop', 2)
asker = threading.Thread(target=lambda: answers.append(ask('x'))); asker.start()
until(lambda: runs); began = time.monotonic(); asking.alone('shop', 'a'); say(time.monotonic() - began < 0.5); say(log)
asking.alone('shop', 'b'); asking.alone('of nobody', 'a'); asking.shared('shop', 'a'); asking.shared('shop', 'a'); asking.shared('of nobody', 'x')
time.sleep(0.3); say([answers, len(runs)])
asking.shared('shop', 'b'); asker.join(1); say(answers); say([len(runs), asking._sources['shop'].unanswered])
cut = []
def slow(*_):
    runs.append(1)
    if len(runs) > 5:
        return [[3]]
    free.clear(); free.wait()
    raise asking.NoAnswer
shop(connect=Conn, run=slow, stop=lambda _: free.set()); runs.clear()
asker = threading.Thread(target=lambda: answers.append(ask('x'))); asker.start()
while asker.is_alive():
    if len(runs) > len(cut) and len(cut) < 5: cut.append(1); asking.alone('shop', 'a'); asking.shared('shop', 'a')
say([answers[1], len(runs)])
asking.alone('shop', 'never told'); asking.closing('shop', 1); asking.closed('shop', 1); asking.forgotten('shop', 2)
say([ask('x'), asking._alone == {'of nobody': {'a'}}, asking._users])`);
      assert.deepEqual([took, left, early], [true, ['close'], [[], 1]]);
      assert.deepEqual([answers, attempts], [[{ rows: [[2]] }], [2, 0]]);
      assert.deepEqual(often, [{ rows: [[3]] }, 6]);
      assert.deepEqual(child, [{ rows: [[3]] }, true, {}], 'after its last close the app needs it no more, nor when it has forgotten the last one');
    });

    test('an app that writes without a pause holds no question up for long: it gets a turn, and only one that lasts is told that the database is busy', async (t) => {
      const { file } = database(t);
      const [short, soon, long, late, waited, after] = await run(program, file, `
stop, waits = [], []
shop(); asking.opened('shop', 1)
def write():
    while not stop:
        began = time.monotonic(); asking.alone('shop', 'a'); waits.append(time.monotonic() - began); time.sleep(0.005); asking.shared('shop', 'a')
writer = threading.Thread(target=write); writer.start(); until(lambda: asking._alone)
began = time.monotonic(); say(ask('${STOCK}', ['7'])); say(time.monotonic() - began < 1)
asking.TOGETHER = 1.5; waits.clear()
def last(own, *_):
    if own.over.wait(5): raise asking.NoAnswer
class Long(Conn):
    def __init__(self): super().__init__(); self.over = threading.Event()
shop(connect=Long, run=last, stop=lambda own: own.over.set())
began = time.monotonic(); say(ask('x')); say(1.4 < time.monotonic() - began < 3)
say([wait > 0.08 for wait in waits].count(True))
stop.append(1); writer.join(); shop(); say(ask('${STOCK}', ['7']))`);
      assert.deepEqual([short, soon], [{ rows: [[142]] }, true]);
      assert.deepEqual([long, late], [{ error: { code: 'SQLITE_BUSY', message: 'database is locked' } }, true]);
      assert.ok(waited >= 1 && waited <= 3, `the app has waited ${waited} times for it, and not each time it writes`);
      assert.deepEqual(after, { rows: [[142]] });
    });

    test('an app that has a lock on its file gives no late question a turn: that gets its answer when the app pauses', async (t) => {
      const { file } = database(t);
      const [longest, early, late, closes] = await run(program, file, `
stop, waits, answers = [], [], []
shop(connect=Conn, run=lambda *_: time.sleep(0.03) or [[1]]); asking.opened('shop', 1); asking.opened('shop', 2)
def write():
    while not stop:
        began = time.monotonic(); asking.alone('shop', 'a', False); waits.append(time.monotonic() - began); time.sleep(0.005); asking.shared('shop', 'a')
def asks(): answers.append(ask('x'))
writer = threading.Thread(target=write); writer.start(); until(lambda: asking._alone)
asker = threading.Thread(target=asks); asker.start(); time.sleep(0.8)
say(sorted(waits)[len(waits) // 2] < 0.08); say(answers); stop.append(1); writer.join(); asker.join(); say(answers)
asking.alone('shop', 'b'); asker = threading.Thread(target=asks); asker.start(); time.sleep(0.3)
began = time.monotonic(); asking.closing('shop', 1, False); asking.closing('shop', 2, False); say(time.monotonic() - began < 0.08)
asking.closed('shop', 1); asking.closed('shop', 2); asker.join()`);
      assert.deepEqual([longest, early], [true, []]);
      assert.deepEqual([late, closes], [[{ rows: [[1]] }], true]);
    });

    test('no thread begins while the lock is held that the end of a connection of the app needs: Python has a lock for that too', async (t) => {
      const { file } = database(t);
      const [began, answers, failed, after] = await run(program, file, `
start, held = threading.Thread.start, []
def watched(thread):
    held.append(asking._room._is_owned())
    start(thread)
threading.Thread.start = watched
shop(); say([ask('${STOCK}', ['7']), held]); say([ask('${STOCK}', ['7'], keep=100), ask('${STOCK}', ['7'])])
def full(thread): raise RuntimeError("can't start new thread")
until(lambda: not threads()); threading.Thread.start = full
try: say(ask('${STOCK}', ['7']))
except RuntimeError as error: say(str(error))
threading.Thread.start = start; answer = ask('${STOCK}', ['7']); until(lambda: not asking._lines); say([answer, len(asking._lines)])`);
      assert.deepEqual([began, answers], [[{ rows: [[142]] }, [false]], [{ rows: [[142]] }, { rows: [[142]] }]]);
      assert.deepEqual([failed, after], ["can't start new thread", [{ rows: [[142]] }, 0]]);
    });

    test('a file that the app has closed is let go of when the app deletes or moves it, or a folder around it', async (t) => {
      const { file } = database(t);
      const results = await run(program, file, `
place, name = os.path.split(file)
def asked(*names):
    """Whether these end the question."""
    free, runs = threading.Event(), []
    def wait(*_):
        runs.append(1)
        free.wait(0.3)
        return [[1]]
    shop(connect=Conn, run=wait, stop=lambda _: free.set())
    asker = threading.Thread(target=ask, args=('x',)); asker.start()
    until(lambda: runs); asking.moves(names); ended = free.is_set(); asker.join()
    return ended
asking.opened('shop', 1); say(asked(file)); asking.closing('shop', 1); asking.closed('shop', 1)
say([asked(one) for one in (file, name.upper(), file.encode(), file + '-wal', place, 'other.db', place + 'x', b'\\xff')])
say(asked('other.db', file))
time.sleep(0.2); shop()
def waits(times):
    took = []
    for _ in range(times): began = time.monotonic(); ask('select 1'); took.append(time.monotonic() - began)
    return min(took) > 0.08
say([waits(5), asking.moves([file]), waits(1), waits(5)])`);
      assert.deepEqual(results, [false, [true, true, true, true, true, false, false, false], true, [false, null, true, false]]);
    });

    test('no more than 50 databases are kept, those offered longest ago go first, never one with an open question', async (t) => {
      const { file } = database(t);
      const [known] = await run(program, file, `
free = threading.Event()
def wait(*_):
    free.wait()
    return [[1]]
shop('open', connect=Conn, run=wait)
asker = threading.Thread(target=ask, args=('x',), kwargs={'db': 'open'}); asker.start()
until(threads)
for name in range(49): shop(str(name))
shop('0'); shop('new')
free.set(); asker.join()
say([ask('select 1', db=name) is not None for name in ('open', '0', '1', '2', 'new')])`);
      assert.deepEqual(known, [true, true, false, true, true]);
    });

    test('a stop that fails or does nothing frees no place: no more than three connections are ever open', async (t) => {
      const { file } = database(t);
      const results = await run(program, file, `
asking.CONNECT = asking.LIMIT = 0.3
free, opened = threading.Event(), []
def connect():
    opened.append(1)
    return Conn()
def nothing(connection): pass
def raises(connection): raise OSError('no socket')
for name, stop in zip('abcdef', (nothing, raises) * 3):
    shop(name, connect=connect, run=lambda *_: free.wait(), stop=stop)
    ask('x', db=name); ask('x', db=name)
say([len(opened), threads()]); free.set()`);
      assert.deepEqual(results, [[3, 3]]);
    });

    test('a slow stop holds up neither the answer nor a fork, and the connection is closed only after it', async (t) => {
      const { file } = database(t);
      const [answered, forked, order] = await run(program, file, `
asking.LIMIT = 0.3
log, over = [], threading.Event()
def stop(connection):
    log.append('stop begins'); over.set(); time.sleep(4); log.append('stop ends')
shop(connect=lambda: Conn(log), run=lambda *_: over.wait() and [], stop=stop)
before = time.monotonic(); ask('x'); say(time.monotonic() - before < 2)
before = time.monotonic(); asking._end_idle(); say(time.monotonic() - before < 2)
until(lambda: not threads()); say(log)`);
      assert.deepEqual([answered, forked, order], [true, true, ['stop begins', 'stop ends', 'close']]);
    });

    test('a fork waits once for all the questions that run, and has those ended first that can be', async (t) => {
      const { file } = database(t);
      const results = await run(program, file, `
def fork_with_three(stop):
    free = []
    for name in 'abc':
        over = threading.Event(); free.append(over)
        shop(name, connect=Conn, run=lambda *_, over=over: over.wait() and [], stop=stop and (lambda _, over=over: over.set()))
    askers = [threading.Thread(target=ask, args=('x',), kwargs={'db': name}) for name in 'abc']
    for asker in askers: asker.start()
    time.sleep(0.2)
    before = time.monotonic(); asking._end_idle(); say([time.monotonic() - before < (0.4 if stop else 1.2), threads() if stop else 0])
    for over in free: over.set()
    for asker in askers: asker.join()
    until(lambda: not threads()); asking._after_fork()
fork_with_three(True); fork_with_three(False)`);
      assert.deepEqual(results, [[true, 0], [true, 0]]);
    });

    test('a database that is asked about is not the first to be forgotten', async (t) => {
      const { file } = database(t);
      const results = await run(program, file, `
shop('main')
for name in range(49): shop(str(name))
ask('select 1', db='main')
shop('new'); shop('newer')
say([ask('select 1', db=name) is not None for name in ('main', '0', '1', '2')])`);
      assert.deepEqual(results, [[true, false, false, true]]);
    });

    test('a question that waits behind one that was given up gets a new connection', async (t) => {
      const { file } = database(t);
      const results = await run(program, file, `
asking.LIMIT = 0.3
free, answers = threading.Event(), []
def run(connection, sql, params):
    if sql == 'hang': free.wait()
    return [[connection.file]]
def open_file(name):
    connection = Conn()
    connection.file = name
    return connection
shop(connect=lambda: open_file('old'), run=run)
hanging = threading.Thread(target=ask, args=('hang',), kwargs={'keep': 500}); hanging.start(); time.sleep(0.1)
waiting = threading.Thread(target=lambda: answers.append(ask('x'))); waiting.start()
hanging.join()
shop(connect=lambda: open_file('new'), run=run)
free.set(); waiting.join(); say(answers)`);
      assert.deepEqual(results, [[{ rows: [['new']] }]]);
    });

    test('a database that moves to the end of the list is not missing for a moment, and one that was forgotten is not known', async (t) => {
      const { file } = database(t);
      const results = await run(program, file, `
shop()
asking._sources['shop'].unanswered = asking.PATIENCE
got = []
threads_ = [threading.Thread(target=lambda: got.append(asking.knows('shop'))), threading.Thread(target=lambda: got.append(ask('select 1'))),
    threading.Thread(target=asking.try_again, args=('shop',))]
with asking._room:
    moving = asking._sources.pop('shop')
    for thread in threads_:
        thread.start()
        time.sleep(0.1)
    asking._sources['shop'] = moving
for thread in threads_: thread.join()
say([len(sent), None not in got, True in got])
for name in range(50): shop(str(name))
say([asking.knows('shop'), asking.knows('49'), asking.knows('never')])`);
      assert.deepEqual(results, [[2, true, true], [false, true, false]]);
    });

    test('a question that only waited for its turn is no attempt, and the connection stays', async (t) => {
      const { file } = database(t);
      const results = await run(program, file, `
asking.LIMIT = 5
free, opened, answers = threading.Event(), [], {}
def connect():
    opened.append(1)
    return Conn()
def slow(connection, sql, params):
    if sql == 'first': free.wait()
    return [[sql]]
shop(connect=connect, run=slow)
def later(sql, limit):
    asking.CONNECT = limit
    thread = threading.Thread(target=lambda: answers.update({sql: ask(sql, keep=500)})); thread.start(); time.sleep(0.05)
    return thread
first = later('first', 5)
waiting = [later(str(number), 0.3) for number in range(7)]
last = later('last', 5)
for thread in waiting: thread.join()
say(asking._sources['shop'].unanswered)
free.set(); first.join(); last.join()
say([answers['first'], answers['last'], len(opened)])`);
      assert.deepEqual(results, [0, [{ rows: [['first']] }, { rows: [['last']] }, 1]]);
    });

    // Windows has no fork: the step before it is called by hand. The link waits for its answers only when our questions have been ended.
    test('before a fork our questions are ended first, none is tried again, and then the link waits for its answers', async (t) => {
      const { file } = database(t);
      const results = await run(program, file, `
over, opened, ran, joined, answers = threading.Event(), [], [], [], []
link.join_answers = lambda limit: joined.append([0 <= limit <= 0.5, threads()])
def connect():
    opened.append(1)
    return Conn()
def hang(connection, sql, params):
    ran.append(sql)
    if sql == 'first': return [[1]]
    over.wait()
    raise Exception('the connection is gone')
shop(connect=connect, run=hang, stop=lambda connection: over.set())
ask('first', keep=500)
askers = [threading.Thread(target=lambda sql=sql: answers.append(ask(sql, keep=500))) for sql in ('hangs', 'waits')]
for asker in askers:
    asker.start(); time.sleep(0.1)
before = time.monotonic(); asking._end_idle(); took = time.monotonic() - before
for asker in askers: asker.join(2)
say([took < 0.4, joined, threads()])
say([len(opened), ran, len(answers), all('error' in one for one in answers), time.monotonic() - before < 1])`);
      assert.deepEqual(results, [[true, [[true, 0]], 0], [1, ['first', 'hangs'], 2, true, true]]);
    });

    test('before a fork the open questions are given up, also while their connection is being opened, and all of it takes half a second', async (t) => {
      const { file } = database(t);
      const [results] = await run(program, file, `
free, answers, limits = threading.Event(), [], []
def connect():
    free.wait(4)
    return Conn()
shop(connect=connect)
askers = [threading.Thread(target=lambda: answers.append(ask('x'))) for _ in range(2)]
for asker in askers:
    asker.start(); time.sleep(0.1)
def join_answers(limit):
    limits.append(0 <= limit <= 0.5)
    for asker in askers: asker.join(limit)
link.join_answers = join_answers
before = time.monotonic(); asking._end_idle(); took = time.monotonic() - before
say([took < 0.9, limits, sum(asker.is_alive() for asker in askers), [one['error']['message'] for one in answers], asking._sources['shop'].unanswered, threads()])
free.set()`);
      assert.deepEqual(results, [true, [true], 0, ['timeout', 'timeout'], 0, 1]);
    });

    // start.py imports asking.py before it starts the link, and Python runs the steps before a fork in the reverse order.
    test('before a fork no thread of the tool is left, also when the link did not wait for the question', async (t) => {
      const { file } = database(t);
      const [left] = await run(program, file, `
def slow(*_):
    time.sleep(0.02)
    return [[1]]
shop(connect=Conn, run=slow)
left = 0
for round in range(20):
    go = [True]
    def collector():
        while go[0]: ask('q', keep=500)
    thread = threading.Thread(target=collector); thread.start(); time.sleep(0.013)
    go[0] = False
    if round % 2: thread.join()
    asking._end_idle(); left += threads() > 0
    thread.join(); asking._after_fork()
say(left)`);
      assert.equal(left, 0);
    });

    test('before a fork a question that waits for its turn is given up too, and none begins until the fork is over', async (t) => {
      const { file } = database(t);
      const [before, during, alone, after] = await run(program, file, `
over, opened, answers = {}, [], {}
def prepare(name):
    over[name] = threading.Event()
    def connect():
        opened.append(name)
        return Conn()
    def hang(*_):
        over[name].wait()
        raise asking.NoAnswer
    shop(name, connect=connect, run=hang, stop=lambda _: over[name].set())
for name in 'abcde': prepare(name)
asking.opened('e', 1); asking.alone('e', 'a write')
askers = [threading.Thread(target=lambda name=name: answers.update({name: ask('x', db=name)})) for name in 'abcde']
for asker in askers: asker.start(); time.sleep(0.05)
say([sorted(opened), sorted(answers)])
began = time.monotonic(); asking._end_idle(); left = threads()
for asker in askers: asker.join(2)
late = ask('x', db='a')
say([left, threads(), len(opened), [answers[name]['error']['message'] if name in answers else None for name in 'abcde'], late['error']['message'], time.monotonic() - began < 1])
asking._after_fork()
asker = threading.Thread(target=ask, args=('x',), kwargs={'db': 'e'}); asker.start(); time.sleep(0.05)
asking._end_idle(); asker.join(1); say(asker.is_alive())
asking._after_fork(); shop('a'); say(ask('${STOCK}', ['7'], db='a'))`);
      assert.deepEqual(before, [['a', 'b', 'c'], []], 'd waits for a place, and e for the app');
      assert.deepEqual(during, [0, 0, 3, Array(5).fill('timeout'), 'timeout', true]);
      assert.deepEqual([alone, after], [false, { rows: [[142]] }], 'e was the only one that waited');
    });

    test('a row goes as JSON can take it: no text is cut, long numbers are texts, bytes are left out', async (t) => {
      const { file } = database(t);
      const [{ rows: [row] }] = await run(program, file, `
shop()
say(ask("select 9007199254740992, 9007199254740993, -9007199254740993, x'00ff', 9e999, -9e999, null, 1.5, printf('%.200000c', 'x')"))`);
      assert.deepEqual(row.slice(0, 8), [9007199254740992, '9007199254740993', '-9007199254740993', { omitted: true }, 'Infinity', '-Infinity', null, 1.5]);
      assert.equal(row[8], 'x'.repeat(200_000));
    });

    test('a fork of the app gets no warning and connections of its own', { skip: process.platform === 'win32' && 'Windows has no os.fork()' }, async (t) => {
      const { file } = database(t);
      const answers = await run(program, file, `
shop(); ask('select 1', keep=500)
pid = os.fork()
say(ask('select 2'))
if pid: os.waitpid(pid, 0)
else: os._exit(0)`);
      assert.deepEqual(answers, [{ rows: [[2]] }, { rows: [[2]] }]);
    });
  });
}

// The catalog and "the value now" of one file: once from a Node app that has it open, once from a Python process that only runs the questions.
const TABLES = `
  create table products (id integer primary key, stock int, name text collate nocase, made generated always as (stock + 1));
  create table cells (id primary key, v);
  create table pair (b text, a integer, c text, primary key (a, b)) without rowid;
  create view cheap as select id, name from products;
  create trigger keeps after update on products begin update products set stock = 0 where id = new.id and new.stock < 0; end;
  insert into products (id, stock, name) values (7, 142, 'ığ€');
  insert into cells values (1, 9007199254740993), ('2', x'00'), (9007199254740993, 1e300), (1.5, 2.0), (6, ''), (7, 'a'), ('7', 'b'), (9, null);`;

const link = existsSync(path.join(root, 'src/python/_but_why/link.py'));
test('the real questions of the collector over the real link: the same catalog and values as the Node reader gives', { skip: (!BUT_WHY_PYTHON && without('BUT_WHY_PYTHON')) || (!link && 'link.py is not there yet') }, async (t) => {
  const { file, own } = database(t, TABLES);
  own.close();

  const node = await startCollector({ after: () => {} });
  const app = await startApp([process.execPath, 'test/fixtures/sqlite-steps.mjs'], { env: watchedEnv(node, root) });
  t.after(async () => { await app.stop(); await node.stop(); });
  await fetch(app.url, { method: 'POST', body: `own.it = new Database(${JSON.stringify(file)}); return own.it.prepare('select * from products').all()` });
  const { t: _, db: nodeDb, ...inNode } = await until(() => node.events.find((event) => event.t === 'catalog'), 'the catalog of the Node app');

  const collector = await startRealCollector();
  const python = spawn(BUT_WHY_PYTHON, ['-W', 'error', path.join(fixtures, 'asking_shop.py'), file],
    { stdio: 'pipe', env: { ...environment, BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token, BUT_WHY_RUN: 'run-1', BUT_WHY_ROOT: root, BUT_WHY_FILE: '' } });
  let err = '';
  python.stderr.setEncoding('utf8').on('data', (part) => { err += part; });
  t.after(async () => { await stopTree(python); await collector.close(); });

  const catalog = await until(() => collector.store.known(inNode.identity).at(-1)?.catalog, 'the catalog of the Python process');
  const { t: __, db, ...inPython } = catalog;
  assert.deepEqual(inPython, inNode);

  const cells = [['products', { id: '7' }, 'stock'], ['products', { id: '7' }, 'name'], ['products', { id: '7' }, 'made'], ['pair', { a: '1', b: 'x' }, 'c'],
    ['products', { id: '7' }, 'gone'],
    ...['1', '2', '9007199254740993', '1.5', '6', '7', '8', '9'].map((id) => ['cells', { id }, 'v'])];
  for (const [table, key, column] of cells) {
    const cell = { schema: 'main', table, key, column };
    const { value, gone, error } = await node.ask({ do: 'read', db: nodeDb, cell });
    const expected = error ? { error: error.message } : gone ? { gone: true } : { stored: value };
    const got = await collector.readNow({ db: inNode.identity, ...cell });
    // The collector writes a number that it was given as a number in its own way.
    assert.deepEqual(got, table === 'cells' && key.id === '9007199254740993' ? { stored: '1e+300' } : expected, `${table} ${column} ${key.id ?? ''}`);
  }
  assert.equal(err, '');
});
