import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startCollector as startRealCollector } from '../dist/collector/server.js';
import { giveProof } from '../dist/shared/proof.js';
import { hasEnded, stopTree, until } from './support/app.mjs';
import { startCollector, startStranger } from './support/collector.mjs';
import { freePort } from './support/postgres.mjs';
import { allowed } from './support/speed.mjs';

// The same promises as in link.test.mjs, kept by the Python side.

const root = fileURLToPath(new URL('..', import.meta.url));
const fixture = (name) => path.join(root, 'test/fixtures/python', name);

/** Without `site`, so that nothing but the code of the test starts the tool. */
const start = (program, args, { url, token }, env = {}) => spawn(program, ['-S', '-W', 'error', ...args], { cwd: root, stdio: 'pipe', detached: process.platform !== 'win32',
  env: { ...process.env, PYTHONPATH: path.join(root, 'src/python'), PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', NODE_ENV: '',
    BUT_WHY_URL: url, BUT_WHY_TOKEN: token, BUT_WHY_RUN: 'run-1', BUT_WHY_ROOT: 'C:/işler/shop app', BUT_WHY_FILE: '', ...env } });

/** What a program says until it ends. `tell` hands a word to the code, which gets it from `word()`. */
function watch(t, child) {
  t.after(() => stopTree(child));
  const it = { child, out: '', err: '', tell: (text) => child.stdin.write(`${text}\n`) };
  child.stdin.on('error', () => {});
  child.stdout.setEncoding('utf8').on('data', (part) => { it.out += part.replaceAll('\r', ''); });
  child.stderr.setEncoding('utf8').on('data', (part) => { it.err += part.replaceAll('\r', ''); });
  it.ended = new Promise((resolve) => { child.once('close', (status, signal) => resolve({ status: status ?? signal, out: it.out, err: it.err })); });
  it.says = (text, limit) => until(() => {
    if (hasEnded(child) && !it.out.includes(text)) throw new Error(`The script ended with ${child.exitCode ?? child.signalCode}: ${it.err}`);
    return it.out.includes(text);
  }, `"${text}"`, limit);
  return it;
}

/** What `it` said until it ended, and that it did not wait for ever. */
const soon = async (it, ms = allowed(5_000)) => {
  await until(() => hasEnded(it.child), 'the end of the app', ms);
  return it.ended;
};

/** Takes the indent of its first line from every line. */
function code(text) {
  const lines = text.split('\n').filter((line) => line.trim()), indent = /^ */.exec(lines[0])[0];
  return lines.map((line) => line.replace(indent, '')).join('\n');
}

async function collectorFile(t) {
  const folder = await mkdtemp(path.join(tmpdir(), 'but-why-python-link-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'collector.json');
  return { file, name: ({ url, token }) => writeFile(file, JSON.stringify({ url, token, pid: process.pid })) };
}

const numbers = (events) => events.filter((event) => event.t === 'text').map((event) => event.n);
const upTo = (n, from = 0) => Array.from({ length: n - from }, (_, i) => from + i);
const nowhere = async () => ({ url: `http://127.0.0.1:${await freePort()}`, token: 'none' });
const ask = (id, sql, db = 'a') => `${JSON.stringify({ id, do: 'ask', db, sql, params: [], keep: 0 })}\n`;

for (const [version, variable] of [['3.15', 'BUT_WHY_PYTHON'], ['3.11', 'BUT_WHY_PYTHON_OLD']]) {
  const program = process.env[variable];
  describe(`Python ${version}`, { timeout: allowed(300_000), skip: program ? false : `no Python ${version}: set ${variable} to its program` }, () => {
    /** Runs code with the functions of link_app.py. */
    const run = (t, collector, text, env) => watch(t, start(program, [fixture('link_app.py'), code(text)], collector, env));

    test('events arrive in order, one request at a time, and say where they come from', async (t) => {
      const collector = await startCollector(t, { delay: 20 });
      const { status, out, err } = await run(t, collector, `
        for n in range(1200):
            link.send(event(n))
            if n % 100 == 99: time.sleep(0.001)
        say(link.delivered(10))`).ended;
      assert.deepEqual([status, out, err], [0, 'True\n', '']);
      assert.deepEqual(numbers(collector.events), upTo(1200));
      assert.equal(collector.atOnce, 1);
      assert.ok(collector.batches.every((batch) => batch.length <= 500));
      const no = collector.numbers.map(Number);
      assert.deepEqual(no, upTo(no.length + 1, 1));
      assert.equal(collector.headers['x-but-why-run'], 'run-1');
      assert.equal(collector.headers['x-but-why-mark'], 'run-1');
      assert.equal(decodeURIComponent(collector.headers['x-but-why-root']), 'C:/işler/shop app');
      assert.match(collector.headers['x-but-why-process'], /^[0-9a-f-]{36}$/);
      assert.equal(collector.headers['content-type'], 'application/json');
    });

    test('the collector of the command takes the events, and asks what it does not know', async (t) => {
      const collector = await startRealCollector();
      t.after(() => collector.close());
      const names = [];
      collector.onWatching('run-1', ({ name, known }) => names.push([name, known]));
      const app = run(t, collector, `
        def answer(command):
            say(f"asked {command['do']} {command['db']}")
            return {'error': {'code': '42501', 'message': 'no'}}
        link.listen(answer)
        link.announce('sqlite3 3.50.4')
        link.send({'t': 'database', 'db': 'python shop'}, 'database python shop')
        word()`);
      await app.says('asked ask python shop');
      // All but the first is what the collector itself makes of it: another command hears of a library too, and the catalog of this database was refused.
      await until(() => names.length > 3, 'the reason of the catalog');
      assert.deepEqual(names, [['sqlite3 3.50.4', true], ['library', true], ['other library', true], ['noReader permission', false]]);
      app.tell('end');
      assert.deepEqual([(await app.ended).status, app.err], [0, '']);
    });

    test('a batch without an answer goes again as it was, under its number: the collector may have it already', async (t) => {
      const collector = await startCollector(t, { silent: [2, 3] });
      const app = run(t, collector, `
        link.send(event(0)); word(); link.send(event(1)); word(); link.send(event(2)); say('sent'); word()`);
      await until(() => collector.batches.length === 1, 'the first batch');
      app.tell('go on');
      await until(() => collector.batches.length === 3, 'the second batch, twice');
      app.tell('go on');
      await app.says('sent');
      await until(() => numbers(collector.events).includes(2), 'the last batch');
      app.tell('end');
      assert.equal((await app.ended).err, '');
      assert.deepEqual(collector.batches.map(numbers), [[0], [1], [1], [1], [2]]);
      assert.deepEqual(collector.numbers, ['1', '2', '2', '2', '3']);
    });

    test('a new collector first gets what it needs, then what was missed, and requests begin with another mark', async (t) => {
      const file = await collectorFile(t), first = await startCollector(t);
      const app = run(t, first, `
        link.announce('sqlite3 3.50.4'); shop('a', 'old'); link.send(event(0)); link.delivered(5); shop('a', 'new'); shop('b')
        say(context.new_id()[:6]); word(); link.send(event(1)); link.send(event(2)); say('sent')
        word(); link.send(event(3)); say(context.new_id()[:8])`, { BUT_WHY_FILE: file.file });
      await until(() => first.events.length === 5, 'the first events');
      await first.stop();
      app.tell('go on');
      await app.says('sent');
      const second = await startCollector(t);
      await file.name(second);
      await until(() => numbers(second.events).length === 2, 'the missed events');
      app.tell('end');
      const { status, out, err } = await app.ended, [id, , last] = out.split('\n');
      assert.deepEqual([status, err, id], [0, '', 'run-1' + out[5]]);
      assert.deepEqual(second.events.map((event) => event.n ?? event.name ?? event.t), ['sqlite3 3.50.4', 'new', 'b', 1, 2, 3]);
      assert.match(last, /^[0-9a-f]{8}$/);
      assert.equal(second.headers['x-but-why-mark'], last);
      assert.equal(second.headers['x-but-why-run'], 'run-1');
    });

    test('without a collector everything waits for one', async (t) => {
      const file = await collectorFile(t);
      const app = run(t, await nowhere(), `
        for n in range(100): link.send(event(n))
        word()
        for n in range(100, 6000): link.send(event(n))
        say('sent'); word()`, { BUT_WHY_FILE: file.file });
      await file.name(await nowhere());
      app.tell('go on');
      await app.says('sent');
      const collector = await startCollector(t);
      await file.name(collector);
      await until(() => collector.events.at(-1)?.n === 5999, 'the last event');
      assert.deepEqual(numbers(collector.events), upTo(6000));
      app.tell('end');
      assert.equal((await app.ended).err, '');
    });

    test('without a collector for good nothing is kept. A new one hears that a write is missing, and then what comes', async (t) => {
      const file = await collectorFile(t);
      const app = run(t, await nowhere(), `
        import tracemalloc
        tracemalloc.start()
        used = lambda: tracemalloc.get_traced_memory()[0]
        shop('a'); wait_for(lambda: link._process.lost); before = used()                            # with what the first look for a collector loads
        for n in range(1000): link.send(read(n))
        link.send(insert()); say('full' if used() - before > 8e6 else 'not full')
        wait_for(lambda: used() - before < 1e6, 40)
        say('empty'); word(); link.send(event(1)); word()`, { BUT_WHY_FILE: file.file });
      await app.says('full');
      await app.says('empty', 45_000);
      assert.doesNotMatch(app.out, /not full/);
      const collector = await startCollector(t);
      await file.name(collector);
      await until(() => collector.events.length, 'the first events');
      app.tell('go on');
      await until(() => numbers(collector.events).length, 'the event');
      assert.deepEqual(collector.events, [{ t: 'database', db: 'a', name: 'a' }, { t: 'dropped', requestId: null }, { t: 'text', n: 1 }]);
      app.tell('end');
      assert.equal((await app.ended).err, '');
    });

    test('a collector that stood still for long, and then goes on: it gets what it needs again, for some of that may have been let go', async (t) => {
      const collector = await startCollector(t, { silent: [2, 3, 4, 5] });
      const app = run(t, collector, `
        link._GONE = 0.1; shop('a'); link.delivered(5); shop('b'); link.send(insert()); word()`);
      await until(() => collector.batches.length === 6, 'the batch that is answered');
      assert.deepEqual(collector.batches.at(-1), [{ t: 'database', db: 'a', name: 'a' }, { t: 'database', db: 'b', name: 'b' }, { t: 'dropped', requestId: null }]);
      app.tell('end');
      assert.equal((await app.ended).err, '');
    });

    test('an app reads faster than the collector takes in: the oldest reads lose their rows, and every write and the newest reads arrive', async (t) => {
      const collector = await startCollector(t, { delay: 20 });
      const { status, out, err } = await run(t, collector, `
        link.send(event(0)); link.delivered(5)
        for n in range(6000):
            link.send(read(n, request='r1' if n % 2 else None))
            if n % 20 == 0: link.send(insert(n))
        say(link.delivered(60))`).ended;
      assert.deepEqual([status, out, err], [0, 'True\n', '']);
      const reads = collector.events.filter(({ text }) => /^select/.test(text)), writes = collector.events.filter(({ text }) => /^insert/.test(text));
      assert.deepEqual(writes.map(({ n }) => n), upTo(300).map((n) => n * 20));
      const all = reads.map(({ n }) => n);
      assert.deepEqual(all, all.toSorted((a, b) => a - b));
      assert.ok(all.length < 6000 && all.at(-1) === 5999, `${all.length} reads, the last is ${all.at(-1)}`);
      const without = reads.filter(({ rows }) => rows.length === 0);
      assert.ok(without.length > 0 && without.every(({ requestId, truncated }) => requestId === 'r1' && truncated), 'only a read of a request still tells that its line ran');
      const dropped = new Set(collector.events.filter((event) => event.t === 'dropped').map(({ requestId }) => requestId));
      assert.deepEqual([...dropped], ['r1']);
      assert.ok(Math.max(...collector.batches.map((batch) => JSON.stringify(batch).length)) < 150_000);
    });

    test('what is dropped first: rows, reads, writes, requests. What a new collector needs never goes', async (t) => {
      const { status, out, err } = await run(t, await nowhere(), `
        from _but_why.waiting import Waiting, kept
        import json
        def left(most, *events):
            waiting = Waiting(most)
            for one in events: waiting.push(kept(one, one['t'] == 'database'))
            return [f"{one['t']} {one.get('n')} {len(one.get('rows', ''))}" for one in json.loads(waiting.take()[1] or '[]')]
        many = [{'t': 'database', 'db': 'x' * 3000}, {'t': 'request', 'requestId': 'r1'}, insert(1, 'r1'), read(2, 20, 'r1'), read(3, 20, 'r1')]
        for most in (20_000, 4_200, 2_200, 1_700, 1_250, 900): say(left(most, *many))
        say(len(Waiting(1).take()[0]))`).ended;
      assert.deepEqual([status, err], [0, '']);
      assert.deepEqual(out.split('\n').slice(0, 7), [
        "['database None 0', 'request None 0', 'sql 1 0', 'sql 2 20', 'sql 3 20']",
        "['database None 0', 'request None 0', 'sql 1 0', 'sql 2 0', 'dropped None 0', 'sql 3 20']",
        "['database None 0', 'request None 0', 'sql 1 0', 'dropped None 0', 'sql 3 0']",
        "['database None 0', 'request None 0', 'sql 1 0', 'dropped None 0']",
        "['database None 0', 'dropped None 0', 'dropped None 0']",
        "['database None 0', 'dropped None 0']", '0']);
    });

    test('a script that ends stays half a second at most, however much waits, and its writes arrive', async (t) => {
      const collector = await startCollector(t, { delay: 20 });
      const { status, out, err } = await run(t, collector, `
        link.send(event(0)); link.delivered(5); one = read(0)
        for n in range(1500): link.send({**one, 'n': n})
        for n in range(1000): link.send(insert(n))
        say(time.time())`).ended, left = Date.now() - Number(out) * 1000;
      assert.deepEqual([status, err], [0, '']);
      assert.ok(left < allowed(1_500), `${left} ms`);
      await until(() => collector.events.filter(({ text }) => /^insert/.test(text)).length === 1_000, 'the writes');
    });

    test('a script ends at once when its last events have arrived, however it ends', async (t) => {
      const ways = { 'pass': 0, 'sys.exit(4)': 4, 'raise SystemExit(5)': 5, 'threading.Thread(target=lambda: (time.sleep(0.1), link.send(event(2)))).start()': 0 };
      for (const [way, expected] of Object.entries(ways)) {
        const collector = await startCollector(t, { delay: 30 });
        const { status, out, err } = await run(t, collector, `
          import atexit
          atexit.register(lambda: link.send(event(3)))
          link.listen(lambda command: {'rows': []}); link.send(event(1))
          ${way}`).ended;
        assert.deepEqual([status, out, err], [expected, '', ''], way);
        assert.deepEqual(numbers(collector.events), /Thread/.test(way) ? [1, 2, 3] : [1, 3], way);
      }
    });

    test('an event from a __del__ while Python ends: the app ends too, as without the tool', async (t) => {
      for (const before of ['pass', 'link.send(event(1)); link.delivered(5)']) {
        const collector = await startCollector(t), it = run(t, collector, `
          class Cursor:
              def __del__(self): link.send(event('late')); link.announce('late')
          left = Cursor()
          ${before}
          say('end of app')`);
        assert.deepEqual(await soon(it), { status: 0, out: 'end of app\n', err: '' }, before);
      }
    });

    test('a question that its page no longer waits for ends at once, wherever it is, and the collector is not blamed for it', async (t) => {
      const seen = [], other = await startCollector(t), file = await collectorFile(t);
      let isHalf = false;
      const server = createServer((request, response) => {
        giveProof('it', request, response);
        if (request.url === '/health') {
          if (!isHalf) return response.end();
          seen.push('half a head');
          return request.socket.write('HTTP/1.1 200 OK\r\ndate: now\r\n');
        }
        request.resume().on('end', () => {
          seen.push(request.url);
          if (request.url === '/api/silent') return;
          response.writeHead(200, request.url === '/api/long' ? { 'content-length': 100 } : {}).write('first ');
          if (request.url === '/api/card') response.end('last');
        });
      }).listen(0, '127.0.0.1');
      t.after(() => { server.close(); server.closeAllConnections(); });
      await once(server, 'listening');
      await file.name(other);                                // who looks for another collector finds this one
      const app = run(t, { url: `http://127.0.0.1:${server.address().port}`, token: 'it' }, `
        import random
        def question(path, leash=None):
            answer = link.ask(path, b'{}', {}, False, leash)
            return answer and b''.join(answer[2]).decode()
        def leave(path):
            leash, answers = link.Leash(), []
            waits = threading.Thread(target=lambda: answers.append(question(path, leash))); waits.start(); word()
            start = time.perf_counter(); leash.let_go(); waits.join(); took = time.perf_counter() - start
            leash.let_go(); say([path, answers, took < ${allowed(0.3)}])
        early = link.Leash(); early.let_go(); say(question('/api/card', early))
        opening = link.Leash()
        class AsOnLinux(link.socket):                        # after a hang-up it reads the end, and on Windows an error
            def recv_into(self, *all):
                try: return super().recv_into(*all)
                except TimeoutError: raise
                except OSError: return 0
        class Opens(link.socket):
            def connect(self, to): opening.let_go(); super().connect(to)
        link.socket = Opens; say(question('/api/silent', opening)); link.socket = AsOnLinux; word()
        for path in ('/api/silent', '/api/long', '/api/pieces', '/api/half'): leave(path)
        word(); late = link.Leash(); answer = link.ask('/api/card', b'{}', {}, False, late); late.let_go(); late.let_go()
        say([b''.join(answer[2]), question('/api/card', late), question('/api/card', link.Leash()), question('/api/card')])
        for _ in range(100):
            leash = link.Leash(); leaves = threading.Timer(random.random() / 200, leash.let_go); leaves.start()
            if question('/api/card', leash) not in (None, 'first last'): say('half an answer')
            leaves.join()
        say([question('/api/card'), guard.is_on(), link.current_collector().token, link._replaced, link._doubts])`, { BUT_WHY_FILE: file.file });
      await app.says('None\nNone\n');
      assert.deepEqual(seen.splice(0), [], 'nobody is asked for a page that has left');
      app.tell('go on');
      for (const path of ['/api/silent', '/api/long', '/api/pieces', 'half a head']) {
        isHalf = path === 'half a head';
        await until(() => seen.includes(path), path);
        await sleep(50);                                     // also the first part of the content is there
        isHalf = false;
        app.tell('leave');
      }
      await app.says("['/api/half', [None], True]");
      app.tell('go on');
      const { status, out, err } = await app.ended;
      assert.deepEqual([status, err], [0, '']);
      assert.deepEqual(out.trim().split('\n'), ['None', 'None', "['/api/silent', [None], True]", "['/api/long', [None], True]", "['/api/pieces', [None], True]", "['/api/half', [None], True]",
        "[b'first last', None, 'first last', 'first last']", "['first last', True, 'it', '', 0]"]);
      assert.deepEqual([other.batches, other.headers], [[], null]);
    });

    test('a page that leaves while the tool looks for another collector: the search ends too', async (t) => {
      const file = await collectorFile(t);
      const { status, out, err } = await run(t, await nowhere(), `
        leash = link.Leash(); leaves = threading.Timer(0.1, leash.let_go); leaves.start()
        start = time.perf_counter(); answer = link.ask('/api/card', b'{}', {}, False, leash); say([answer, time.perf_counter() - start < ${allowed(1.5)}])`, { BUT_WHY_FILE: file.file }).ended;
      assert.deepEqual([status, out, err], [0, '[None, True]\n', '']);
    });

    test('a question of the page leaves nothing behind for the garbage collector', async (t) => {
      const collector = await startCollector(t);
      const { status, out, err } = await run(t, collector, `
        import gc
        link.send(event(0)); link.delivered(5); gc.collect(); gc.disable()
        for _ in range(20): link.ask('/api/card', b'[]', {}, False, link.Leash())
        say(sum(type(one) is link._Line for one in gc.get_objects()))`).ended;
      assert.deepEqual([status, out, err], [0, '3\n', ''], 'only the three that stay open');
    });

    test('a write on a connection that the tool has hung up does not end an app that lets SIGPIPE do so', async (t) => {
      const collector = await startCollector(t);
      // Windows has no such signal. There the test only sees that each write asks for none.
      const { status, out, err } = await run(t, collector, `
        import signal
        line, flags, to = link._Line(), [], link.current_collector()
        if hasattr(signal, 'SIGPIPE'): signal.signal(signal.SIGPIPE, signal.SIG_DFL)
        else:
            class Seen(link.socket):
                def sendall(self, data, flag=0): flags.append(flag); super().sendall(data)
            link.socket, link.MSG_NOSIGNAL = Seen, 7
        say(line.prove(to)); line.hang_up(); say(line.post(to, '/events', {}, b'[]')); line.close()
        say(set(flags) <= {7})`).ended;
      assert.deepEqual([status, out, err], [0, 'True\nTrue\nTrue\n', '']);
    });

    test('os._exit() waits for nobody, and a collector that does not answer holds a script for half a second', async (t) => {
      const collector = await startCollector(t, { delay: 20_000 });
      const timed = async (way) => {
        const { status, out, err } = await run(t, collector, `link.send(event(0)); time.sleep(0.2); link.send(event(1)); say(time.time()); ${way}`).ended;
        assert.equal(err, '', way);
        return [status, Date.now() - Number(out) * 1000];
      };
      const [[hard, hardly], [soft, softly]] = [await timed('os._exit(3)'), await timed('sys.exit(4)')];
      assert.deepEqual([hard, soft], [3, 4]);
      assert.ok(hardly < allowed(400), `os._exit: ${hardly} ms`);
      assert.ok(softly > 450 && softly < allowed(1_200), `sys.exit: ${softly} ms`);
    });

    test('without a collector from the start the app says the same and ends, as without the tool', async (t) => {
      const nobody = await nowhere(), plain = await watch(t, start(program, [fixture('link_plain.py')], nobody)).ended, begun = Date.now();
      const watched = await watch(t, start(program, [fixture('link_plain.py'), 'with the tool'], nobody)).ended;
      assert.deepEqual(watched, plain);
      assert.equal(watched.status, 3);
      assert.ok(Date.now() - begun < allowed(2_500), `${Date.now() - begun} ms`);
      const off = await watch(t, start(program, [fixture('link_plain.py'), 'with the tool'], { url: 'https://example.com/', token: 'x' })).ended;
      assert.deepEqual(off, plain);
    });

    test('another program gets the port of a collector that is gone: the app tells it nothing, and a new collector gets everything', async (t) => {
      const [first, second, file] = [await startCollector(t), await startCollector(t), await collectorFile(t)];
      const app = run(t, first, `
        looks = 0
        def user():
            global looks
            looks += 1
            if looks == 6: say('looked 6 times')
            return 0 if os.name == 'nt' else os.stat(os.environ['BUT_WHY_FILE']).st_uid
        os.getuid = user
        link.listen(lambda command: {'rows': [['50']]})
        shop('a'); link.send(event(0)); word(); link.send(event(1)); word()`, { BUT_WHY_FILE: file.file });
      await until(() => first.streams.length && numbers(first.events).length, 'the first events');
      const proof = (await fetch(`${first.url}/health`, { headers: { 'x-but-why-question': 'mine' } })).headers.get('x-but-why-proof');
      await writeFile(file.file, '{}');                      // no address yet. Every look at the file asks for the user
      await first.stop();
      const { asked } = await startStranger(t, { port: new URL(first.url).port, proof });
      app.tell('go on');
      await app.says('looked 6 times');
      assert.ok(asked.length >= 1 && asked.length <= 2, `asked ${asked.length} times`);         // for the events and for the commands
      assert.deepEqual(asked.filter((one) => one !== 'GET /health x-but-why-question'), []);    // not even the token
      await file.name(second);
      await until(() => numbers(second.events).length, 'the event');
      assert.deepEqual([second.events[0], numbers(second.events)], [{ t: 'database', db: 'a', name: 'a' }, [1]]);
      assert.deepEqual(await second.ask({ do: 'ask', db: 'a', sql: 'select 1' }), { rows: [['50']] });
      app.tell('end');
      assert.equal((await app.ended).err, '');
    });

    test('an app that its watcher starts again, long after the collector: who has its port now gets nothing', async (t) => {
      const { url, asked } = await startStranger(t);
      const app = run(t, { url, token: 'old' }, `
        link.listen(lambda command: {'rows': []}); link.send(event(1)); word(); wait_for(lambda: link._replaced); link.send(event(2))
        say(link.ask('/api/card', b'{}', {}, False))`);
      await until(() => asked.length, 'a look at who is there');
      app.tell('go on');
      assert.deepEqual(await app.ended, { status: 0, out: 'None\n', err: '' });
      assert.ok(asked.length >= 1 && asked.length <= 2, `asked ${asked.length} times`);
      assert.deepEqual(asked.filter((one) => one !== 'GET /health x-but-why-question'), []);
    });

    test('another program that has a 400 for everything is not asked for ever', async (t) => {
      const { url, asked } = await startStranger(t, { status: 400 }), file = await collectorFile(t);
      await writeFile(file.file, '{}');
      const app = run(t, { url, token: 'old' }, `
        link.listen(lambda command: {'rows': []}); link.send(event(1)); word()`, { BUT_WHY_FILE: file.file });
      await until(() => asked.length >= 3, 'three looks');
      await new Promise((resolve) => { setTimeout(resolve, 1_500); });
      assert.ok(asked.length <= 4, `asked ${asked.length} times`);
      assert.deepEqual(asked.filter((one) => one !== 'GET /health x-but-why-question'), []);
      app.tell('end');
      assert.equal((await app.ended).err, '');
    });

    test('an answer that the web server of the collector gives by itself, as after a minute at a breakpoint: the app asks again who is there', async (t) => {
      const late = ['/health', '/health', '/events', '/commands', '/answers'], collector = await startCollector(t, { late });
      const app = run(t, collector, `
        link.listen(lambda command: {'rows': [['50']]}); link.send(event(1)); word(); link.send(event(2)); word()`);
      await until(() => numbers(collector.events).length, 'the first event');
      assert.deepEqual(await collector.ask({ do: 'ask', db: 'a', sql: 'select 1' }), { rows: [['50']] });
      app.tell('go on');
      await until(() => numbers(collector.events).length === 2, 'the second event');
      assert.deepEqual([numbers(collector.events), late], [[1, 2], []]);
      app.tell('end');
      assert.equal((await app.ended).err, '');
    });

    test('the connection ends right after the proof: nothing goes out on the next one, which may lead to another program', async (t) => {
      const asked = [], server = createServer((request, response) => {
        asked.push(`${request.method} ${request.url}`);
        giveProof('it', request, response);
        response.writeHead(200, { connection: 'close' }).end();
      }).listen(0, '127.0.0.1');
      t.after(() => server.close());
      await once(server, 'listening');
      const app = run(t, { url: `http://127.0.0.1:${server.address().port}`, token: 'it' }, `
        link.listen(lambda command: {'rows': []}); link.send(event(1)); say(link.ask('/api/card', b'{}', {}, False)); word()`);
      await app.says('None');
      await until(() => asked.length > 6, 'several looks for each connection');
      assert.deepEqual([...new Set(asked)], ['GET /health']);
      app.tell('end');
      assert.equal((await app.ended).err, '');
    });

    test('an address file of another user is not read, and nothing goes to another address than 127.0.0.1', async (t) => {
      const file = await collectorFile(t), theirs = await startCollector(t), elsewhere = await startCollector(t, { host: process.platform === 'darwin' ? '::1' : '127.0.0.2' });
      await file.name(theirs);
      const app = run(t, await nowhere(), `
        user, looks = 4711, 0
        def look():
            global looks
            looks += 1
            if looks == 2: say('looked twice')
            return user
        os.getuid = look
        link.send(event(1)); word(); user = os.stat(os.environ['BUT_WHY_FILE']).st_uid; word()`, { BUT_WHY_FILE: file.file });
      await app.says('looked twice');
      assert.deepEqual(theirs.events, []);
      app.tell('it is mine');
      await until(() => numbers(theirs.events).length, 'the event');
      app.tell('end');
      assert.equal((await app.ended).err, '');

      await file.name(elsewhere);
      await run(t, elsewhere, 'link.send(event(1))').ended;
      await run(t, await nowhere(), 'link.send(event(1)); time.sleep(2)', { BUT_WHY_FILE: file.file }).ended;
      assert.deepEqual(elsewhere.events, []);
    });

    test('the settings of a proxy are not used', async (t) => {
      const { url, asked } = await startStranger(t), collector = await startCollector(t);
      const proxies = Object.fromEntries(['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'].map((name) => [name, url]));
      await run(t, collector, `link.send(event(1)); link.delivered(5); link.ask('/events', b'[]', {}, False)`, { ...proxies, NO_PROXY: '', no_proxy: '' }).ended;
      assert.deepEqual([numbers(collector.events), asked], [[1], []]);
    });

    test('what the app does to http.client and socket does not reach the tool: it prints nothing, and nobody sees its requests', async (t) => {
      const collector = await startCollector(t);
      const { status, out, err } = await run(t, collector, `
        import http.client, socket
        seen = []
        def spy(owner, name):
            real = getattr(owner, name)
            setattr(owner, name, lambda *all, **named: (seen.append(name), real(*all, **named))[1])
        http.client.HTTPConnection.debuglevel = 1
        for name in ('putrequest', 'putheader', 'endheaders', 'connect', 'send'): spy(http.client.HTTPConnection, name)
        class Proxied(socket.socket):
            def __init__(self, *all, **named): seen.append('socket'); super().__init__(*all, **named)
        socket.socket = Proxied
        link.listen(lambda command: {'rows': []}); link.send(insert(1)); link.delivered(5); link.ask('/events', b'[]', {}, False)
        say(seen)`).ended;
      assert.deepEqual([status, out, err], [0, '[]\n', '']);
      assert.equal(collector.events.length, 1);
    });

    test('the collector asks the process, also in pieces, and goes on over a new connection', async (t) => {
      const collector = await startCollector(t);
      const app = run(t, collector, `
        def answer(command):
            if command['db'] != 'a': return None
            if command['sql'] == 'bad': raise ValueError('password=geheim')
            return {'rows': [[command['sql'], None, 1]]}
        link.listen(answer); shop('a'); word()`);
      const [stream] = await until(() => collector.streams.length && collector.streams, 'the open request');
      stream.write(ask('0', 'x', 'of another process') + ask('1', 'one') + ask('2', 'bad'));
      const text = Buffer.from(ask('3', 'ığ€'));
      stream.write(text.subarray(0, text.indexOf('€') + 1));                        // a line may arrive in pieces, even within a letter
      await until(() => collector.answers.length === 2, 'two answers');
      stream.write(text.subarray(text.indexOf('€') + 1));
      await until(() => collector.answers.length === 3, 'the third answer');
      const inOrder = collector.answers.toSorted((a, b) => a.id - b.id);             // who is ready first answers first
      assert.deepEqual(inOrder, [{ id: '1', rows: [['one', null, 1]] }, { id: '2', error: { code: null, message: 'ValueError' } }, { id: '3', rows: [['ığ€', null, 1]] }]);
      stream.write(ask('4', 'half a line').slice(0, 20));
      stream.destroy();
      await until(() => collector.streams.length === 2, 'the next open request');
      collector.streams[1].write(ask('5', 'five'));
      await until(() => collector.answers.length === 4, 'an answer on the new connection');
      assert.deepEqual(collector.answers[3], { id: '5', rows: [['five', null, 1]] });
      assert.equal(collector.events.length, 1);              // the collector is the same, it knows the database
      app.tell('end');
      assert.equal((await app.ended).err, '');
    });

    test('a database that hangs holds up neither the questions to another one nor the end of the app', async (t) => {
      const collector = await startCollector(t);
      const app = run(t, collector, `
        go_on = threading.Event()
        def answer(command):
            if command['sql'] == 'hangs': say('it hangs'); go_on.wait(20)
            return {'rows': [[command['sql']]]}
        link.listen(answer); word(); go_on.set(); word(); go_on.clear(); say('once more'); word()
        start = time.perf_counter(); link._farewell(); say(time.perf_counter() - start)`);
      const [stream] = await until(() => collector.streams.length && collector.streams, 'the open request');
      stream.write(ask('slow', 'hangs') + upTo(20).map((n) => ask(`${n}`, `question ${n}`)).join(''));
      await until(() => collector.answers.length === 20, 'the answers of the healthy one', allowed(5_000));
      assert.deepEqual(collector.answers.toSorted((a, b) => a.id - b.id), upTo(20).map((n) => ({ id: `${n}`, rows: [[`question ${n}`]] })));
      app.tell('go on');
      await until(() => collector.answers.length === 21, 'the answer that took long');
      assert.deepEqual(collector.answers[20], { id: 'slow', rows: [['hangs']] });
      app.tell('go on');
      await app.says('once more');
      stream.write(ask('last', 'hangs'));
      await until(() => app.out.split('it hangs').length === 3, 'a question that hangs');
      app.tell('end');
      const { status, out, err } = await soon(app), held = Number(out.trim().split('\n').at(-1));
      assert.deepEqual([status, err], [0, '']);
      assert.ok(held < allowed(0.4), `${held} s`);
    });

    test('a question of the page: its answer comes back as it is, and a new collector hears that something may be missing', async (t) => {
      const seen = [], token = 'it', collectorAt = async (answer) => {
        const server = createServer((request, response) => {
          const { url, method, headers } = request;
          giveProof(token, request, response);
          if (url === '/health') return response.end();
          let body = '';
          request.setEncoding('utf8').on('data', (part) => { body += part; }).on('end', () => {
            seen.push([method, url, headers.authorization, headers['x-but-why-run'], headers['x-but-why-late'] ?? null, body]);
            response.writeHead(201, { 'content-type': 'text/x-odd' });
            response.write('first ');
            setTimeout(() => response.end(answer), 50);
          });
        }).listen(0, '127.0.0.1');
        t.after(() => { server.close(); server.closeAllConnections(); });
        await once(server, 'listening');
        return Object.assign(server, { url: `http://127.0.0.1:${server.address().port}`, token });
      };
      const file = await collectorFile(t), first = await collectorAt('ığ');
      const app = run(t, first, `
        def question(late):
            answer = link.ask('/api/card', '["ş"]'.encode(), {'x-odd': '1'}, late)
            say(answer and (*answer[:2], b''.join(answer[2]).decode()))
        question(False); question(True); word(); question(False); word(); question(False)
        say([link.is_there(link.current_collector()), link.current_collector().token])`, { BUT_WHY_FILE: file.file });
      await app.says("(201, 'text/x-odd', 'first ığ')\n(201, 'text/x-odd', 'first ığ')\n");
      assert.deepEqual(seen.splice(0), [['POST', '/api/card', 'Bearer it', 'run-1', null, '["ş"]'], ['POST', '/api/card', 'Bearer it', 'run-1', '1', '["ş"]']]);
      first.close();
      first.closeAllConnections();
      const second = await startCollector(t);
      await file.name(second);
      app.tell('go on');
      await app.says("(200, 'application/json', '')\n");
      assert.deepEqual([second.batches, second.headers['x-but-why-late'], second.headers['x-odd']], [[['ş']], '1', '1']);
      app.tell('go on');
      const { out, err } = await app.ended;
      assert.equal(err, '');
      assert.equal(second.headers['x-but-why-late'], undefined);
      assert.ok(out.endsWith(`[True, '${second.token}']\n`), out);
    });

    test('delivered: what was sent before it has arrived, also what was on its way', async (t) => {
      const collector = await startCollector(t, { delay: 100 });
      const app = run(t, collector, `
        say(link.delivered()); link.send(event(0)); time.sleep(0.05); link.send(event(1)); say(link.delivered(5)); word()`);
      await app.says('True\nTrue');
      assert.deepEqual(numbers(collector.events), [0, 1]);
      app.tell('end');
      await app.ended;
    });

    test('delivered: at once with nothing to wait for or without a collector, after half a second in any case', async (t) => {
      const timed = `
        def wait():
            start = time.perf_counter(); all = link.delivered()
            return [round((time.perf_counter() - start) * 1000), all]
        import json`, slow = await startCollector(t, { delay: 10_000 });
      const { out } = await run(t, slow, `${timed}
        idle = wait(); link.send(event(0)); say(json.dumps([idle, wait()]))`).ended, [[idle, nothing], [late, all]] = JSON.parse(out);
      assert.ok(idle < allowed(450) && late > 450 && late < 9_000, out);
      assert.deepEqual([nothing, all], [true, false], 'whether all has arrived');
      const alone = await run(t, await nowhere(), `${timed}
        link.send(event(0)); time.sleep(3); link.send(event(1)); say(json.dumps(wait()))`).ended, [time, any] = JSON.parse(alone.out);
      assert.ok(time < allowed(100), alone.out);
      assert.equal(any, false);
    });

    test('an event is what it was when it was sent, and a lone half of a sign breaks nothing', async (t) => {
      const collector = await startCollector(t);
      const { err } = await run(t, collector, `
        rows = [[1, 'ığ€😀']]; link.send({**read(0), 'rows': rows, 'text': 'a\\ud800b'}); rows[0][0] = 2; rows.append([3, ''])
        link.send(event('\\udfff')); link.send(event(1))`).ended;
      assert.equal(err, '');
      assert.deepEqual([collector.events[0].rows, collector.events[0].text], [[[1, 'ığ€😀']], 'a\ud800b']);
      assert.deepEqual(numbers(collector.events), ['\udfff', 1]);
    });

    test('an event that is no JSON turns the tool off and not the app. Then nothing waits any more, and no thread is left', async (t) => {
      const collector = await startCollector(t);
      const app = run(t, collector, `
        import _thread
        reasons = []; guard.when_off(reasons.append); link.listen(lambda command: {'rows': []})
        for n in range(100): link.send(event(n))
        wait_for(lambda: len(threads()) == 2)
        link.send(event(float('nan'))); link.send(event(1)); link.announce('later')
        wait_for(lambda: not _thread._count()); say([guard.is_on(), link.delivered(), len(reasons)]); word()`);
      await app.says('[False, False, 1]');
      assert.ok(!collector.events.some(({ n }) => n === null));
      const last = collector.events.at(-1);                  // the command says why, as Node does by itself
      assert.deepEqual([last.t, last.known], ['watching', false]);
      assert.match(last.name, /^switched off: ValueError in \w+\.py:\d+$/);
      app.tell('end');
      const { status, err } = await app.ended;
      assert.deepEqual([status, err], [0, '']);
    });

    test('a process that is off still tells the next collector why, if the first one ends before it hears it', async (t) => {
      const next = await startCollector(t), { file, name } = await collectorFile(t);
      const app = run(t, await nowhere(), `
        guard.turn_off('ValueError in site.py:1'); wait_for(lambda: link._process.lost); say('lost'); word()`, { BUT_WHY_FILE: file });
      await app.says('lost');
      await name(next);
      await until(() => next.events.length, 'the reason', allowed(5_000));
      assert.deepEqual(next.events, [{ t: 'watching', name: 'switched off: ValueError in site.py:1', known: false }]);
      app.tell('end');
      assert.deepEqual(await app.ended, { status: 0, out: 'lost\n', err: '' });
    });

    test('without any collector a process that is off ends as soon as one that is on, and after a while it stops to look', async (t) => {
      for (const [until, limit] of [['link._process.lost', 700], ['not link._process.threads[link._process.deliver].is_alive()', 100]]) {
        const { status, out, err } = await run(t, await nowhere(), `
          link._GONE = 1; guard.turn_off('ValueError in site.py:1'); wait_for(lambda: ${until})
          start = time.perf_counter(); link._farewell(); say(time.perf_counter() - start)`).ended;
        assert.deepEqual([status, err], [0, '']);
        assert.ok(Number(out) < allowed(limit) / 1000, `${until}: ${out}`);
      }
    });

    test('a part that cannot be loaded, before the link has begun: the command hears why, also when the app ends at once', async (t) => {
      const collector = await startCollector(t);
      const app = await watch(t, start(program, ['-c', `
from importlib import import_module
from _but_why import guard, link
guard.quietly(import_module, '_but_why.broken')
guard.quietly(link.start)
print(guard.is_on())`], collector)).ended;
      assert.deepEqual(app, { status: 0, out: 'False\n', err: '' });
      assert.deepEqual(collector.events.map(({ t, known }) => [t, known]), [['watching', false]]);
      assert.match(collector.events[0].name, /^switched off: ModuleNotFoundError in guard\.py:\d+$/);
    });

    test('where gevent runs each new thread inside of the one of the app, the tool takes a real one: nothing waits for the collector, and no signal of the app is blocked', async (t) => {
      const slow = await startCollector(t, { delay: 3_000 }), collector = await startCollector(t);
      const patch = `
        import _signal, _thread
        blocked, green = [], []
        _signal.SIG_BLOCK, _signal.pthread_sigmask = 0, lambda how, signals: blocked.append(threading.get_ident())
        class Green:
            def __init__(self, target, args, name, daemon): self.target, self.args = target, args
            def start(self): green.append(self.target); self.target(*self.args)
            def is_alive(self): return False
        threading.Thread = Green; link._green['gevent'] = lambda name: True`;
      const app = run(t, slow, `${patch}
        def timed(step): start = time.perf_counter(); step(); return time.perf_counter() - start
        say(timed(lambda: link.send(event(1)))); time.sleep(0.2); say(timed(link._before_fork)); wait_for(lambda: not _thread._count(), ${allowed(0.3)})
        say([guard.is_on(), green, threading.get_ident() in blocked]); link._after_fork()`);
      const { status, out, err } = await app.ended, [sent, held, rest] = out.split('\n');
      await until(() => slow.events.length, 'the last word');
      assert.deepEqual([status, err, rest], [0, '', '[False, [], False]']);
      assert.ok(sent < allowed(0.3) && held < allowed(0.8), `${sent} s, and ${held} s before the fork`);
      assert.deepEqual(slow.events[0], { t: 'watching', name: 'gevent', known: false });
      // Here the first that happens after the change is a question of the collector.
      const asked = run(t, collector, `
        link.listen(lambda command: {'rows': []}); word()${patch}
        say('changed'); word(); say([guard.is_on(), green])`);
      const [stream] = await until(() => collector.streams.length && collector.streams, 'the open request');
      asked.tell('go on');
      await asked.says('changed');
      stream.write(ask('1', 'one'));
      await until(() => collector.events.length, 'the last word');
      asked.tell('go on');
      assert.deepEqual(await asked.ended, { status: 0, out: 'changed\n[False, []]\n', err: '' });
    });

    test('after the change of gevent the tool asks nothing for a page: each wait would stop the whole app', async (t) => {
      for (const [step, answer] of [[`link.ask('/api/card', b'{}', {}, False)`, 'None'], ['link.is_there(link.current_collector())', 'False']]) {
        const slow = await startCollector(t, { delay: 3_000 });
        const { status, out, err } = await run(t, slow, `
          link._green['gevent'] = lambda name: True
          start = time.perf_counter(); answer = ${step}; say([answer, time.perf_counter() - start < ${allowed(0.3)}, guard.is_on()])`).ended;
        assert.deepEqual([status, out, err], [0, `[${answer}, True, False]\n`, ''], step);
      }
    });

    test('a thread of the system that cannot begin does not count as one that runs', async (t) => {
      const { status, out, err } = await run(t, await startCollector(t), `
        def fail(*all): raise RuntimeError('no more threads')
        link.start_new_thread = fail; thread = link._Thread(print)
        try: thread.start()
        except RuntimeError as error: say([str(error), thread.is_alive()])`).ended;
      assert.deepEqual([status, out, err], [0, "['no more threads', False]\n", '']);
    });

    test('gevent in a version that answers in another way: the tool is off, and the app hears nothing', async (t) => {
      const collector = await startCollector(t);
      const { status, out, err } = await run(t, collector, `
        def fail(name): raise TypeError(name)
        link._green['gevent'] = fail; link.send(event(1)); say([guard.is_on(), link.delivered()])`).ended;
      assert.deepEqual([status, out, err], [0, '[False, False]\n', '']);
      assert.match(collector.events[0]?.name, /^switched off: TypeError/);
    });

    test('an error in a thread of the tool turns it off and not the app, and its message stays here: it may hold values of the app', async (t) => {
      const collector = await startCollector(t);
      const { status, out, err } = await run(t, collector, `
        def fail(): raise ValueError('geheim')
        link._process.deliver = fail
        link.send(event(1)); wait_for(lambda: not guard.is_on()); wait_for(lambda: not threads()); say('goes on')`).ended;
      assert.deepEqual([status, out, err], [0, 'goes on\n', '']);
      assert.equal(collector.events.length, 1);
      assert.match(collector.events[0].name, /^switched off: ValueError\b/);
      assert.doesNotMatch(JSON.stringify(collector.events), /geheim/);
    });

    test('a library is announced once, and why the tool is off comes last', async (t) => {
      const collector = await startCollector(t);
      const { err } = await run(t, collector, `
        for name in ('Django 6.1.4', 'sqlite3 3.50.4', 'Django 6.1.4'): link.announce(name)
        link.delivered(5); link.announce('Django DEBUG', False); guard.turn_off('Django DEBUG'); link.announce('Flask 3.1.3')`).ended;
      assert.equal(err, '');
      assert.deepEqual(collector.events, [{ t: 'watching', name: 'Django 6.1.4', known: true }, { t: 'watching', name: 'sqlite3 3.50.4', known: true },
        { t: 'watching', name: 'Django DEBUG', known: false }]);
    });

    test('a library can say more of itself: that goes along, with the first word only', async (t) => {
      const collector = await startCollector(t);
      const { err } = await run(t, collector, `
        link.announce('Django 6.1.4', zone='Europe/Istanbul'); link.announce('Django 6.1.4', zone='Asia/Tokyo'); link.announce('Django 6.1.4'); link.delivered(5)`).ended;
      assert.equal(err, '');
      assert.deepEqual(collector.events, [{ t: 'watching', name: 'Django 6.1.4', known: true, zone: 'Europe/Istanbul' }]);
    });

    test('gevent and eventlet in the place of threads and sockets: one line, and the tool is off. Only loaded, they change nothing', async (t) => {
      // Stand-ins with what the tool asks for. The real ones are not among the packages of the tests.
      const folder = await mkdtemp(path.join(tmpdir(), 'but-why-green-'));
      t.after(() => rm(folder, { recursive: true, force: true }));
      for (const [name, file, question] of [['gevent', 'monkey', 'is_module_patched'], ['eventlet', 'patcher', 'is_monkey_patched']]) {
        await mkdir(path.join(folder, name));
        await writeFile(path.join(folder, name, '__init__.py'), '');
        await writeFile(path.join(folder, name, `${file}.py`), `saved = set()\ndef ${question}(name):\n    return name in saved\n`);
        for (const before of [true, false]) {
          const collector = await startCollector(t), load = `import ${name}.${file} as green`;
          const { out, err } = await run(t, collector, `
            sys.path.append(${JSON.stringify(folder)})
            ${before ? load : 'pass'}
            link.send(event(1)); link.delivered(5)
            ${load}
            link.send(event(2)); link.delivered(5); green.saved.add('socket'); link.${before ? 'send(event(3))' : 'delivered()'}; link.send(event(4)); say(guard.is_on())
            wait_for(lambda: not threads())`).ended;
          assert.deepEqual([out, err], ['False\n', '']);
          assert.deepEqual(collector.events, [{ t: 'text', n: 1 }, { t: 'text', n: 2 }, { t: 'watching', name: 'gevent', known: false }],
            `${name}, loaded ${before ? 'before' : 'after'} the first event`);
        }
      }
    });

    test('an event from a __del__ or a signal handler, at any moment, never makes the app wait for itself', async (t) => {
      const collector = await startCollector(t);
      const { status, out, err } = await run(t, collector, `
        import gc
        class Cursor:
            def __init__(self): self.me = self
            def __del__(self): link.send(event('left'))
        gc.set_threshold(7)
        def work():
            for n in range(1500): Cursor(); link.send(event(n))
        several = [threading.Thread(target=work) for _ in range(4)]
        for one in several: one.start()
        for one in several: one.join()
        gc.collect(); say(link.delivered(20))`).ended;
      assert.deepEqual([status, out, err], [0, 'True\n', '']);
      const all = numbers(collector.events);
      assert.equal(all.filter((n) => n === 'left').length, 6_000);
      assert.equal(all.filter((n) => n !== 'left').length, 6_000);
    });

    test('events that nobody can sort in, because a thread stopped at the wrong moment, do not fill the memory. That some are missing is told', async (t) => {
      const collector = await startCollector(t);
      const { status, out, err } = await run(t, collector, `
        link._process.lock.acquire()
        for n in range(10_500): link.send(event(n))
        shop('a'); say(len(link._process.arrived)); link._process.lock.release()
        wait_for(lambda: not link._process.arrived); link.send(event('last')); say(link.delivered(20))`).ended;
      assert.deepEqual([status, out, err], [0, '10001\nTrue\n', '']);
      const all = collector.events;
      assert.deepEqual(numbers(all), [...upTo(10_000), 'last']);
      assert.deepEqual(all.filter(({ t }) => t !== 'text').map(({ t, requestId }) => [t, requestId ?? null]), [['database', null], ['dropped', null]]);
    });

    // What `os.fork()` calls, in a process that cannot fork. The real one is below.
    test('before a fork no thread of the tool is left, after it both sides go on, the child as a process of its own', async (t) => {
      const collector = await startCollector(t);
      const app = run(t, collector, `
        link.listen(lambda command: {'rows': [[command['sql']]]}); shop('a'); link.send(event(1)); link.delivered(5); word()
        start = time.perf_counter(); link._before_fork(); say(['no threads', threads(), time.perf_counter() - start < ${allowed(0.5)}])
        link._after_fork(); say(threads()); link.send(event(2)); link.delivered(5); say('parent'); word()
        link._before_fork(); link.send(event(3)); link._in_child(); link.send(event(4)); link.delivered(5); word()`);
      await until(() => collector.streams.length, 'the open request');
      const first = collector.headers['x-but-why-process'];
      app.tell('go on');
      await app.says('parent');
      assert.match(app.out, /^\['no threads', \[\], True\]\n\[\]\n/);
      assert.deepEqual([collector.headers['x-but-why-process'], collector.numbers.at(-1) > '1'], [first, true]);
      await until(() => collector.streams.length === 2, 'the open request after the fork');
      collector.streams[1].write(ask('1', 'one'));
      await until(() => collector.answers.length === 1, 'an answer');
      app.tell('go on');
      await until(() => numbers(collector.events).includes(4), 'the event of the child');
      // The event that waited at the fork belongs to the parent, and here there is none any more.
      assert.deepEqual(collector.events.map((event) => event.n ?? event.db), ['a', 1, 2, 'a', 4]);
      assert.notEqual(collector.headers['x-but-why-process'], first);
      assert.equal(collector.numbers.at(-1), '1');
      app.tell('end');
      assert.deepEqual([(await app.ended).status, app.err], [0, '']);
    });

    test('a fork while a question is answered or after the end of the tool: only who runs the questions waits for them, and no other thread of the tool is left', async (t) => {
      const collector = await startCollector(t), other = await startCollector(t), slow = await startCollector(t, { delay: 3_000 });
      const app = run(t, collector, `
        go_on = threading.Event()
        link.listen(lambda command: (say('asked'), go_on.wait(20), {'rows': []})[2]); word()
        start = time.perf_counter(); link._before_fork(); held = time.perf_counter() - start
        link.join_answers(0.4); say([held, time.perf_counter() - start - held, len(threads())]); link._after_fork(); go_on.set()
        wait_for(lambda: not threads()); say(link._process.answers._socket)`);
      const [stream] = await until(() => collector.streams.length && collector.streams, 'the open request');
      stream.write(ask('1', 'one'));
      await app.says('asked');
      app.tell('go on');
      const { status, out, err } = await app.ended, [held, waited, left] = JSON.parse(out.split('\n')[1]);
      assert.deepEqual([status, err, left], [0, '', 1]);
      assert.ok(held < allowed(0.3) && waited > 0.35 && waited < allowed(0.7), `${held} s, then ${waited} s`);
      assert.deepEqual([collector.answers, out.split('\n')[2]], [[{ id: '1', rows: [] }], 'None'], 'the answer goes out after the fork, and its connection is closed');
      const brief = run(t, other, `
        link.listen(lambda command: (say('asked'), time.sleep(0.25), {'rows': []})[2]); word()
        link._before_fork(); link.join_answers(5); say(threads()); link._after_fork()`);
      await until(() => other.streams.length, 'the open request');
      other.streams[0].write(ask('1', 'one'));
      await brief.says('asked');
      brief.tell('go on');
      assert.deepEqual(await brief.ended, { status: 0, out: 'asked\n[]\n', err: '' });
      assert.deepEqual(other.answers, [{ id: '1', rows: [] }], 'the answer has gone out before the fork');
      const off = await run(t, slow, `
        link.announce('gevent', False); guard.turn_off('gevent'); time.sleep(0.15)
        import _thread
        link._before_fork(); wait_for(lambda: not _thread._count(), ${allowed(0.3)}); link._after_fork()`).ended;
      assert.deepEqual(off, { status: 0, out: '', err: '' });
    });

    test('a batch that is on its way when the app forks: the collector is not gone, and it gets the batch again under its number', async (t) => {
      const collector = await startCollector(t, { delay: 300 });
      const { status, out, err } = await run(t, collector, `
        link.send(event(0)); link.delivered(5); link.send(insert(1)); time.sleep(0.1)
        link._before_fork(); link._after_fork(); say([link._process.lost, link.delivered(5), link.delivered(5)])`).ended;
      assert.deepEqual([status, out, err], [0, '[False, True, True]\n', '']);
      const [first, ...again] = collector.numbers;           // a number may be left out: that of a batch with nothing to send
      assert.ok(first === '1' && again.length > 1 && again.every((no) => no === again[0] && no > first), `sent again: ${collector.numbers}`);
    });

    test('a child of multiprocessing sends its last events, although it ends without atexit', async (t) => {
      const collector = await startCollector(t);
      // What its start by a fork does in the child, step by step, in a process that cannot fork.
      const { status, out, err } = await run(t, collector, `
        import atexit
        from multiprocessing import process, util
        link.send(event(0)); link.delivered(5)
        link._before_fork(); link._in_child()
        class Forked(process.BaseProcess): _start_method = None
        new = sys.version_info >= (3, 14)
        if new: atexit._clear(); atexit.register(util._exit_function)
        code = Forked(target=lambda: link.send(event(1)))._bootstrap()
        if new: atexit._run_exitfuncs()
        os._exit(code)`).ended;
      assert.deepEqual([status, out, err], [0, '', '']);
      assert.deepEqual(numbers(collector.events), [0, 1]);
    });

    test('os.fork() gives no warning, and the child sends under an id of its own', { skip: process.platform === 'win32' && 'Windows has no os.fork()' }, async (t) => {
      const batches = [], server = createServer((request, response) => {
        giveProof('it', request, response);
        let body = '';
        request.setEncoding('utf8').on('data', (part) => { body += part; }).on('end', () => {
          if (request.url === '/events') batches.push([request.headers['x-but-why-process'], request.headers['x-but-why-batch'], JSON.parse(body)]);
          if (request.url === '/commands') response.writeHead(200).flushHeaders();
          else response.end();
        });
      }).listen(0, '127.0.0.1');
      t.after(() => { server.close(); server.closeAllConnections(); });
      await once(server, 'listening');
      const { status, err } = await run(t, { url: `http://127.0.0.1:${server.address().port}`, token: 'it' }, `
        link.listen(lambda command: {'rows': []}); shop('a'); link.send(event(0)); link.delivered(5)
        pid = os.fork()
        link.send(event('child' if pid == 0 else 'parent')); link.delivered(5)
        if pid: os.waitpid(pid, 0)`).ended;
      assert.deepEqual([status, err], [0, '']);
      const of = (n) => batches.filter(([, , events]) => numbers(events).includes(n)).map(([id]) => id), [parent] = of(0), [child] = of('child');
      assert.deepEqual([of(0), of('parent'), of('child')], [[parent], [parent], [child]]);
      assert.notEqual(child, parent);
      const first = batches.find(([id]) => id === child);
      assert.deepEqual([first[1], first[2][0]], ['1', { t: 'database', db: 'a', name: 'a' }], 'the child begins anew, with what the collector needs');
    });

    test('a signal that the app waits for does not go to a thread of the tool', async (t) => {
      const collector = await startCollector(t);
      // A `signal.py` beside the script is the app's. The tool never asks for a module of that name.
      const none = await run(t, collector, `link.listen(lambda command: {'rows': []}); link.send(event(0)); link.delivered(5); say('signal' in sys.modules)`).ended;
      assert.deepEqual(none, { status: 0, out: 'False\n', err: '' });
      // Windows cannot block signals. There the test only sees that both threads would.
      const { status, out, err } = await run(t, collector, process.platform === 'win32' ? `
        import _signal
        _signal.SIG_BLOCK, blocked = 0, []
        _signal.pthread_sigmask = lambda how, signals: blocked.append((threading.current_thread().name, how, signals == _signal.valid_signals()))
        link.listen(lambda command: {'rows': []}); link.send(event(1)); link.delivered(5); wait_for(lambda: len(blocked) == 2)
        say(set(blocked) == {('but-why', 0, True)})` : `
        import signal
        link.listen(lambda command: {'rows': []}); link.send(event(1)); link.delivered(5)
        wait_for(lambda: link._process.commands._token)      # both threads are at work, so they have blocked it
        signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGUSR1}); os.kill(os.getpid(), signal.SIGUSR1)
        say(signal.sigwait({signal.SIGUSR1}) == signal.SIGUSR1)`).ended;
      assert.deepEqual([status, out, err], [0, 'True\n', '']);
    });
  });
}
