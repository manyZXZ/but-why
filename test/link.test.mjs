import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { giveProof } from '../dist/shared/proof.js';
import { stopTree, until } from './support/app.mjs';
import { startCollector, startStranger } from './support/collector.mjs';
import { freePort } from './support/postgres.mjs';
import { allowed } from './support/speed.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Runs code with `send` and `listen`. `tell` hands a word to the code, which gets it from `await word()`. */
function run(t, { url, token }, code, env = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { send, listen, beforeEnd, delivered, forget } = await import('./dist/preload/link.js');
    const word = () => new Promise((resolve) => { process.once('message', resolve); });
    const say = (text) => process.stdout.write(text + '\\n');
    const event = (n) => ({ t: 'text', n });
    const catalog = (db, name = db) => ({ t: 'catalog', db, name });
    ${code}`], { cwd: root, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], detached: process.platform !== 'win32',
    env: { ...process.env, BUT_WHY_URL: url, BUT_WHY_TOKEN: token, BUT_WHY_RUN: 'run-1', BUT_WHY_ROOT: 'C:/işler/shop app', BUT_WHY_FILE: '', ...env } });
  t.after(() => stopTree(child));
  const it = { child, out: '', err: '', tell: (text) => child.send(text) };
  child.stdout.setEncoding('utf8').on('data', (part) => { it.out += part; });
  child.stderr.setEncoding('utf8').on('data', (part) => { it.err += part; });
  it.ended = new Promise((resolve) => { child.once('close', (status) => resolve({ status, out: it.out, err: it.err })); });
  it.says = (text, limit) => until(() => {
    if (child.exitCode && !it.out.includes(text)) throw new Error(`The script ended with ${child.exitCode}: ${it.err}`);
    return it.out.includes(text);
  }, `"${text}"`, limit);
  return it;
}

async function collectorFile(t) {
  const folder = await mkdtemp(path.join(tmpdir(), 'but-why-link-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'collector.json');
  return { file, name: ({ url, token }) => writeFile(file, JSON.stringify({ url, token, pid: process.pid })) };
}

const numbers = (events) => events.filter((event) => event.t === 'text').map((event) => event.n);
const upTo = (n, from = 0) => Array.from({ length: n - from }, (_, i) => from + i);
const nowhere = async () => ({ url: `http://127.0.0.1:${await freePort()}`, token: 'none' });

test('events arrive in order, one request at a time, and say where they come from', async (t) => {
  const collector = await startCollector(t, { delay: 20 });
  const { status, err } = await run(t, collector, `
    for (let n = 0; n < 1200; n++) { send(event(n)); if (n % 100 === 99) await new Promise((resolve) => setImmediate(resolve)); }
    process.disconnect();`).ended;
  assert.deepEqual([status, err], [0, '']);
  assert.deepEqual(numbers(collector.events), upTo(1200));
  assert.equal(collector.atOnce, 1);
  assert.ok(collector.batches.every((batch) => batch.length <= 500));
  assert.equal(collector.headers['x-but-why-run'], 'run-1');
  assert.equal(decodeURIComponent(collector.headers['x-but-why-root']), 'C:/işler/shop app');
  assert.match(collector.headers['x-but-why-process'], /^[0-9a-f-]{36}$/);
});

test('a batch without an answer goes again as it was, under its number: the collector may have it already', async (t) => {
  // The second batch goes over a kept connection, so it is tried again at once, and then once more after a pause.
  const collector = await startCollector(t, { silent: [2, 3] });
  const app = run(t, collector, `send(event(0)); await word(); send(event(1)); await word(); send(event(2)); say('sent'); await word(); process.disconnect();`);
  await until(() => collector.batches.length === 1, 'the first batch');
  app.tell('go on');
  await until(() => collector.batches.length === 3, 'the second batch, twice');
  app.tell('go on');
  await app.says('sent');
  await until(() => numbers(collector.events).includes(2), 'the last batch');
  app.tell('end');
  assert.equal((await app.ended).err, '');
  assert.deepEqual(collector.batches.map(numbers), [[0], [1], [1], [1], [2]]);
  const [first, second, , , last] = collector.numbers.map(Number);
  assert.deepEqual(collector.numbers.map(Number), [first, second, second, second, last]);
  assert.ok(first < second && second < last, collector.numbers.join());
});

test('a new collector first gets what it needs, then what was missed', async (t) => {
  const file = await collectorFile(t);
  const first = await startCollector(t);
  const app = run(t, first, `
    send({ t: 'watching', name: 'pg' }); send(catalog('a', 'old')); send({ t: 'models', db: 'a' }); send(event(0)); send(catalog('a', 'new')); send(catalog('b'));
    await word(); send(event(1)); send(event(2)); say('sent');
    await word(); send(event(3)); process.disconnect();`, { BUT_WHY_FILE: file.file });
  await until(() => numbers(first.events).length === 1, 'the first events');
  await first.stop();
  app.tell('go on');
  await app.says('sent');
  const second = await startCollector(t);
  await file.name(second);
  await until(() => numbers(second.events).length === 2, 'the missed events');
  app.tell('end');
  assert.deepEqual(await app.ended, { status: 0, out: 'sent\n', err: '' });
  assert.deepEqual(second.events.map((event) => event.n ?? event.name ?? event.t), ['pg', 'new', 'models', 'b', 1, 2, 3]);
});

test('a database that is forgotten: the collector hears it after everything else, and a new one does not get what it does not need', async (t) => {
  const file = await collectorFile(t);
  const first = await startCollector(t);
  const app = run(t, first, `
    for (const db of ['a', 'b', 'c']) { send({ t: 'models', db }); send(catalog(db)); }
    send(event(0)); await delivered(); forget('a'); forget('b'); send(catalog('b', 'b again'));
    await word(); send(event(1)); forget('c'); forget('b'); send(catalog('b', 'b once more')); say('sent');
    await word(); send(event(2)); await word(); process.disconnect();`, { BUT_WHY_FILE: file.file });
  await until(() => first.events.length === 10, 'the first events');
  assert.deepEqual(first.events.slice(6).map((event) => event.n ?? `${event.t} ${event.db}`), [0, 'gone a', 'gone b', 'catalog b']);
  await first.stop();
  app.tell('go on');
  await app.says('sent');
  const second = await startCollector(t), third = await startCollector(t);
  await file.name(second);
  await until(() => second.events.some((event) => event.n), 'the event');
  // It was on its way when c was forgotten, so the catalog of c has to come too.
  assert.deepEqual(second.events.map((event) => event.n ?? `${event.t} ${event.name ?? event.db}`), ['models b', 'catalog b once more', 'models c', 'catalog c', 'gone c', 1]);
  await second.stop();
  await file.name(third);
  app.tell('go on');
  await until(() => third.events.length, 'what the third one needs');
  app.tell('end');
  assert.equal((await app.ended).err, '');
  assert.deepEqual(third.events.map((event) => event.n ?? `${event.t} ${event.name ?? event.db}`), ['models b', 'catalog b once more', 2]);
});

test('without a collector everything waits for one', async (t) => {
  const file = await collectorFile(t);
  const app = run(t, await nowhere(), `
    for (let n = 0; n < 100; n++) send(event(n));
    await word(); for (let n = 100; n < 6000; n++) send(event(n)); say('sent'); await word(); process.disconnect();`, { BUT_WHY_FILE: file.file });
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

// `list`: a read of 200 rows, 14 KB. `used`: the bytes that this process cannot let go.
const reading = `
  const list = (n) => ({ t: 'sql', requestId: null, text: 'select * from items', n, truncated: false, error: null,
    rows: Array.from({ length: 200 }, (_, i) => [i, 'title of item ' + i, 'an author', 12.5, '2026-12-27T09:30:00.000+03:00']) });
  const insert = { t: 'sql', requestId: null, text: 'insert into items default values', rows: [], truncated: false, error: null };
  const turn = (ms = 0) => new Promise((resolve) => { setTimeout(resolve, ms); });
  (await import('node:v8')).setFlagsFromString('--expose_gc');
  const gc = (await import('node:vm')).runInNewContext('gc');
  const used = () => { gc(); const { heapUsed, arrayBuffers } = process.memoryUsage(); return heapUsed + arrayBuffers; };`;
const isInsert = ({ text }) => /^insert/.test(text);

test('an app with a small heap reads faster than the collector takes in: it runs to its end, and the write and the newest reads arrive', async (t) => {
  const collector = await startCollector(t, { delay: 100 });
  const { status, out, err } = await run(t, collector, `${reading}
    send(insert);
    for (let n = 0; n < 10_000; n++) { send(list(n)); if (n % 50 === 0) await turn(); }
    say('done'); process.disconnect();`, { NODE_OPTIONS: '--max-old-space-size=64' }).ended;
  assert.deepEqual([status, out, err], [0, 'done\n', '']);
  assert.equal(collector.events.filter(isInsert).length, 1);
  const reads = collector.events.filter(({ n }) => n !== undefined).map(({ n }) => n);
  assert.deepEqual(reads, reads.toSorted((a, b) => a - b));
  assert.equal(reads.at(-1), 9_999);
  const sizes = collector.batches.map((batch) => JSON.stringify(batch).length);
  assert.ok(Math.max(...sizes) < 150_000, `batches of up to ${Math.max(...sizes)} characters`);
});

test('a script that ends stays half a second at most, however much waits, and its writes arrive', async (t) => {
  const collector = await startCollector(t, { delay: 20 });
  const { status, out, err } = await run(t, collector, `${reading}
    let end; process.on('exit', () => say(String(Math.round(performance.now() - end))));
    const one = list(0);
    for (let n = 0; n < 30_000; n++) { send({ ...one, n }); if (n % 500 === 0) await turn(); }
    for (let n = 0; n < 1_000; n++) send(insert);
    end = performance.now(); process.disconnect();`).ended;
  assert.deepEqual([status, err], [0, '']);
  assert.ok(Number(out) < allowed(1_000), `${out} ms`);
  await until(() => collector.events.filter(isInsert).length === 1_000, 'the writes');
  assert.deepEqual(collector.events.filter(({ t }) => t === 'dropped'), []);                                     // nobody asks what a script has read
});

test('turned off, the tool lets go of everything that waits', async (t) => {
  const app = run(t, await startCollector(t, { delay: 3_000 }), `${reading}
    const { turnOff } = await import('./dist/preload/guard.js');
    send(catalog('a')); const before = used();
    for (let n = 0; n < 1_000; n++) send(list(n));
    await turn(50); say(used() - before > 8e6 ? 'full' : 'not full'); turnOff('test');
    while (used() - before > 1e6) await turn(20);
    say('empty'); process.disconnect();`);
  await app.says('empty');
  const { status, out } = await app.ended;
  assert.deepEqual([status, out], [0, 'full\nempty\n']);
});

test('without a collector for good nothing is kept. A new one hears that a write is missing, and then what comes', async (t) => {
  const file = await collectorFile(t);
  const app = run(t, await nowhere(), `${reading}
    send(catalog('a')); send(catalog('b')); forget('b'); const before = used();
    for (let n = 0; n < 1_000; n++) send(list(n));
    send(insert); say(used() - before > 8e6 ? 'full' : 'not full');
    while (used() - before > 1e6) await turn(100);
    say('empty'); await word(); send(event(1)); say('sent'); await word(); process.disconnect();`, { BUT_WHY_FILE: file.file });
  await app.says('full');
  await app.says('empty', 30_000);
  const collector = await startCollector(t);
  await file.name(collector);
  await until(() => collector.events.length, 'the first events');
  app.tell('go on');
  await until(() => numbers(collector.events).length, 'the event');
  assert.deepEqual(collector.events, [{ t: 'catalog', db: 'a', name: 'a' }, { t: 'dropped', requestId: null }, { t: 'text', n: 1 }]);
  app.tell('end');
  assert.equal((await app.ended).err, '');
});

const listening = `
  const values = { coins: '50', nothing: null, 'ığ€': 'ş' };
  listen({ knows: (db) => db === 'a',
    read: async ({ column }) => { if (column === 'bad') throw Object.assign(new Error('no such column'), { code: '42703' }); return values[column]; },
    catalog: async (db) => { send(catalog(db, 'again')); } });
  send(catalog('a'));`;

test('the collector reads values and asks for the catalog', async (t) => {
  const collector = await startCollector(t, { delay: 50 });
  const app = run(t, collector, `${listening} await word(); process.disconnect();`);
  const [stream] = await until(() => collector.streams.length && collector.streams, 'the open request');
  const read = (id, column, db = 'a') => `${JSON.stringify({ id, do: 'read', db, cell: { column } })}\n`;
  stream.write(read('0', 'coins', 'of another process') + read('1', 'coins') + read('2', 'nothing') + read('3', 'gone') + read('4', 'bad'));
  const text = Buffer.from(read('5', 'ığ€'));
  stream.write(text.subarray(0, text.indexOf('€') + 1));                            // a line may arrive in pieces, even within a letter
  await until(() => collector.answers.length === 4, 'four answers');
  stream.write(text.subarray(text.indexOf('€') + 1));
  await until(() => collector.answers.length === 5, 'the fifth answer');
  assert.deepEqual(collector.answers.toSorted((a, b) => a.id - b.id), [{ id: '1', value: '50' }, { id: '2', value: null }, { id: '3', gone: true },
    { id: '4', error: { code: '42703', message: 'no such column' } }, { id: '5', value: 'ş' }]);

  stream.write(`${JSON.stringify({ id: '6', do: 'catalog', db: 'a' })}\n`);
  await until(() => collector.answers.length === 6, 'the catalog');
  assert.deepEqual(collector.answers[5], { id: '6', done: true });
  assert.deepEqual(collector.done.slice(-2), ['catalog', 'answer 6']);              // `done` only when the new catalog has arrived

  stream.destroy();
  await until(() => collector.streams.length === 2, 'the next open request');
  collector.streams[1].write(read('7', 'coins'));
  await until(() => collector.answers.length === 7, 'an answer on the new connection');
  assert.equal(collector.events.length, 2);                                         // the collector is the same, it knows the catalog
  app.tell('end');
  assert.equal((await app.ended).err, '');
});

test('SQL from the collector is for a process of another language that has a database under the same name: this one says nothing', async (t) => {
  const collector = await startCollector(t);
  run(t, collector, `${listening} await word();`);
  const [stream] = await until(() => collector.streams.length && collector.streams, 'the open request');
  stream.write(`${JSON.stringify({ id: '1', do: 'ask', db: 'a', sql: 'select 1', params: [], keep: 0 })}\n${JSON.stringify({ id: '2', do: 'catalog', db: 'a' })}\n`);
  await until(() => collector.answers.some(({ id }) => id === '2'), 'the answer to the next question');
  assert.deepEqual(collector.answers, [{ id: '2', done: true }]);
});

test('delivered: what was sent before it has arrived, also what was on its way', async (t) => {
  const collector = await startCollector(t, { delay: 100 });
  const app = run(t, collector, `send(event(0)); await new Promise((resolve) => { setTimeout(resolve, 50); });
    send(event(1)); say(await delivered() ? 'all has arrived' : 'something has not'); await word(); process.disconnect();`);
  await app.says('all has arrived');
  assert.deepEqual(numbers(collector.events), [0, 1]);
  app.tell('end');
  await app.ended;
});

test('delivered: at once with nothing to wait for or without a collector, after half a second in any case', async (t) => {
  // It listens, so it does not end before it has said something.
  const timed = `process.on('message', () => {}); const wait = async () => { const start = performance.now(), all = await delivered(); return [performance.now() - start, all]; };`;
  const slow = await startCollector(t, { delay: 10_000 });
  const patient = run(t, slow, `${timed} const idle = await wait(); send(event(0)); say(JSON.stringify([idle, await wait()])); process.disconnect();`);
  const [[idle, nothing], [late, all]] = JSON.parse((await patient.ended).out);
  assert.ok(idle < 450 && late > 450 && late < 9_000, `${idle} ms, ${late} ms`);
  assert.deepEqual([nothing, all], [true, false], 'whether all has arrived');
  // The first wait lasts until it is known that nobody is there.
  const alone = run(t, await nowhere(), `${timed} send(event(0)); await wait(); send(event(1)); say(JSON.stringify(await wait())); process.disconnect();`);
  const { out } = await alone.ended, [time, any] = JSON.parse(out);
  assert.ok(time < allowed(450), out);
  assert.equal(any, false);
});

test('a script ends at once, its last events arrive and it does not notice the wait', async (t) => {
  const collector = await startCollector(t, { delay: 100 });
  const app = run(t, collector, `${listening}
    process.on('beforeExit', () => say('beforeExit')); process.on('exit', () => say('exit after ' + Math.round(performance.now() - end)));
    await word(); send(event(1));
    beforeEnd(new Promise((resolve) => { setTimeout(resolve, 100).unref(); }).then(() => send(event(2))));      // as slow as a first catalog
    const end = performance.now(); process.disconnect();`);
  await until(() => collector.streams.length, 'the open request');
  app.tell('end');
  const { status, out, err } = await app.ended;
  assert.deepEqual([status, err], [0, '']);
  assert.match(out, /^beforeExit\nexit after \d+\n$/);
  assert.ok(Number(out.match(/\d+/)[0]) < 1_000, out);
  assert.deepEqual(numbers(collector.events), [1, 2]);
});

test('the last events of a script that calls process.exit() arrive', async (t) => {
  const collector = await startCollector(t, { delay: 50 });
  const app = run(t, collector, `send(event(0)); await word();
    send(event(1)); await new Promise((resolve) => setImmediate(resolve)); send(event(2)); send(event(3)); process.exit(3);`);
  await until(() => collector.events.length, 'the first event');
  app.tell('end');
  assert.equal((await app.ended).status, 3);
  await until(() => collector.events.length === 4, 'the last events');
  assert.deepEqual(numbers(collector.events), [0, 1, 2, 3]);
});

test('without a collector a script ends within a second and prints nothing', async (t) => {
  const { status, out, err } = await run(t, await nowhere(), `${listening} process.on('exit', () => say(String(performance.now() - end)));
    send(event(1)); const end = performance.now(); process.disconnect();`).ended;
  assert.deepEqual([status, err], [0, '']);
  assert.ok(Number(out) < allowed(1_000), out);
});

test('another program gets the port of a collector that is gone: the app tells it nothing, and a new collector gets everything', async (t) => {
  const [first, second, file] = [await startCollector(t), await startCollector(t), await collectorFile(t)];
  const app = run(t, first, `${listening} let looks = 0; process.getuid = () => { if (++looks === 6) say('looked 6 times'); };
    send(catalog('a')); send(event(0)); await word(); send(event(1)); await word(); process.disconnect();`, { BUT_WHY_FILE: file.file });
  await until(() => first.streams.length && numbers(first.events).length, 'the first events');
  const proof = (await fetch(`${first.url}/health`, { headers: { 'x-but-why-question': 'mine' } })).headers.get('x-but-why-proof');
  assert.match(proof, /^[0-9a-f]{64}$/);
  await first.stop();
  const { asked } = await startStranger(t, { port: new URL(first.url).port, proof });
  await writeFile(file.file, '{}');                          // no address yet. Every look at the file asks for the user
  app.tell('go on');
  await app.says('looked 6 times');
  assert.ok(asked.length >= 1 && asked.length <= 2, `asked ${asked.length} times`);         // for the events and for the commands
  assert.deepEqual(asked.filter((one) => one !== 'GET /health x-but-why-question'), []);    // not even the token
  await file.name(second);
  await until(() => numbers(second.events).length, 'the event');
  assert.deepEqual([second.events[0], numbers(second.events)], [{ t: 'catalog', db: 'a', name: 'a' }, [1]]);
  assert.deepEqual(await second.ask({ do: 'read', db: 'a', cell: { column: 'coins' } }), { value: '50' });
  app.tell('end');
  assert.equal((await app.ended).err, '');
});

test('an app that its watcher starts again, long after the collector: who has its port now gets nothing', async (t) => {
  const { url, asked } = await startStranger(t);
  const app = run(t, { url, token: 'old' }, `${listening} send(event(1)); await word(); send(event(2)); process.disconnect();`);
  await until(() => asked.length, 'a look at who is there');
  app.tell('go on');
  assert.deepEqual(await app.ended, { status: 0, out: '', err: '' });
  assert.ok(asked.length >= 1 && asked.length <= 2, `asked ${asked.length} times`);
  assert.deepEqual(asked.filter((one) => one !== 'GET /health x-but-why-question'), []);
});

test('an answer that the web server of the collector gives by itself, as after a minute at a breakpoint: the app asks again who is there', async (t) => {
  const late = ['/health', '/health', '/events', '/commands', '/answers'], collector = await startCollector(t, { late });
  const app = run(t, collector, `${listening} send(event(1)); await word(); send(event(2)); process.disconnect();`);
  await until(() => numbers(collector.events).length, 'the first event');
  assert.deepEqual(await collector.ask({ do: 'read', db: 'a', cell: { column: 'coins' } }), { value: '50' });
  app.tell('go on');
  await until(() => numbers(collector.events).length === 2, 'the second event');
  assert.deepEqual([numbers(collector.events), late], [[1, 2], []]);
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
  const app = run(t, { url: `http://127.0.0.1:${server.address().port}`, token: 'it' }, `${listening}
    const { askCollector } = await import('./dist/preload/link.js');
    send(event(1)); say(await askCollector({ url: process.env.BUT_WHY_URL, token: 'it' }, '/api/card', { method: 'POST' }).catch(({ code }) => code));
    await word(); process.disconnect();`);
  await app.says('ECONNRESET');
  await until(() => asked.length > 6, 'several looks for each connection');
  assert.deepEqual([...new Set(asked)], ['GET /health']);
  app.tell('end');
  assert.equal((await app.ended).err, '');
});

test('another program that has a 400 for everything is not asked for ever', async (t) => {
  const { url, asked } = await startStranger(t, { status: 400 }), file = await collectorFile(t);
  await writeFile(file.file, '{}');                          // no address yet. Every look at the file asks for the user
  const app = run(t, { url, token: 'old' }, `${listening} let looks = 0; process.getuid = () => { if (++looks === 10) say('looked 10 times'); };
    send(event(1)); await word(); process.disconnect();`, { BUT_WHY_FILE: file.file });
  await app.says('looked 10 times');
  assert.ok(asked.length > 1 && asked.length <= 4, `asked ${asked.length} times`);
  assert.deepEqual(asked.filter((one) => one !== 'GET /health x-but-why-question'), []);
  app.tell('end');
  assert.equal((await app.ended).err, '');
});

test('the folder of the address file: the temporary one, on Windows only if it is the user\'s own', async () => {
  const { ownFolder } = await import('../dist/shared/own-file.js'), home = os.homedir();
  assert.equal(ownFolder('/tmp', '/home/ada', false), '/tmp', 'there every file tells whose it is');
  for (const temp of [`${home}\\AppData\\Local\\Temp`, `${home}\\AppData\\Local\\Temp\\2`, `${home.toUpperCase()}\\tmp`]) assert.equal(ownFolder(temp, home, true), temp);
  for (const temp of ['C:\\Temp', 'D:\\Temp', 'C:\\Windows\\Temp', `${home}-shared\\Temp`, '\\\\server\\temp']) assert.equal(ownFolder(temp, 'C:\\nobody', true), 'C:\\nobody', temp);
  if (process.platform === 'win32') assert.equal(ownFolder('C:\\Temp', home), path.join(home, 'AppData', 'Local', 'Temp'));
});

test('the folder of the address file on Windows: what counts is where the way leads, not how it is written', { skip: process.platform !== 'win32' }, async (t) => {
  const { ownFolder } = await import('../dist/shared/own-file.js'), all = await mkdtemp(path.join(os.tmpdir(), 'bw-folders-'));
  t.after(() => rm(all, { recursive: true, force: true }));
  const [home, inside, shared] = ['a user with a long name', 'a user with a long name/AppData/Local/Temp', 'shared by all'].map((name) => path.join(all, name));
  for (const folder of [inside, shared]) await mkdir(folder, { recursive: true });
  // Windows itself writes `TEMP` so when the name of the user is long or has a space: `C:\Users\AUSERW~1\AppData\Local\Temp`. A disk may have no short names.
  const short = execFileSync('cmd.exe', ['/d', '/c', 'for %I in (%BUT_WHY_LONG%) do @echo %~sI'], { encoding: 'utf8', env: { ...process.env, BUT_WHY_LONG: `"${inside}"` }, windowsVerbatimArguments: true }).trim();
  t.diagnostic(short);
  assert.equal(ownFolder(short, home), short);
  const [way, wayOut] = [path.join(all, 'way'), path.join(home, 'way out')];
  await symlink(inside, way, 'junction');
  await symlink(shared, wayOut, 'junction');
  assert.equal(ownFolder(way, home), way, 'a link into the folder of the user');
  assert.equal(ownFolder(wayOut, home), inside, 'a link that leads out of it');
});

test('an address file that is a folder, a link or a pipe is not read, and nobody waits for it', { timeout: allowed(20_000) }, async (t) => {
  const { readOwnFile } = await import('../dist/shared/own-file.js');
  const folder = await mkdtemp(path.join(os.tmpdir(), 'but-why-odd-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  assert.throws(() => readOwnFile(folder));
  if (process.platform === 'win32') return;
  await writeFile(path.join(folder, 'theirs'), '{}');
  await symlink(path.join(folder, 'theirs'), path.join(folder, 'link'));
  assert.throws(() => readOwnFile(path.join(folder, 'link')), { code: 'ELOOP' });
  execFileSync('mkfifo', [path.join(folder, 'pipe')]);
  assert.throws(() => readOwnFile(path.join(folder, 'pipe')), /is not a file/);
});

test('an address file that belongs to another user is not read: it would lead every event to them', async (t) => {
  const { isForeign } = await import('../dist/shared/own-file.js');
  const cases = [[1001, 1000, true], [0, 1000, true], [1000, 0, true], [1000, 1000, false], [0, 0, false], [0, undefined, false]];       // the last one is Windows
  for (const [uid, user, foreign] of cases) assert.equal(isForeign({ uid }, user), foreign, `a file of ${uid}, read by ${user}`);

  const file = await collectorFile(t), theirs = await startCollector(t);
  await file.name(theirs);
  const app = run(t, await nowhere(), `
    const { statSync } = await import('node:fs');
    let looks = 0, user = 4711;
    process.getuid = () => { if (++looks === 2) say('looked twice'); return user; };
    send(event(1));
    await word(); user = statSync(process.env.BUT_WHY_FILE).uid;
    await word(); process.disconnect();`, { BUT_WHY_FILE: file.file });
  await app.says('looked twice');
  assert.deepEqual(theirs.events, []);
  app.tell('it is mine');
  await until(() => numbers(theirs.events).length, 'the event');
  app.tell('end');
  assert.equal((await app.ended).err, '');
});

test('nothing goes to another address than 127.0.0.1', async (t) => {
  const elsewhere = await startCollector(t, { host: process.platform === 'darwin' ? '::1' : '127.0.0.2' });     // a Mac has no 127.0.0.2
  const file = await collectorFile(t);
  await file.name(elsewhere);
  await run(t, elsewhere, 'send(event(1)); process.disconnect();').ended;
  await run(t, await nowhere(), 'send(event(1)); process.disconnect();', { BUT_WHY_FILE: file.file }).ended;
  assert.deepEqual(elsewhere.events, []);
});
