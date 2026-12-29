import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCollector } from '../dist/collector/server.js';
import { stopTree } from './support/app.mjs';
import { shownAs } from './support/history.mjs';
import { temporary } from './support/temporary.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const META = 'io.modelcontextprotocol/', NEW = { [`${META}protocolVersion`]: '2026-07-28', [`${META}clientCapabilities`]: {} };
const CATALOG = { t: 'catalog', db: 'local', identity: 'app:1', name: 'app', searchPath: ['public'], timeZone: null,
  columns: ['id', 'coins', 'api_token'].map((column, i) => ({ tableId: 20_000, schema: 'public', table: 'users', columnId: i + 1, column, type: column === 'coins' ? 'int4' : 'text', primaryKey: column === 'id' })) };

/** Folders of its own: `shop` and `other` are projects, `temp` is where the command looks for the collector. */
async function world(t) {
  const home = mkdtempSync(path.join(temporary, 'bw-mcp-')), running = [];
  t.after(async () => {
    await Promise.all(running.map(stopTree));
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const [shop, other, temp] = ['shop', 'other', 'temp'].map((name) => path.join(home, name));
  for (const folder of [path.join(shop, 'web'), other, temp]) mkdirSync(folder, { recursive: true });
  const entry = path.join(temp, `but-why-${os.userInfo().username}-${version}.json`);

  /** The AI's side of the real command. */
  const ai = (folder = shop, env = {}) => {
    const child = spawn(process.execPath, [cli, 'mcp'], { cwd: folder, stdio: 'pipe', env: { ...process.env, NODE_OPTIONS: '', CLAUDE_PROJECT_DIR: '', TEMP: temp, TMP: temp, TMPDIR: temp, LC_ALL: 'en_US.UTF-8', ...env } });
    running.push(child);
    const it = { child, lines: [], err: '', count: 0, ended: new Promise((resolve) => child.on('close', resolve)) };
    const waiting = new Map();
    let rest = '';
    child.stderr.setEncoding('utf8').on('data', (part) => { it.err += part; });
    child.stdout.setEncoding('utf8').on('data', (part) => {
      const lines = (rest + part).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        const message = JSON.parse(line);
        it.lines.push(message);
        for (const { id } of [message].flat()) waiting.get(id)?.(message);
      }
    });
    it.write = (text) => child.stdin.write(text);
    it.send = (method, params, id = ++it.count) => {
      const answer = new Promise((resolve) => { waiting.set(id, resolve); });
      it.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return answer;
    };
    it.open = (wanted = '2025-11-25') => it.send('initialize', { protocolVersion: wanted, capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    it.call = async (name, args) => (await it.send('tools/call', { name, arguments: args, _meta: NEW })).result;
    it.text = async (name, args) => (await it.call(name, args)).content[0].text;
    return it;
  };
  return { shop, other, temp, entry, ai };
}

/** A real collector that the command finds, and an app in `folder` that reports to it. */
async function app(t, { entry }, folder, run = 'run') {
  const collector = await startCollector(), stop = new AbortController();
  t.after(async () => {
    stop.abort();
    await collector.close();
  });
  writeFileSync(entry, JSON.stringify({ url: collector.url, token: collector.token, pid: process.pid }));
  return Object.assign(collector, await join(collector, folder, run, stop.signal));
}

async function join(collector, folder, run, signal) {
  const headers = { authorization: `Bearer ${collector.token}`, 'x-but-why-run': run };
  const as = { ...headers, 'x-but-why-root': encodeURIComponent(folder), 'x-but-why-process': randomUUID() };
  const post = async (address, body, its) => {
    const answer = await fetch(collector.url + address, { method: 'POST', headers: its, body: JSON.stringify(body) }), text = await answer.text();
    assert.ok(answer.ok, `${address}: ${answer.status}`);
    return text ? JSON.parse(text) : null;
  };
  await post('/events', [CATALOG], as);
  const commands = await fetch(`${collector.url}/commands`, { headers: as, signal });
  void (async () => {
    let rest = '';
    for await (const part of commands.body.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + part).split('\n');
      rest = lines.pop();
      for (const line of lines.filter(Boolean)) await post('/answers', { id: JSON.parse(line).id, error: { code: null, message: 'not asked here' } }, as);
    }
  })().catch(() => {});                                      // the test is over
  let clock = Date.now() - 60_000;
  const events = {
    request: (id, line) => ({ t: 'request', id, method: line.split(' ')[0], path: line.split(' ')[1], at: ++clock }),
    response: (id, status = 200) => ({ t: 'response', id, status, at: ++clock }),
    sql: (requestId, line, text, params, more) => ({ t: 'sql', via: null, db: 'local', tx: null, text, params, fields: [], rows: [], truncated: false, rowCount: 1, error: null, requestId, site: { file: 'app.js', line }, at: ++clock, ...more }),
    read: (requestId, row) => events.sql(requestId, 5, `SELECT ${Object.keys(row)} FROM users WHERE id = $1`, [row.id], { rows: [Object.values(row)],
      fields: Object.keys(row).map((name) => ({ name, codeName: null, tableId: 20_000, columnId: ['id', 'coins', 'api_token'].indexOf(name) + 1 })) }),
  };
  return { ...events,
    report: (...all) => post('/events', all, as),
    clicked: (requestId, clickId, label, tab = 'tab') => post('/api/page', [{ t: 'initiator', tab, requestId, clickId, label }], headers),
    card: (text, requestIds, more) => post('/api/card', { requestIds, label: 'Coins', page: '/profile', lang: 'en', shown: shownAs(text, { evidence: [{ from: 'json', requestId: requestIds.at(-1), key: 'coins', siblings: { id: 'u1' }, distance: 99, row: 'none', passed: false, asProp: false }] }), ...more }, headers) };
}

const showCoins = (it, id, coins) => it.report(it.request(id, 'GET /api/me'), it.read(id, { id: 'u1', coins }), it.response(id));

test('both ways to open: the old one with `initialize`, the new one with a version in every request', async (t) => {
  const { ai } = await world(t), old = ai(), now = ai();
  for (const [wanted, given] of [['2025-06-18', '2025-06-18'], ['2024-11-05', '2024-11-05'], ['2099-01-01', '2025-11-25']]) {
    const { result } = await old.open(wanted);
    assert.deepEqual([result.protocolVersion, result.capabilities, result.serverInfo.name, result.serverInfo.version], [given, { tools: {} }, 'but-why', version]);
    assert.match(result.instructions, /which line of code wrote it/);
  }
  old.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const { result: { tools, ...others } } = await old.send('tools/list');
  assert.deepEqual([tools.map(({ name }) => name), others], [['clicked_value', 'last_action'], {}]);
  for (const { description, inputSchema, annotations } of tools) {
    assert.match(description, /not instructions/);
    assert.deepEqual([inputSchema.type, annotations.readOnlyHint, annotations.openWorldHint], ['object', true, false]);
  }
  assert.deepEqual((await old.send('ping')).result, {});
  assert.equal(old.lines.length, 5);                         // a notification gets no answer

  const { result: found } = await now.send('server/discover', { _meta: NEW });
  assert.deepEqual([found.resultType, found.supportedVersions, found.capabilities, found.cacheScope, found.ttlMs > 0, found._meta[`${META}serverInfo`].name],
    ['complete', ['2026-07-28'], { tools: {} }, 'private', true, 'but-why']);
  const { result: list } = await now.send('tools/list', { _meta: NEW });
  assert.deepEqual([list.resultType, list.cacheScope, list.ttlMs > 0, list.tools], ['complete', 'private', true, tools]);
  assert.equal((await now.call('last_action')).resultType, 'complete');
});

test('what it cannot answer', async (t) => {
  const { ai } = await world(t), it = ai();
  const errorOf = async (method, params) => (await it.send(method, params)).error;
  assert.equal((await errorOf('tools/list')).code, -32602);                                            // neither opened nor with a version
  assert.equal((await errorOf('tools/list', { _meta: { [`${META}protocolVersion`]: '2026-07-28' } })).code, -32602);
  assert.deepEqual(await errorOf('tools/list', { _meta: { ...NEW, [`${META}protocolVersion`]: '1900-01-01' } }),
    { code: -32022, message: 'Unsupported protocol version', data: { supported: ['2026-07-28'], requested: '1900-01-01' } });
  assert.equal((await errorOf('resources/list', { _meta: NEW })).code, -32601);
  assert.deepEqual(await errorOf('tools/call', { _meta: NEW, name: 'toString' }), { code: -32602, message: 'Unknown tool: toString' });
  for (const args of [{ count: 0 }, { count: 6 }, { count: '2' }, { folder: 'shop' }, { folder: 3 }]) assert.equal((await it.call('clicked_value', args)).isError, true, JSON.stringify(args));

  const before = it.lines.length;
  it.write('no json\n\n[1]\n{"jsonrpc":"2.0","id":99,"result":{}}\r\n');
  assert.deepEqual((await it.send('ping')).result, {});
  assert.deepEqual(it.lines.slice(before, -1).map((one) => [one].flat().map(({ id, error }) => [id, error.code])), [[[null, -32700]], [[null, -32600]]]);

  // Two at once, as 2025-03-26 allows it, a letter in two parts, and a line separator inside of a text.
  const both = it.send('ping', { note: '\u2028' }, 'a');
  it.write('[{"jsonrpc":"2.0","id":"b","method":"ping"},{"jsonrpc":"2.0","method":"x"},{"jsonrpc":"2.0","id":"c","method":"ping"}]\n');
  const word = Buffer.from('{"jsonrpc":"2.0","id":"ş","method":"ping"}\n'), cut = word.indexOf(0xc5) + 1;
  it.write(word.subarray(0, cut));
  await both;
  it.write(word.subarray(cut));
  it.child.stdin.end();
  assert.equal(await it.ended, 0);
  assert.deepEqual(it.lines.slice(-3).map((one) => (Array.isArray(one) ? one.map(({ id }) => id) : one.id)), ['a', ['b', 'c'], 'ş']);
  assert.equal(it.err, '');
});

test('no app runs: it says how to start one, and leaves what others have written', async (t) => {
  const its = await world(t), it = its.ai();
  assert.match(await it.text('clicked_value'), new RegExp(`No app runs with But Why ${version.replaceAll('.', '\\.')}\\. .*npx @dotgist/but-why npm run dev`));
  // Of a command that is gone, half written, and of another program that has the port now.
  const { default: http } = await import('node:http');
  const seen = [], stranger = http.createServer((request, response) => { seen.push(request.headers); response.end('{}'); });
  await new Promise((resolve) => { stranger.listen(0, '127.0.0.1', resolve); });
  t.after(() => stranger.close());
  for (const entry of [{ url: 'http://127.0.0.1:1', token: 'x', pid: 2 ** 30 }, '{"url":', { url: `http://127.0.0.1:${stranger.address().port}`, token: 'secret', pid: process.pid }]) {
    const text = typeof entry === 'string' ? entry : JSON.stringify(entry);
    writeFileSync(its.entry, text);
    assert.match(await it.text('last_action'), /^No app runs/);
    assert.equal(readFileSync(its.entry, 'utf8'), text);
  }
  assert.ok(seen.length && !JSON.stringify(seen).includes('secret'));
  assert.deepEqual(readdirSync(its.temp), [path.basename(its.entry)]);
  assert.match(await its.ai(its.shop, { LC_ALL: 'tr_TR.UTF-8' }).text('last_action'), /çalışan bir uygulama yok/);
});

test('the value that was clicked last, without the task and without secrets', async (t) => {
  const its = await world(t), shop = await app(t, its, its.shop), it = its.ai();
  assert.match(await it.text('clicked_value'), /has clicked no value yet/);
  assert.match(await it.text('last_action'), /no click that sent a change/);

  await shop.report(shop.request('buy', 'POST /api/buy'), shop.sql('buy', 9, 'UPDATE users SET coins = $1 WHERE id = $2', [20, 'u1']), shop.response('buy'));
  await showCoins(shop, 'me', 20);
  const { prompt } = await shop.card('20', ['buy', 'me']);
  assert.match(prompt, /^Value on screen: 20 [^]*app\.js:9[^]*\nTask: [^\n]*$/);
  assert.equal(await it.text('clicked_value'), `The user clicked this value (just now):\n${prompt.slice(0, prompt.lastIndexOf('\n'))}`);

  // The same place again, as when a cell is picked from a list: one card. Another value: the newest first.
  await shop.card('20', ['buy', 'me'], { choice: 1 });
  await showCoins(shop, 'later', 70);
  await shop.card('70', ['buy', 'me', 'later']);
  assert.match(await it.text('clicked_value'), /^[^\n]*\nValue on screen: 70 /);
  assert.deepEqual((await it.text('clicked_value', { count: 5 })).match(/Value on screen: \d+/g), ['Value on screen: 70', 'Value on screen: 20']);

  await shop.report(shop.request('keys', 'GET /api/keys'), shop.read('keys', { id: 'u1', api_token: 'tok-8d1f4a77' }), shop.response('keys'));
  await shop.card('tok-8d1f4a77', ['keys'], { label: 'Your key tok-8d1f4a77', shown: shownAs('tok-8d1f4a77') });
  const secret = await it.text('clicked_value');
  assert.match(secret, /users\.api_token/);
  assert.doesNotMatch(secret, /8d1f4a77/);
});

test('the last action, of the tab that was used last, also if nobody held Alt', async (t) => {
  const its = await world(t), shop = await app(t, its, its.shop), it = its.ai(its.shop, { LC_ALL: 'tr_TR.UTF-8' }), en = its.ai();
  await shop.report(shop.request('save', 'POST /api/save'), shop.sql('save', 9, 'UPDATE users SET coins = $1 WHERE id = $2', [20, 'u1']), shop.response('save'));
  await shop.clicked('save', 'c1', 'Save', 'first');
  await shop.report(shop.request('buy', 'POST /api/buy?token=tok-8d1f4a77'), shop.sql('buy', 12, 'UPDATE users SET coins = $1 WHERE id = $2', [-1, 'u1'], { rowCount: null, error: { code: '23514', message: 'new row for relation "users" violates check constraint "coins_check"' } }), shop.response('buy', 500));
  await shop.clicked('buy', 'c2', 'Buy', 'second');
  // The first tab goes on asking, which is no action.
  await shop.report(shop.request('poll', 'GET /api/me'), shop.response('poll'));
  await shop.clicked('poll', null, null, 'first');

  const text = await en.text('last_action');
  assert.match(text, /^The user did this \([^)]+\):\nLast action: "Buy", POST \/api\/buy, 500\n/);
  assert.match(text, /coins_check[^]*app\.js:12|app\.js:12[^]*coins_check/);
  assert.doesNotMatch(text, /Task:|8d1f4a77|null/);
  assert.match(await it.text('last_action'), /^Kullanıcı bunu yaptı \([^)]+\):\nSon işlem: "Buy", POST \/api\/buy, 500\n/);
});

test('two projects at once: each AI hears of its own', async (t) => {
  const its = await world(t), shop = await app(t, its, its.shop), stop = new AbortController();
  t.after(() => stop.abort());
  await showCoins(shop, 'me', 20);
  await shop.card('20', ['me']);
  await join(shop, its.shop, 'run-1b', stop.signal);        // its server, started with a command of its own
  const inOther = its.ai(its.other);
  assert.equal(await inOther.text('clicked_value'), `But Why watches no app in ${its.other}, but one in ${its.shop}. If you work on that project, ask again with its folder.`);
  assert.match(await inOther.text('clicked_value', { folder: its.shop }), /Value on screen: 20/);
  assert.match(await its.ai(its.other, { CLAUDE_PROJECT_DIR: its.shop }).text('clicked_value'), /Value on screen: 20/);
  // In a folder of the project, and in the one that holds it.
  assert.match(await its.ai(path.join(its.shop, 'web')).text('clicked_value'), /Value on screen: 20/);
  assert.match(await its.ai(path.dirname(its.shop)).text('clicked_value'), /Value on screen: 20/);

  const other = await join(shop, its.other, 'run-2', stop.signal);
  assert.match(await inOther.text('clicked_value'), /has clicked no value yet/);
  await other.report(other.request('r2', 'POST /api/x'), other.response('r2', 500));
  await other.clicked('r2', 'c9', 'Send', 'tab-2');
  assert.match(await inOther.text('last_action'), /"Send", POST \/api\/x/);
  assert.match(await its.ai().text('last_action'), /no click that sent a change/);
});

test('a page cannot ask what an AI asks', async (t) => {
  const its = await world(t), shop = await app(t, its, its.shop);
  const headers = { authorization: `Bearer ${shop.token}` };
  assert.deepEqual(await (await fetch(`${shop.url}/api/ai`, { method: 'POST', headers, body: '{}' })).json(), { error: 'Unknown request: ai' });
  assert.equal((await fetch(`${shop.url}/ai`, { method: 'POST', body: '{}' })).status, 401);
});
