import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { startCollector } from '../dist/collector/server.js';
import { cardPrompt, cardView } from '../dist/shared/sentences.js';
import { DRIVERS } from '../dist/preload/transform.js';
import { stopTree, until } from './support/app.mjs';
import { allowed } from './support/speed.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const cell = (column = 'coins') => ({ db: 'shop:5:1', schema: 'public', table: 'users', key: { id: 'u1' }, column });
const column = (name, type, columnId) => ({ tableId: 20_000, schema: 'public', table: 'users', columnId, column: name, type, primaryKey: name === 'id' });
const catalog = { t: 'catalog', db: 'local', identity: 'shop:5:1', name: 'shop', searchPath: ['public'], timeZone: null,
  columns: [column('id', 'text', 1), column('coins', 'int4', 2), column('price', 'numeric', 3)] };
const write = (coins, more) => ({ t: 'sql', via: null, db: 'local', tx: null, text: 'update users set coins = $1 where id = $2', params: [coins, 'u1'], fields: [], rows: [],
  truncated: false, rowCount: 1, error: null, requestId: 'r1', site: { file: 'app/buy.ts', line: 3 }, at: 1, ...more });

async function start(t) {
  const collector = await startCollector();
  t.after(() => collector.close());
  const call = (address, { body, ...options } = {}) => fetch(collector.url + address, { method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body), ...options,
    headers: { authorization: `Bearer ${collector.token}`, 'x-but-why-run': 'run-1', ...options.headers } });
  return Object.assign(collector, { call });
}

/** A process of the app that only answers what `answer` says. Undefined: it stays silent. */
async function connect(t, collector, answer, run = 'run-1', process = '') {
  const stop = new AbortController(), asked = [];
  t.after(() => stop.abort());
  const { body } = await collector.call('/commands', { headers: { 'x-but-why-run': run, 'x-but-why-process': process }, signal: stop.signal });
  const listen = async () => {
    let rest = '';
    for await (const part of body.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + part).split('\n');
      rest = lines.pop();
      for (const { id, ...command } of lines.map((line) => JSON.parse(line))) {
        asked.push(command);
        const reply = await answer(command);
        if (reply) await collector.call('/answers', { body: { id, ...reply } });
      }
    }
  };
  listen().catch(() => {});
  return { asked, leave: () => stop.abort() };
}

/** Runs code in a process of its own, with the tool's real connection to the collector. */
function run(t, { url, token }, code, env = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { send, listen, delivered } = await import('./dist/preload/link.js');
    const catalog = ${JSON.stringify(catalog)}, write = ${write}, say = (text) => process.stdout.write(text + '\\n');
    const word = () => new Promise((resolve) => { process.once('message', resolve); });
    ${code}`], { cwd: root, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], detached: process.platform !== 'win32',
    env: { ...process.env, BUT_WHY_URL: url, BUT_WHY_TOKEN: token, BUT_WHY_RUN: 'run-1', BUT_WHY_ROOT: 'C:/işler/shop app', BUT_WHY_FILE: '', ...env } });
  t.after(() => stopTree(child));
  let out = '', err = '';
  child.stdout.setEncoding('utf8').on('data', (part) => { out += part; });
  child.stderr.setEncoding('utf8').on('data', (part) => { err += part; });
  return { child, tell: (text) => child.send(text), says: (text) => until(() => out.includes(text) || (child.exitCode && assert.fail(err)), `"${text}"`),
    ended: new Promise((resolve) => { child.once('close', (status) => resolve({ status, err })); }) };
}

test('without the token: 401', async (t) => {
  const collector = await start(t);
  for (const [method, address] of [['POST', '/events'], ['GET', '/commands'], ['POST', '/answers'], ['GET', '/watching?run=run-1'], ['POST', '/health'], ['GET', '/health/x'], ['POST', '/api/card'], ['GET', '/nothing']]) {
    for (const authorization of ['', 'Bearer ', 'Bearer wrong', collector.token]) {
      const { status } = await collector.call(address, { method, headers: { authorization } });
      assert.equal(status, 401, `${method} ${address} with "${authorization}"`);
    }
  }
  assert.deepEqual([(await collector.call('/health')).status, (await collector.call('/nothing')).status, (await collector.call('/events')).status], [200, 404, 404]);
});

test('the collector proves who it is to everybody who asks for /health, and in every other answer: only for the question that came with the request', async (t) => {
  const collector = await start(t), proofOf = (question) => createHmac('sha256', collector.token).update(question).digest('hex');
  for (const [address, body] of [['/events', []], ['/answers', { id: '1', done: true }]]) {
    assert.equal((await collector.call(address, { body, headers: { 'x-but-why-question': address } })).headers.get('x-but-why-proof'), proofOf(address));
  }
  const ask = (address, headers = {}) => new Promise((resolve, reject) => {                // `fetch` sets the host itself
    http.get(collector.url + address, { agent: false, headers }, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (part) => { text += part; }).on('end', () => resolve([response.statusCode, response.headers['x-but-why-proof'], text])).on('error', reject);
    }).on('error', reject);
  });
  const own = { authorization: `Bearer ${collector.token}` };
  for (const question of ['1', '2']) {
    assert.deepEqual(await ask('/health', { 'x-but-why-question': question }), [200, proofOf(question), '']);
    assert.deepEqual(await ask('/nothing', { ...own, 'x-but-why-question': question }), [404, proofOf(question), '']);
    assert.deepEqual(await ask('/nothing', { 'x-but-why-question': question }), [401, undefined, '']);
  }
  for (const nothing of [{}, { 'x-but-why-question': '' }]) assert.deepEqual(await ask('/health', nothing), [200, undefined, ''], 'a fixed proof could be used again');

  // The page of another website, which reaches this port under a name of its own.
  const { port } = new URL(collector.url);
  for (const host of [`shop.example:${port}`, `127.0.0.1.shop.example:${port}`, `localhost:${port}`, 'shop.example']) {
    for (const [address, headers] of [['/health', {}], ['/nothing', own]]) assert.deepEqual(await ask(address, { ...headers, host, 'x-but-why-question': '1' }), [403, undefined, ''], `${address} on ${host}`);
  }
});

test('the collector waits for an app that stands at a breakpoint in the middle of a request, however long', async (t) => {
  const { createServer } = http, silent = (port) => {
    const it = { socket: net.connect(Number(port), '127.0.0.1'), heard: '' };
    it.socket.setEncoding('utf8').on('data', (part) => { it.heard += part; }).on('error', () => {});
    t.after(() => it.socket.destroy());
    return it;
  };
  // Node's own web server gives up on such a connection after a minute. Here after 50 ms, if nobody tells it not to.
  t.mock.method(http, 'createServer', (handler) => createServer({ headersTimeout: 50, requestTimeout: 50, connectionsCheckingInterval: 10 }, handler));
  const collector = await start(t), other = http.createServer(() => {}).listen(0, '127.0.0.1');
  t.after(() => { other.close(); other.closeAllConnections(); });
  await once(other, 'listening');
  const host = new URL(collector.url).host, app = silent(new URL(collector.url).port);
  await once(app.socket, 'connect');
  app.socket.write(`GET /health HTTP/1.1\r\nhost: ${host}\r\n`);
  const plain = silent(other.address().port);
  await until(() => plain.heard.startsWith('HTTP/1.1 408'), 'Node to give up on the other one');
  assert.equal(app.heard, '');
  app.socket.write('x-but-why-question: 1\r\n\r\n');
  await until(() => app.heard.includes('\r\n\r\n'), 'the answer');
  assert.match(app.heard, /^HTTP\/1.1 200 OK\r\nx-but-why-proof: [0-9a-f]{64}\r\n/);
});

test('listens on 127.0.0.1 only and creates no file', async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), 'but-why-server-'));
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { startCollector } = await import(${JSON.stringify(new URL('../dist/collector/server.js', import.meta.url))});
    const collector = await startCollector();
    process.stdout.write(collector.url);`], { cwd: folder, stdio: ['ignore', 'pipe', 'inherit'], detached: process.platform !== 'win32', env: { ...process.env, TMP: folder, TEMP: folder, TMPDIR: folder } });
  t.after(async () => {
    await stopTree(child);
    await rm(folder, { recursive: true, force: true });
  });
  const url = new URL(await new Promise((resolve) => { child.stdout.setEncoding('utf8').once('data', resolve); }));
  const opens = (host, timeout) => new Promise((resolve) => {
    const socket = net.connect({ host, port: Number(url.port), timeout }).on('connect', () => resolve(true)).on('error', () => resolve(false)).on('timeout', () => resolve(false));
    t.after(() => socket.destroy());
  });
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(await opens('127.0.0.1', 20_000), true);
  const others = Object.values(networkInterfaces()).flat().filter(({ internal, family }) => !internal && family === 'IPv4').map(({ address }) => address);
  for (const host of ['::1', ...others]) assert.equal(await opens(host, 1_000), false, host);
  assert.deepEqual(await readdir(folder), []);
});

test('events are in the history once they are answered, with the run and the root they come from', async (t) => {
  const collector = await start(t);
  await collector.call('/events', { body: [catalog, { t: 'request', id: 'r1', method: 'POST', path: '/buy', at: 1 }, write(20)], headers: { 'x-but-why-root': encodeURIComponent('C:/işler/shop app') } });
  assert.deepEqual(collector.store.writes(cell()).map(({ stored }) => stored), ['20']);
  assert.equal(collector.store.request('r1').run, 'run-1');
  assert.deepEqual([collector.root('run-1'), collector.root('run-2')], ['C:/işler/shop app', null]);
});

test('a process that cannot judge what it leaves out sends it raw: the collector takes the secrets out, and keeps nothing else of it', async (t) => {
  const collector = await start(t), secret = 'k-12345678', raw = { omitted: true, was: { apiKey: secret, theme: 'dark' } };
  const settings = column('settings', 'jsonb', 4), field = ({ column: name, columnId }) => ({ name, codeName: null, tableId: 20_000, columnId });
  const read = { ...write(0), text: 'select id, coins, settings from users where id = $1', params: ['u1'], fields: [catalog.columns[0], catalog.columns[1], settings].map(field),
    rows: [['u1', 20, raw]], packed: true };
  const saved = { ...write(0), text: 'update users set settings = $1 where id = $2', params: [raw, 'u1'], packed: true, at: 2 };
  const events = [{ ...catalog, columns: [...catalog.columns, settings] }, { t: 'request', id: 'r1', method: 'POST', path: '/buy', at: 1 }, read, saved,
    { t: 'response', id: 'r1', status: 200, at: 3 }, { t: 'initiator', tab: 'tab', requestId: 'r1', clickId: 'c1', label: 'Buy' }];
  assert.equal((await collector.call('/events', { body: events, headers: { 'x-but-why-root': encodeURIComponent('C:/shop') } })).status, 200);

  await collector.call('/api/page', { body: [events.at(-1)] });          // as the script in the page does, for `/ai`
  const answers = [await lastLine(collector)];
  for (const text of ['20', secret, 'dark', 'nowhere']) {
    answers.push(await (await collector.call('/api/card', { body: { requestIds: ['r1'], shown: { text }, lang: 'en' } })).text());
  }
  assert.equal(JSON.parse(answers[1]).read?.cell.column, 'coins', answers[1]);          // the card of `20` found its cell
  for (const about of ['value', 'action']) {
    const answer = await (await collector.call('/ai', { body: { about, folder: 'C:/shop', count: 5, lang: 'en' } })).text();
    assert.ok(JSON.parse(answer).found.length, `${about}: ${answer}`);
    answers.push(answer);
  }
  assert.ok(answers.every((answer) => answer && !answer.includes(secret)), answers.join('\n'));
  assert.ok(collector.store.reads(['r1']).length && collector.store.writes(cell('settings')).length, 'the query and the write are in the history');

  // The list of the secrets is kept on purpose, it hides them on the card. Everything else that the store holds is without them.
  assert.deepEqual(collector.store.secrets(['r1']), [secret]);
  const request = collector.store.requests.get('r1');
  request.secrets.clear();
  request.leftOut.clear();
  const kept = inspect(collector.store, { depth: Infinity, maxArrayLength: Infinity, maxStringLength: Infinity, breakLength: Infinity });
  assert.deepEqual([kept.includes(secret), kept.includes('theme')], [false, false]);
});

test('a Python process: a secret that a parameter asks for stays hidden on the card, and nothing holds on to it', async (t) => {
  const collector = await start(t), secret = 'hunter two', field = (name, columnId) => ({ name, codeName: null, tableId: columnId ? 20_000 : 0, columnId });
  const ask = async (id, event) => {
    await collector.call('/events', { body: [catalog, { t: 'request', id, method: 'GET', path: '/', at: 1 }, { ...write(0), text: 'SELECT "users"."id" AS "id", ("users"."config" -> $1) AS "x" FROM "users"', params: ['password'],
      fields: [field('id', 1), field('x', 0)], rows: [['u1', { omitted: true, was: [secret] }]], packed: true, requestId: id, ...event }, { t: 'response', id, status: 200, at: 3 }] });
    return (await collector.call('/api/card', { body: { requestIds: [id], shown: { text: secret }, lang: 'en' } })).text();
  };
  assert.ok(!(await ask('r1')).includes(secret));
  assert.ok(!(await ask('r2', { text: 'SELECT id, config #>> $1 AS x FROM users', params: [{ omitted: true, was: ['smtp', 'password'] }] })).includes(secret));
  assert.deepEqual(collector.store.secrets(['r1']), [secret]);
  assert.ok((await ask('r3', { params: ['theme'] })).includes(secret), 'another field is no secret');
});

test('a body that cannot be read is refused, and the next one is taken', async (t) => {
  const collector = await start(t);
  const { authorization } = { authorization: `Bearer ${collector.token}` };
  for (const body of ['[{', '{}', 'null', '']) assert.equal((await fetch(`${collector.url}/events`, { method: 'POST', body, headers: { authorization } })).status, 400, body);
  assert.equal((await collector.call('/events', { body: [catalog, write(20)] })).status, 200);
  assert.equal(collector.store.writes(cell()).length, 1);
});

test('a batch that fails is not lost silently', async (t) => {
  const collector = await start(t), said = t.mock.method(process, 'emitWarning', () => {});
  const headers = { 'x-but-why-process': 'a', 'x-but-why-batch': '1' };
  assert.equal((await collector.call('/events', { body: [catalog, null, write(20)], headers })).status, 500);
  assert.equal((await collector.call('/events', { body: [catalog, null, write(20)], headers })).status, 500);         // the same one again
  assert.deepEqual([collector.store.forgotWrites, said.mock.callCount()], [true, 1]);
  assert.equal(said.mock.calls[0].arguments[0].split('\n').length, 1);

  const other = await start(t), headersOf = { authorization: `Bearer ${other.token}` };
  assert.equal((await fetch(`${other.url}/events`, { method: 'POST', body: '[{"rows":[["my secret"],', headers: headersOf })).status, 400);
  assert.deepEqual([other.store.forgotWrites, said.mock.callCount()], [true, 2]);
  assert.doesNotMatch(said.mock.calls[1].arguments[0], /secret/);
});

test('a batch that comes twice counts once, and is answered like the first time', async (t) => {
  const collector = await start(t);
  const post = (process, no, ...body) => collector.call('/events', { body, headers: { 'x-but-why-process': process, 'x-but-why-batch': String(no) } });
  const written = () => collector.store.writes(cell()).map(({ stored }) => stored);
  const batch = [catalog, { t: 'request', id: 'r1', method: 'POST', path: '/buy', at: 1 }, write(20)];
  assert.deepEqual((await Promise.all([post('a', 1, ...batch), post('a', 1, ...batch)])).map(({ status }) => status), [200, 200]);      // the first one is still being read
  assert.equal((await post('a', 1, ...batch)).status, 200);
  assert.deepEqual([written(), collector.store.request('r1').writes, collector.store.request('r1').queries.length], [['20'], 1, 1]);

  await post('b', 1, write(30, { at: 2 }));                  // another process counts for itself
  await post('a', 2, write(40, { at: 3 }));
  await post('a', 1, ...batch);                              // it was read from a broken connection only now
  assert.deepEqual(written(), ['40', '30', '20']);
  const next = await start(t);
  await next.call('/events', { body: [catalog, write(50)], headers: { 'x-but-why-process': 'a', 'x-but-why-batch': '7' } });
  assert.equal(next.store.writes(cell()).length, 1);
});

test('a batch that was cut off was not taken: it counts when it comes again', async (t) => {
  const collector = await start(t);
  const headers = { authorization: `Bearer ${collector.token}`, 'x-but-why-run': 'run-1', 'x-but-why-process': 'a', 'x-but-why-batch': '1' }, body = JSON.stringify([catalog, write(20)]);
  const cut = http.request(`${collector.url}/events`, { method: 'POST', headers }).on('error', () => {});
  await new Promise((resolve) => { cut.write(body.slice(0, 50), resolve); });
  await collector.call('/health');                           // by now the server has the first half
  cut.destroy();
  assert.equal((await fetch(`${collector.url}/events`, { method: 'POST', headers, body })).status, 200);
  assert.equal(collector.store.writes(cell()).length, 1);
});

test('the answer to a batch is lost, as after a long breakpoint: the app sends it again, and its write counts once', async (t) => {
  const collector = await start(t);
  let sent = 0, cut = false;
  const between = net.createServer((app) => {
    const line = net.connect(Number(new URL(collector.url).port), '127.0.0.1');
    for (const end of [app, line]) end.on('error', () => {}).on('close', () => { app.destroy(); line.destroy(); });
    app.on('data', (data) => { cut = String(data).includes('update users') && ++sent === 1; line.write(data); });
    line.on('data', (data) => { if (cut) app.destroy(); else app.write(data); });
  }).listen(0, '127.0.0.1');
  t.after(() => between.close());
  await once(between, 'listening');
  const app = run(t, { url: `http://127.0.0.1:${between.address().port}`, token: collector.token }, `
    send(catalog); await delivered();
    send({ t: 'request', id: 'r1', method: 'POST', path: '/buy', at: 1 }); send(write(20)); await delivered();
    send({ t: 'response', id: 'r1', status: 200, at: 2 });
    process.disconnect();`);
  assert.deepEqual(await app.ended, { status: 0, err: '' });
  const { status, writes, queries } = collector.store.request('r1');
  assert.deepEqual({ status, writes, queries: queries.length, sent }, { status: 200, writes: 1, queries: 1, sent: 2 });
});

test('the current value: in the form of the history, gone, or why it could not be read', async (t) => {
  const collector = await start(t);
  assert.deepEqual(await collector.readNow(cell()), { error: 'not connected' });
  await collector.call('/events', { body: [catalog] });
  assert.deepEqual(await collector.readNow(cell()), { error: 'not connected' });

  const answers = { coins: { value: '20' }, price: { value: '1234.50' }, id: { gone: true }, name: { error: { code: '42501', message: 'permission denied' } } };
  const { asked } = await connect(t, collector, ({ cell }) => answers[cell.column]);
  assert.deepEqual(await Promise.all(['coins', 'price', 'id', 'name'].map((name) => collector.readNow(cell(name)))),
    [{ stored: '20' }, { stored: '1234.5' }, { gone: true }, { error: 'permission denied' }]);
  assert.deepEqual(asked[0], { do: 'read', db: 'local', cell: cell() });
  answers.coins = { value: null };
  assert.deepEqual(await collector.readNow(cell()), { stored: null });
});

test('two commands on one database: the one that can answer does', async (t) => {
  const collector = await start(t);
  for (const run of ['run-1', 'run-2']) await collector.call('/events', { body: [catalog], headers: { 'x-but-why-run': run } });
  await connect(t, collector, () => ({ error: { code: null, message: 'no' } }), 'run-1');
  await connect(t, collector, () => ({ value: '7' }), 'run-2');
  assert.deepEqual(await collector.readNow(cell()), { stored: '7' });
});

test('a database with many names: one is asked after the other, the newest first, and only a few', async (t) => {
  const collector = await start(t), names = ['a', 'b', 'c', 'd', 'e'];
  await collector.call('/events', { body: names.map((db) => ({ ...catalog, db })) });
  const answers = {}, order = [];
  let open = 0, most = 0;
  await connect(t, collector, async ({ db }) => {
    order.push(db);
    most = Math.max(most, ++open);
    await new Promise((resolve) => setTimeout(resolve, 30));
    open--;
    return answers[db] ?? { error: { code: null, message: `no from ${db}` } };
  });
  answers.e = { value: '5' };
  assert.deepEqual([await collector.readNow(cell()), order.splice(0)], [{ stored: '5' }, ['e']]);
  answers.e = undefined;
  answers.d = { gone: true };
  assert.deepEqual([await collector.readNow(cell()), order.splice(0)], [{ gone: true }, ['e', 'd']]);
  answers.d = undefined;
  answers.b = { value: '2' };                                // too far down
  assert.deepEqual([await collector.readNow(cell()), order.splice(0), most], [{ error: 'no from e' }, ['e', 'd', 'c'], 1]);
});

test('the newest name says nothing, as at a breakpoint: the next one is asked after a second', async (t) => {
  const collector = await start(t);
  await collector.call('/events', { body: ['old', 'new'].map((db) => ({ ...catalog, db })) });
  const { asked } = await connect(t, collector, ({ db }) => (db === 'old' ? { value: '7' } : undefined));
  const begin = performance.now();
  assert.deepEqual(await collector.readNow(cell()), { stored: '7' });
  assert.ok(performance.now() - begin < allowed(3_000));
  assert.deepEqual(asked.map(({ db }) => db), ['new', 'old']);
});

test('several names and no answer: a card waits as long as for one', async (t) => {
  const collector = await start(t);
  await collector.call('/events', { body: ['a', 'b', 'c', 'd'].map((db) => ({ ...catalog, db })) });
  const { asked } = await connect(t, collector, () => undefined);
  const begin = performance.now();
  assert.deepEqual(await collector.readNow(cell()), { error: 'timeout' });
  assert.ok(performance.now() - begin < allowed(8_000), `${performance.now() - begin} ms`);
  assert.deepEqual(asked.map(({ db }) => db), ['d', 'c', 'b']);
});

test('no answer: timeout, but not before a database far away had its time', async (t) => {
  const collector = await start(t);
  await collector.call('/events', { body: [catalog] });
  await connect(t, collector, () => undefined);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const now = collector.readNow(cell());
  t.mock.timers.tick(7_000);
  assert.equal(await Promise.race([now, new Promise((resolve) => { setImmediate(resolve, 'still waiting'); })]), 'still waiting');
  t.mock.timers.tick(500);
  assert.deepEqual(await now, { error: 'timeout' });
});

test('a column that Postgres does not have: the app is asked for a new catalog', async (t) => {
  const collector = await start(t);
  await collector.call('/events', { body: [catalog] });
  const { asked } = await connect(t, collector, (command) => (command.do === 'read' ? { error: { code: '42703', message: 'no column' } } : { done: true }));
  assert.deepEqual(await collector.readNow(cell()), { error: 'no column' });
  await until(() => asked.length === 2, 'the question for the catalog');
  assert.deepEqual(asked[1], { do: 'catalog', db: 'local' });
});

test('a query on a new column waits for the catalog that the app sends', async (t) => {
  const collector = await start(t);
  await collector.call('/events', { body: [catalog] });
  const { asked } = await connect(t, collector, () => undefined);
  const added = { ...write(5), text: 'update users set level = $1 where id = $2' };
  assert.equal((await collector.call('/events', { body: [added] })).status, 200);          // answered although it waits: the catalog comes the same way
  await until(() => asked.length === 1, 'the question for the catalog');
  assert.deepEqual(collector.store.writes(cell('level')), []);
  await collector.call('/events', { body: [{ ...catalog, columns: [...catalog.columns, column('level', 'int4', 4)] }] });
  assert.deepEqual(collector.store.writes(cell('level')).map(({ stored }) => stored), ['5']);
});

test('what is watched: what came before, then what comes, each once', async (t) => {
  const collector = await start(t);
  const pg = { t: 'watching', name: 'pg 8.23.1', known: true }, prisma = { t: 'watching', name: 'Prisma 7.10.1', known: false };
  const events = (run, ...body) => collector.call('/events', { body, headers: { 'x-but-why-run': run } });
  await events('run-1', pg);
  const heard = [], stop = new AbortController();
  collector.onWatching('run-1', (event) => heard.push(event));
  const { body } = await collector.call('/watching?run=run-1', { signal: stop.signal });
  let read = '';
  const reading = (async () => { for await (const part of body.pipeThrough(new TextDecoderStream())) read += part; })().catch(() => {});
  await events('run-2', { ...pg, name: 'another project' });
  await events('run-1', pg, prisma);
  const expected = [pg, prisma].map(({ name, known }) => ({ name, known }));
  await until(() => read.split('\n').length === 3, 'two lines');
  assert.deepEqual([heard, read.trim().split('\n').map((line) => JSON.parse(line))], [expected, expected]);
  stop.abort();
  await reading;
});

/** Reports events as a process of this project does. */
const tellFrom = (collector) => (run, project, ...body) => collector.call('/events', { body, headers: { 'x-but-why-run': run, 'x-but-why-root': project } });
const opened = (id) => ({ t: 'request', id, method: 'GET', path: '/', at: 1 });

/** Four commands that listen to one collector. Gives what each hears from now on, apart from what its own processes say. */
async function listeners(t) {
  const collector = await start(t), heard = { page: [], api: [], late: [], blog: [] };
  for (const [run, names] of Object.entries(heard)) collector.onWatching(run, ({ name }) => names.push(name));
  const since = () => Object.fromEntries(Object.entries(heard).map(([run, names]) => [run, names.splice(0)]).filter(([, names]) => names.length));
  since();
  return { tell: tellFrom(collector), since };
}
const watching = (name, known = true) => ({ t: 'watching', name, known });
const response = (id, status = 200) => ({ t: 'response', id, status, at: 2 });

test('what every command hears: its first answer, and that a library was loaded in its project, whichever terminal was first', async (t) => {
  const { tell, since } = await listeners(t);
  await tell('page', 'shop', watching('http'), opened('p'));
  await tell('api', 'shop', watching('http2', false), watching('Node 20.19.4', false), watching('page'), watching('Drizzle on another driver', false), watching('mongodb', false));
  await tell('blog', 'blog', watching('http'));
  assert.deepEqual(since(), { page: ['http'], api: ['http2', 'Node 20.19.4', 'page', 'Drizzle on another driver', 'mongodb'], blog: ['http'] });
  await tell('api', 'shop', watching('pg 8.23.1'));
  assert.deepEqual(since(), { page: ['library', 'other library'], api: ['pg 8.23.1', 'library', 'other library'], blog: ['other library'] });
  await tell('page', 'shop', response('p', 503));
  assert.deepEqual(since(), {}, 'the app is not there yet');
  await tell('page', 'shop', response('p'), opened('q'), response('q'));
  await tell('late', 'shop', watching('http'));
  assert.deepEqual(since(), { page: ['response'], late: ['http', 'library', 'other library'] });
});

test('every library that is watched is one for its project, whatever its name', async (t) => {
  const collector = await start(t), tell = tellFrom(collector), libraries = [...DRIVERS.keys(), 'Drizzle', 'Prisma'], heard = [];
  for (const name of [...libraries, 'http', 'page', 'pg-native']) {
    collector.onWatching(name, (event) => { if (event.name === 'library') heard.push(name); });
    await tell(name, name, watching(`${name} 1.2.3`));
  }
  assert.deepEqual(heard, libraries);
});

test('a library in the project that the servers of this one ask counts too', async (t) => {
  const { tell, since } = await listeners(t);
  await tell('api', 'api', opened('inner'));
  await tell('page', 'web', opened('p'), { t: 'child', parent: 'p', id: 'inner', at: 2 });
  assert.deepEqual(since(), {});
  await tell('api', 'api', watching('pg 8.23.1'));
  since();
  await tell('page', 'web', opened('q'), { t: 'child', parent: 'q', id: 'unknown', at: 3 });
  assert.deepEqual(since(), {});
  await tell('page', 'web', { t: 'child', parent: 'q', id: 'inner', at: 4 });
  assert.deepEqual(since(), { page: ['library'] });
});

test('the first queries of a project: those of Drizzle and Prisma, and one in a request that came from neither', async (t) => {
  const { tell, since } = await listeners(t);
  await tell('page', 'shop', watching('http'));
  since();
  await tell('api', 'shop', write(1, { requestId: null }));
  assert.deepEqual(since(), {}, 'a migration at the start');
  await tell('api', 'shop', write(1, { via: 'drizzle' }));
  assert.deepEqual(since(), { page: ['Drizzle query'], api: ['Drizzle query'] });
  await tell('api', 'shop', write(2));
  assert.deepEqual(since(), { page: ['query'], api: ['query'] });
});

test('a local server without the tool answered: only the command hears it whose server asked', async (t) => {
  const { tell, since } = await listeners(t);
  await tell('page', 'shop', opened('p'), { t: 'child', parent: 'p', id: null, at: 2 });
  assert.deepEqual(since(), {}, 'the connection broke');
  await tell('page', 'shop', opened('p'), { t: 'child', parent: 'p', id: null, at: 2, unwatched: true });
  await tell('api', 'shop', watching('http'));
  assert.deepEqual(since(), { page: ['elsewhere'], api: ['http'] });
});

test('a command hears that another one is there, not of one that only has a process left', async (t) => {
  const collector = await start(t), tell = tellFrom(collector), first = [], second = [];
  collector.onWatching('first', ({ name }) => first.push(name));
  await tell('gone', 'shop', watching('http'));
  assert.deepEqual(first, []);
  collector.onWatching('second', ({ name }) => second.push(name));
  assert.deepEqual([first, second], [['other command'], ['other command']]);
});

test('a value that was not found: the card knows whether this project has used a database, whatever others on this collector did', async (t) => {
  const collector = await start(t), tell = tellFrom(collector), query = write(20, { requestId: null });
  const unused = async (...requestIds) => {
    const { source, noQuery } = await (await collector.call('/api/card', { body: { requestIds, shown: { text: 'nowhere' } } })).json();
    assert.equal(source.kind, 'missing');
    return noQuery;
  };
  await tell('page', 'shop', opened('home'));
  assert.deepEqual([await unused('home'), await unused('forgotten'), await unused()], [true, true, true]);
  await tell('blog', 'blog', catalog, opened('post'), query);
  assert.deepEqual([await unused('post'), await unused('home')], [false, true]);
  assert.deepEqual([await unused('forgotten'), await unused()], [false, false], 'nobody knows whose page this is');
  await tell('page', 'shop', opened('news'), { t: 'child', parent: 'news', id: 'post' });
  assert.deepEqual([await unused('news'), await unused('home')], [false, true], 'its server asked the blog');
  await tell('api', 'shop', catalog, query);
  assert.equal(await unused('home'), false, 'the API of the project, in another terminal');

  // The queries went to the collector before this one. What a new one gets first is the catalog.
  await tell('bank', 'bank', opened('account'));
  assert.equal(await unused('account'), true);
  await tell('bank', 'bank', catalog);
  assert.equal(await unused('account'), false);
});

test('an error in an answer to the page is an answer, and nothing to say is an empty one', async (t) => {
  const collector = await start(t);
  for (const response of [await collector.call('/api/nothing', { body: {} }), await fetch(`${collector.url}/api/last`, { method: 'POST', body: '[{', headers: { authorization: `Bearer ${collector.token}` } })]) {
    const { error, ...rest } = await response.json();
    assert.deepEqual([response.status, typeof error, rest], [200, 'string', {}]);
  }
  const nothing = await collector.call('/api/page', { body: [] });
  assert.deepEqual([nothing.status, await nothing.text()], [200, '']);
});

const bought = [{ t: 'request', id: 'r1', method: 'POST', path: '/buy', at: 1 }, { t: 'response', id: 'r1', status: 200, at: 2 },
  { t: 'initiator', tab: 'tab', requestId: 'r1', clickId: 'c1', label: 'Buy' }];
const lastLine = async (collector) => (await (await collector.call('/api/last', { body: { tab: 'tab', page: '/', lang: 'en' } })).json())?.line;

test('the page asks while earlier events are still on their way: the answer knows them', async (t) => {
  const collector = await start(t);
  const body = JSON.stringify([catalog, ...bought, write(20)]);
  const events = http.request(`${collector.url}/events`, { method: 'POST', headers: { authorization: `Bearer ${collector.token}`, 'x-but-why-run': 'run-1' } });
  const taken = new Promise((resolve, reject) => { events.on('response', (response) => resolve(response.resume().statusCode)).on('error', reject); });
  await new Promise((resolve) => { events.write(body.slice(0, 50), resolve); });
  await collector.call('/health');                           // by now the server has the first half
  const line = lastLine(collector);
  await collector.call('/health');                           // and the question
  events.end(body.slice(50));
  assert.match(await line, /^"Buy", POST \/buy, 200, 1 write seen$/);
  assert.equal(await taken, 200);
});

test('an app that stands at a breakpoint while it sends does not hold up the page', async (t) => {
  const collector = await start(t);
  await collector.call('/events', { body: [catalog, ...bought, write(20)] });
  const events = http.request(`${collector.url}/events`, { method: 'POST', headers: { authorization: `Bearer ${collector.token}` } }).on('error', () => {});
  t.after(() => events.destroy());
  await new Promise((resolve) => { events.write('[', resolve); });
  await collector.call('/health');
  assert.match(await lastLine(collector), /1 write seen$/);
  const { source, incomplete } = await (await collector.call('/api/card', { body: { requestIds: ['r1', 'r2'], shown: { text: 'nowhere' } } })).json();
  assert.deepEqual([source.kind, incomplete], ['missing', true]);
});

test('the app could not send everything before the question, or a request never came here: the card says that something is missing', async (t) => {
  const collector = await start(t), late = { 'x-but-why-late': '1' };
  await collector.call('/events', { body: [catalog, ...bought, { ...bought[0], id: 'running' }] });
  const card = async (requestIds, headers) => (await collector.call('/api/card', { body: { requestIds, shown: { text: 'nowhere' }, lang: 'en' }, headers })).json();
  for (const [requestIds, headers, expected] of [[['r1', 'unknown'], late, true], [['r1', 'running'], late, true], [['r1'], late, false], [['r1', 'unknown'], {}, true], [['r1', 'running'], {}, false]]) {
    const { source, truncated, incomplete, prompt } = await card(requestIds, headers);
    assert.deepEqual([source.kind, truncated, incomplete, prompt.includes('I do not have everything the page read.')], ['missing', expected, expected, expected], requestIds.join());
  }
});

test('the page asks while a query waits for a newer catalog: the answer knows the query', async (t) => {
  const collector = await start(t);
  await collector.call('/events', { body: [catalog, ...bought] });
  await connect(t, collector, async () => {
    await collector.call('/events', { body: [{ ...catalog, columns: [...catalog.columns, column('level', 'int4', 4)] }] });
    return { done: true };
  });
  await collector.call('/events', { body: [{ ...write(5), text: 'update users set level = $1 where id = $2' }] });
  assert.match(await lastLine(collector), /1 write seen$/);
});

test('a process at a breakpoint owes a newer catalog: the page waits two seconds for it, not until the question runs out', async (t) => {
  const collector = await start(t);
  await collector.call('/events', { body: [catalog, ...bought, write(20)] });
  const { asked } = await connect(t, collector, () => undefined);
  await collector.call('/events', { body: [{ ...write(5), requestId: 'r2', text: 'update users set level = $1 where id = $2' }] });
  await until(() => asked.length === 1, 'the question for the catalog');
  const start_ = performance.now();
  assert.match(await lastLine(collector), /1 write seen$/);
  const time = performance.now() - start_;
  assert.ok(time > 1_500 && time < 7_000, `${time} ms`);     // the question runs out after 7.5 s
});

test('the page asks before the first catalog has come: the answer knows the query', async (t) => {
  const collector = await start(t);
  await collector.call('/events', { body: [...bought, write(20)] });          // the app's process still reads the catalog, on a connection of its own
  const line = lastLine(collector);
  await collector.call('/health');                           // by now the server has the question
  await collector.call('/events', { body: [catalog] });
  assert.match(await line, /1 write seen$/);
});

test('the process restarts: old writes stay, the new process answers readNow', async (t) => {
  const collector = await start(t);
  // As with Prisma: every start gives the database another name.
  const app = (coins) => run(t, collector, `
    const db = 'prisma:${coins}', own = { ...catalog, db };
    send(own);
    if (${coins} === 20) send(write(20, { db }));
    const read = async ({ column }) => {
      if (column === 'price') throw Object.assign(new Error('permission denied'), { code: '42501' });
      return column === 'coins' ? '${coins}' : undefined;
    };
    listen({ knows: (name) => name === db, read, catalog: async () => send(own) });
    say('ready');
    await word();`);
  const first = app(20);
  await until(async () => 'stored' in await collector.readNow(cell()), 'the first process');
  assert.deepEqual(await collector.readNow(cell()), { stored: '20' });
  await stopTree(first.child);
  await until(async () => (await collector.readNow(cell())).error === 'not connected', 'the first process to be gone');

  app(30);
  await until(async () => 'stored' in await collector.readNow(cell()), 'the new process');
  assert.deepEqual([await collector.readNow(cell()), await collector.readNow(cell('id')), await collector.readNow(cell('price'))], [{ stored: '30' }, { gone: true }, { error: 'permission denied' }]);
  assert.deepEqual(collector.store.writes(cell()).map(({ stored }) => stored), ['20']);
});

test('Prisma names its database anew at every start: a name whose process has ended is not asked, what it told stays', async (t) => {
  const collector = await start(t);
  const refuse = ({ db }) => (db === current ? { error: { code: '42501', message: 'permission denied' } } : undefined);     // a process does not know the names of others
  let current;
  const begin = async (no) => {
    current = `prisma:${no}`;
    const app = await connect(t, collector, refuse, 'run-1', `process ${no}`);
    await collector.call('/events', { body: [{ ...catalog, db: current }, write(no, { db: current, at: no })], headers: { 'x-but-why-process': `process ${no}` } });
    return app;
  };
  const known = () => collector.store.known('shop:5:1').map(({ db }) => db);
  for (const no of [1, 2, 3]) {
    const app = await begin(no);
    assert.deepEqual(known(), [current]);
    assert.deepEqual(await collector.readNow(cell()), { error: 'permission denied' });      // not after the time limit of a name that nobody knows
    assert.equal(app.asked.length, 1);
    // Its last events may come after the end of its open request.
    app.leave();
    await until(() => !known().length, 'the end of the process');
    await collector.call('/events', { body: [write(no * 10, { db: current, at: no + 0.5 })], headers: { 'x-but-why-process': `process ${no}` } });
  }
  assert.deepEqual(collector.store.writes(cell()).map(({ stored }) => stored), ['30', '3', '20', '2', '10', '1']);
});

test('one process of two ends: the database they share is still known', async (t) => {
  const collector = await start(t);
  const apps = [];
  for (const [process, value] of [['a', '1'], ['b', '2']]) {
    apps.push(await connect(t, collector, () => ({ value }), 'run-1', process));
    await collector.call('/events', { body: [catalog], headers: { 'x-but-why-process': process } });
  }
  apps[0].leave();
  await until(async () => (await collector.readNow(cell())).stored === '2', 'only the second one to answer');
  await collector.call('/events', { body: [{ ...catalog, db: 'another', identity: 'other:6:1' }], headers: { 'x-but-why-process': 'b' } });
  assert.deepEqual(await collector.readNow(cell()), { stored: '2' });
});

test('the collector goes away: the app keeps answering; a new one gets catalog and models first', async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), 'but-why-server-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'collector.json');
  const collector = await start(t);
  const app = run(t, collector, `
    const read = { t: 'objects', via: 'prisma', db: 'local', tx: null, model: 'User', action: 'findMany', args: {}, result: [{ id: 'u1', balance: 20 }], truncated: false, error: null,
      requestId: 'r2', site: null, at: 2 };
    const field = (name, column) => ({ name, column, kind: 'scalar', type: 'String', labels: null });
    send(catalog);
    send({ t: 'models', db: 'local', models: { User: { schema: null, table: 'users', fields: [field('id', 'id'), field('balance', 'coins')] } } });
    listen({ knows: () => true, read: async () => '20', catalog: async () => {} });
    say('ready');
    await word();
    send(read);
    say('goes on');
    await word();`, { BUT_WHY_FILE: file });
  await until(async () => 'stored' in await collector.readNow(cell()), 'the app');
  await collector.close();
  app.tell('read');
  await app.says('goes on');

  const next = await start(t);
  await writeFile(file, JSON.stringify({ url: next.url, token: next.token, pid: process.pid }));
  await until(() => next.store.reads(['r2']).length, 'the query');
  assert.deepEqual(next.store.reads(['r2']).map(({ codeName, stored }) => [codeName, stored]), [['id', 'u1'], ['balance', '20']]);
  await until(async () => 'stored' in await next.readNow(cell()), 'the app at the new collector');
});

test('an open connection does not keep a script alive', async (t) => {
  const collector = await start(t);
  const script = run(t, collector, `
    say('runs');
    process.disconnect();
    send(catalog);
    send(write(20));
    listen({ knows: () => true, read: async () => '20', catalog: async () => {} });`);
  await script.says('runs');
  await until(() => script.child.exitCode !== null, 'the end of the script', 9_000);       // after 10 s without a word a connection closes in any case
  assert.deepEqual(await script.ended, { status: 0, err: '' });
  assert.equal(collector.store.writes(cell()).length, 1);
});

test('close() ends every open answer and question', async (t) => {
  const collector = await start(t);
  await collector.call('/events', { body: [catalog] });
  const { body } = await collector.call('/watching?run=run-1');
  await connect(t, collector, () => undefined);
  const now = collector.readNow(cell());
  await collector.close();
  assert.deepEqual(await now, { error: 'not connected' });
  await assert.rejects((async () => { for await (const _ of body); throw new Error('ended'); })());
  await assert.rejects(collector.call('/health'));
});

test('the event that says which Django is watched may tell the zone it shows times in: the history keeps it for that run', async (t) => {
  const collector = await start(t);
  const said = [];
  collector.store.reported = (run, zone) => said.push([run, zone]);
  assert.equal((await collector.call('/events', { body: [{ t: 'watching', name: 'Django 6.1.4', known: true, zone: 'Asia/Kolkata' }, { t: 'watching', name: 'pg 8.23.1', known: true }] })).status, 200);
  assert.deepEqual(said.filter(([, zone]) => zone), [['run-1', 'Asia/Kolkata']]);
});

test('a framework or a driver of Python tells the history that this run is one of Python, a library of Node does not, and the zone stays', async (t) => {
  const collector = await start(t), request = (id) => ({ t: 'request', id, method: 'GET', path: '/', at: 1 });
  const watching = (name, more) => ({ t: 'watching', name, known: true, ...more });
  const tell = (run, ...events) => collector.call('/events', { body: events, headers: { 'x-but-why-run': run, 'x-but-why-root': encodeURIComponent('C:/shop') } });
  await tell('python', request('r1'), watching('sqlite3 3.55.0'));
  await tell('node', request('r2'), watching('pg 8.23.1'));
  await tell('django', request('r3'), watching('Django 6.1.4', { zone: 'Asia/Kolkata' }));
  await tell('django', watching('psycopg 3.3.11'));
  assert.deepEqual(['r1', 'r2', 'r3'].map((id) => collector.store.isOfPython(id)), [true, false, true]);
  assert.deepEqual(['r1', 'r2', 'r3'].map((id) => collector.store.zonesOf(id)), [[], [], ['Asia/Kolkata']]);
});

test('an app on Python without a query is told the libraries of Python, not those of Node', async (t) => {
  const collector = await start(t), tell = tellFrom(collector);
  const told = async (id) => {
    const card = await (await collector.call('/api/card', { body: { requestIds: [id], shown: { text: 'nowhere' } } })).json();
    return JSON.stringify(cardView(card, 'en')) + cardPrompt(card, 'en');
  };
  await tell('py', 'shop', { t: 'watching', name: 'Flask 3.1.3', known: true }, opened('api'));
  await tell('js', 'blog', opened('post'));
  const python = await told('api');
  assert.match(python, /sqlite3, psycopg, psycopg2, PyMySQL or mysqlclient/);
  assert.doesNotMatch(python, /better-sqlite3|mysql2/);
  assert.match(await told('post'), /better-sqlite3/);
});
