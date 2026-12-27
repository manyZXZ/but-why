import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stopTree, until } from './support/app.mjs';
import { freePort } from './support/postgres.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

/** A collector with everything link.ts talks to. It answers each `/events` after `delay` ms. */
async function startCollector(t, { host = '127.0.0.1', delay = 0 } = {}) {
  const token = randomUUID();
  const it = { token, events: [], batches: [], headers: null, atOnce: 0, answers: [], streams: [], done: [] };
  let open = 0;
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', (part) => { body += part; }).on('end', () => {
      if (request.headers.authorization !== `Bearer ${token}`) return response.writeHead(401).end();
      if (request.url === '/commands') {
        response.writeHead(200).flushHeaders();
        return it.streams.push(response);
      }
      const content = JSON.parse(body);
      if (request.url === '/answers') {
        it.answers.push(content);
        it.done.push(`answer ${content.id}`);
        return response.end();
      }
      it.headers = request.headers;
      it.atOnce = Math.max(it.atOnce, ++open);
      setTimeout(() => {
        open--;
        it.batches.push(content);
        it.events.push(...content);
        it.done.push(...content.map((event) => event.t));
        response.end();
      }, delay);
    });
  }).listen(0, host);
  await new Promise((resolve) => server.once('listening', resolve));
  it.stop = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  t.after(it.stop);
  return Object.assign(it, { url: `http://${host}:${server.address().port}` });
}

/** Runs code with `send` and `listen`. `tell` hands a word to the code, which gets it from `await word()`. */
function run(t, { url, token }, code, env = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { send, listen, beforeEnd } = await import('./dist/preload/link.js');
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
  it.says = (text) => until(() => {
    if (child.exitCode && !it.out.includes(text)) throw new Error(`The script ended with ${child.exitCode}: ${it.err}`);
    return it.out.includes(text);
  }, `"${text}"`);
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

test('without a collector the newest 5,000 events wait for one', async (t) => {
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
  assert.deepEqual(numbers(collector.events), upTo(6000, 1000));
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
  assert.ok(Number(out) < 1_000, out);
});

test('nothing goes to another address than 127.0.0.1', async (t) => {
  const elsewhere = await startCollector(t, { host: '127.0.0.2' });
  const file = await collectorFile(t);
  await file.name(elsewhere);
  await run(t, elsewhere, 'send(event(1)); process.disconnect();').ended;
  await run(t, await nowhere(), 'send(event(1)); process.disconnect();', { BUT_WHY_FILE: file.file }).ended;
  assert.deepEqual(elsewhere.events, []);
});
