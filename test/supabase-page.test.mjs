import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, transform } from 'esbuild';
import { chromium } from 'playwright';
import { until } from './support/app.mjs';
import { card, read, startPage } from './support/overlay.mjs';
import { allowed } from './support/speed.mjs';

// The page's part: what it tells of supabase-js, the real one, and what it keeps to itself. The database is a server that answers like PostgREST.

const KEY = 'anon-key-that-stays-in-the-page', SESSION = 'session-that-stays-in-the-page';
const SOURCE = `import { createClient } from '/node_modules/supabase.js';
interface Player { id: number; coins: number }

export const supabase = createClient(location.origin, '${KEY}', { global: { headers: { Authorization: 'Bearer ${SESSION}' } }, auth: { persistSession: false } });
const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
const make = <T>(one: T): T => one;
const coinsOf = async (id: number): Promise<number> => (await supabase.from('players').select('coins').eq('id', id).single()).data!.coins;

async function load(): Promise<Player[]> {
  const { data } = await supabase
    .from('players').select('id,name,coins').order('id');
  return data as Player[];
}

async function buy(slow = 0): Promise<void> {
  const { data } = await supabase.from('players').select('coins').eq('id', 1).single();
  await wait(slow);
  await supabase.from('players').update({ coins: data!.coins - 30 }).eq('id', 1);
}

const daily = make(async () => {
  const { data } = await supabase.from('players').select('coins').eq('id', 1).single();
  await wait(150);
  await supabase.from('players').update({ coins: data!.coins + 100 }).eq('id', 1);
});
const gift = make(async () => {
  const coins = await coinsOf(2);
  await supabase.from('players').update({ coins: coins + 1 }).eq('id', 2);
});

const later = supabase.from('players').select('name');
Object.assign(window, { supabase, load, buy, daily, gift, coinsOf, readLater: async () => (await later).data });
async function act(name: string): Promise<void> {
  if (name === 'buy') await buy(1300);
  if (name === 'quick') await buy(300);
  if (name === 'daily') await daily();
}
document.addEventListener('click', ({ target }) => { act((target as HTMLElement).id); });
`;
/** One function for two buttons, as many write it, in React, with all libraries in the same script. */
const SHARED = `import { createClient } from '@supabase/supabase-js';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

const supabase = Object.assign(window, { supabase: createClient(location.origin, '${KEY}', { auth: { persistSession: false } }) }).supabase;
const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

function Other() {
  useEffect(() => { supabase.from('players').select('name').then(() => {}); }, []);
  return null;
}

function Page() {
  const [coins, setCoins] = useState(0);
  const load = async () => {
    const { data } = await supabase.from('players').select('id,coins').eq('id', 1).single();
    setCoins(data!.coins);
  };
  useEffect(() => { load(); }, []);
  const change = async (by: number, ms: number) => {
    const { data } = await supabase.from('players').select('coins').eq('id', 1).single(); // READ
    await wait(ms);
    await supabase.from('players').update({ coins: data!.coins + by }).eq('id', 1); // WRITE
    await load();
  };
  return <main><b>{coins}</b><Other /><button id="buy" onClick={() => change(-30, 400)}>Buy</button><button id="daily" onClick={() => change(100, 0)}>Daily</button></main>;
}
createRoot(document.getElementById('root')!).render(<Page />);
`;
const LINE = (text) => SOURCE.split('\n').findIndex((line) => line.includes(text)) + 1;
const BODY = '<button id="buy">Buy</button><button id="daily">Daily</button><button id="quick">Quick</button><p><span id="value">50</span></p><script type="module" src="/src/app.ts"></script>';

/** Like PostgREST: a table in memory, with a header that tells which rows a write has changed. */
function database() {
  const players = [{ id: 1, name: 'Ada', coins: 50 }, { id: 2, name: 'Bora', coins: 40 }, { id: 3, name: 'Can', coins: 30 }], got = [];
  let broken = 0;
  const answer = async (request, response) => {
    const url = new URL(request.url, 'http://a'), table = url.pathname.split('/').at(-1), parts = [];
    for await (const part of request) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : null, { method, headers } = request;
    got.push({ method, query: url.search, headers });
    const end = (status, json, range = null) => response.writeHead(status, { ...(json !== undefined && { 'content-type': headers.accept?.includes('pgrst.object') ? 'application/vnd.pgrst.object+json' : 'application/json; charset=utf-8' }),
      ...(range && { 'content-range': range }) }).end(json === undefined ? undefined : JSON.stringify(json));
    if (broken > 0 && broken--) return end(503, { message: 'try again' });
    if (!headers.apikey) return end(200, [{ id: 1, coins: 7 }]);
    if (table === 'locked' && method === 'DELETE') return end(204, undefined, '*/*');
    if (table === 'locked') return method === 'GET' ? end(200, [{ id: 1 }]) : end(401, { code: '42501', message: 'new row violates row-level security policy for table "locked"' });
    if (table === 'many') return end(200, Array.from({ length: 1_000 }, (_, id) => ({ id, name: `n${id}` })));
    const id = url.searchParams.get('id')?.replace('eq.', ''), rows = players.filter((one) => id === undefined || String(one.id) === id), names = url.searchParams.get('select')?.split(',') ?? ['*'];
    const shown = rows.map((row) => (names.includes('*') ? row : Object.fromEntries(names.map((name) => [name, row[name]]))));
    if (method === 'GET') return end(200, headers.accept?.includes('pgrst.object') ? shown[0] : shown, `0-${rows.length - 1}/*`);
    if (method === 'DELETE') for (const row of rows) players.splice(players.indexOf(row), 1);
    if (method === 'PATCH') for (const row of rows) Object.assign(row, body);
    return end(204, undefined, method === 'PATCH' && rows.length ? `0-${rows.length - 1}/*` : '*/*');
  };
  return { players, got, answer, breakOnce: () => { broken = 1; } };
}

let browser, library, app, bundled;
before(async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  [browser, library, app, bundled] = await Promise.all([chromium.launch({ channel: 'chrome', headless: true }),
    build({ stdin: { contents: "export * from '@supabase/supabase-js'", resolveDir: root }, bundle: true, format: 'esm', write: false }).then(({ outputFiles }) => outputFiles[0].text),
    transform(SOURCE, { loader: 'ts', sourcemap: 'inline', sourcefile: 'app.ts', minifyWhitespace: true }).then(({ code }) => code),
    // Turbopack serves everything as one script. Only its map tells what is a library.
    build({ stdin: { contents: SHARED, loader: 'tsx', sourcefile: 'src/page.tsx', resolveDir: root }, bundle: true, format: 'esm', write: false, sourcemap: 'inline', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"development"' } }).then(({ outputFiles }) => outputFiles[0].text)]);
});
after(() => browser?.close());

/** A page of an app with Supabase behind the same address, the tool on it, and the collector as the test plays it. */
async function open(t, answers = {}, body = BODY, first = '') {
  const db = database(), page = await startPage(body, { supabase: ({ calls }) => ({ taken: calls.length }), ...answers }, {}, '', first);
  const front = http.createServer((request, response) => {
    const script = { '/node_modules/supabase.js': library, '/src/app.ts': app, '/chunk.js': bundled }[request.url.split('?')[0]];
    if (script) return void response.writeHead(200, { 'content-type': 'text/javascript' }).end(script);
    if (request.url.startsWith('/auth/v1/token')) return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: SESSION, refresh_token: `${SESSION}-2`, expires_in: 3600,
      token_type: 'bearer', user: { id: 'u1', email: 'ada@example.com', user_metadata: { nick: 'Ada L', provider_token: `${SESSION}-3` } } }));
    if (request.url.startsWith('/rest/v1/')) return void db.answer(request, response);
    request.pipe(http.request(page.url + request.url, { method: request.method, headers: request.headers }, (answer) => { response.writeHead(answer.statusCode, answer.headers); answer.pipe(response); }));
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => front.once('listening', resolve));
  const context = await browser.newContext({ locale: 'en-US' }), tab = await context.newPage(), errors = [];
  tab.on('pageerror', (error) => errors.push(error.message));
  t.after(async () => {
    await context.close();
    front.closeAllConnections();
    await Promise.all([new Promise((resolve) => { front.close(resolve); }), page.stop()]);
    assert.deepEqual(errors, []);
  });
  const url = `http://127.0.0.1:${front.address().port}`;
  await tab.goto(url);
  if (body.includes('type="module"')) await tab.waitForFunction(() => window.supabase);
  const calls = () => page.bodies('supabase').flatMap((one) => one.calls);
  /** The calls that came once there are so many. */
  const told = async (count) => {
    await until(() => calls().length >= count, `${count} calls`, allowed(6_000));
    return calls();
  };
  const run = (does, ...args) => tab.evaluate(([name, given]) => window[name](...given), [does, args]);
  return { ...page, url, db, tab, told, run, calls };
}
const placeOf = ({ places: [{ file, line, name } = {}] }, url) => [file?.replace(url, ''), line, name];

test('a read: what was asked, what came, the line in the source, and nothing of the session', async (t) => {
  const { url, tab, told, run, asked, bodies } = await open(t);
  await run('load');
  const [call] = await told(1);
  assert.match(call.id, /^page-[\da-f-]{36}$/);
  assert.deepEqual([call.base, call.schema, call.table, call.rpc, call.method, call.status], [`${url}/rest/v1`, 'public', 'players', false, 'GET', 200]);
  assert.deepEqual(call.query, [['select', 'id,name,coins'], ['order', 'id.asc']]);
  assert.deepEqual([call.json, call.got, call.cut], [[{ id: 1, name: 'Ada', coins: 50 }, { id: 2, name: 'Bora', coins: 40 }, { id: 3, name: 'Can', coins: 30 }], 3, false]);
  assert.deepEqual(placeOf(call, url), ['/src/app.ts', LINE(".from('players').select('id,name,coins')"), 'load']);
  assert.ok(call.at <= call.done && call.done <= Date.now());
  assert.equal(bodies('supabase').at(-1).tab, await tab.evaluate(() => window.__BUT_WHY_PAGE__.tab));
  assert.deepEqual(await tab.evaluate(() => window.__BUT_WHY_PAGE__.requests.slice(1).map(({ id, json }) => [id.slice(0, 5), json.length])), [['page-', 3]], 'the evidence for a value names the same request');
  assert.doesNotMatch(JSON.stringify(asked), new RegExp(`${KEY}|${SESSION}|apikey|authorization`, 'i'));
});

test('a function that reads, waits and writes: one job, and the button that was pressed', async (t) => {
  const { url, tab, told } = await open(t);
  await tab.click('#buy');
  const [first, second] = await told(2);
  assert.deepEqual([first.label, second.label, second.clickId], ['Buy', 'Buy', first.clickId], 'also more than a second after the click');
  assert.ok(first.job && first.job === second.job);
  assert.deepEqual([second.method, second.body, second.sent, second.range], ['PATCH', { coins: 20 }, 1, '0-0/*']);
  assert.deepEqual(placeOf(second, url), ['/src/app.ts', LINE('coins: data!.coins - 30'), 'buy']);
});

test('two functions at the same time are two jobs, and so are two clicks', async (t) => {
  const { tab, told } = await open(t);
  await tab.click('#quick');
  await tab.click('#daily');
  const calls = await told(4), jobOf = (method, amount) => calls.find((call) => call.method === method && (amount === undefined || call.body.coins === amount))?.job;
  const [buy, daily] = [jobOf('PATCH', 20), jobOf('PATCH', 150)];
  assert.ok(buy && daily && buy !== daily);
  assert.deepEqual(new Set(calls.filter(({ method }) => method === 'GET').map(({ job }) => job)), new Set([buy, daily]));
  await tab.click('#daily');
  await tab.click('#daily');
  const presses = (await told(8)).slice(4);
  assert.equal(new Set(presses.map(({ job }) => job)).size, 2);
  for (const job of new Set(presses.map((call) => call.job))) assert.deepEqual(presses.filter((call) => call.job === job).map(({ method }) => method).sort(), ['GET', 'PATCH']);
});

test('one function for two buttons, and a script that holds the libraries too: still two jobs, with their own lines', async (t) => {
  const { tab, told, url } = await open(t, {}, '<div id="root"></div><script type="module" src="/chunk.js"></script>'), lineOf = (text) => SHARED.split('\n').findIndex((line) => line.includes(text)) + 1;
  const first = await told(2);
  assert.equal(new Set(first.map(({ job }) => job)).size, 2, 'React has called both, and that does not make them one');
  await tab.click('#buy');
  await tab.waitForTimeout(100);
  await tab.click('#daily');
  const calls = (await told(8)).slice(2), jobs = Object.groupBy(calls, ({ job }) => job), kinds = Object.values(jobs).map((all) => all.sort((a, b) => a.at - b.at).map(({ method, body, query }) => body?.coins ?? `${method} ${query[0][1]}`));
  assert.deepEqual(kinds.sort((a, b) => a[1] - b[1]), [['GET coins', 20, 'GET id,coins'], ['GET coins', 150, 'GET id,coins']]);
  for (const call of calls) assert.ok(call.places.every(({ file }) => !file.includes('node_modules')), JSON.stringify(call.places));
  assert.deepEqual(new Set(calls.filter(({ body }) => body).map((call) => placeOf(call, url)[1])), new Set([lineOf('// WRITE')]));
  assert.deepEqual(new Set(calls.filter(({ query }) => query[0][1] === 'coins').map((call) => placeOf(call, url)[1])), new Set([lineOf('// READ')]));
});

test('a helper that reads for others belongs to whoever called it', async (t) => {
  const { told, run, url } = await open(t);
  await Promise.all([run('gift'), run('coinsOf', 3)]);
  const calls = await told(3), write = calls.find(({ method }) => method === 'PATCH'), of = (id) => calls.find(({ query }) => query.some(([name, value]) => name === 'id' && value === `eq.${id}`));
  assert.equal(of(2).job, write.job);
  assert.notEqual(of(3).job, write.job);
  assert.deepEqual(of(2).places.slice(0, 2).map(({ file, line }) => [file.replace(url, ''), line]), [['/src/app.ts', LINE('const coinsOf')], ['/src/app.ts', LINE('await coinsOf(2)')]]);
});

test('a query that was made before it is sent, and one that supabase-js sends again', async (t) => {
  const { url, told, run, db } = await open(t);
  await run('readLater');
  assert.deepEqual(placeOf((await told(1))[0], url).slice(0, 2), ['/src/app.ts', LINE('const later')]);
  db.breakOnce();
  await run('load');
  const calls = (await told(3)).slice(1);
  assert.deepEqual(calls.map(({ status }) => status), [503, 200]);
  for (const call of calls) assert.equal(placeOf(call, url)[1], LINE(".from('players').select('id,name,coins')"));
});

test('a browser that tells no more than the text of the stack', async (t) => {
  const { url, tab, told } = await open(t, {}, `<script>Object.defineProperty(Error, 'prepareStackTrace', { value: undefined })</script>${BODY}`);
  await tab.click('#buy');
  const [first, second] = await told(2);
  assert.deepEqual(placeOf(second, url), ['/src/app.ts', LINE('coins: data!.coins - 30'), 'buy']);
  assert.equal(first.job, second.job);
});

test('after a DELETE the page looks whether the row is still there, and the app hears nothing of it', async (t) => {
  const { told, tab, db } = await open(t);
  const remove = (table, column, value) => tab.evaluate(([name, by, what]) => window.supabase.from(name).delete().eq(by, what).then(({ error }) => error), [table, column, value]);
  assert.equal(await remove('players', 'id', 3), null);
  assert.equal(await remove('locked', 'id', 1), null);
  assert.equal(await remove('players', 'name', 'nobody'), null);
  assert.deepEqual((await told(3)).map(({ left }) => left), [0, 1, null]);
  const looks = db.got.filter(({ method }) => method === 'GET');
  assert.deepEqual(looks.map(({ query, headers }) => [new URLSearchParams(query).get('id'), new URLSearchParams(query).get('limit'), headers.apikey, headers.authorization]),
    [['eq.3', '1', KEY, `Bearer ${SESSION}`], ['eq.1', '1', KEY, `Bearer ${SESSION}`]]);
  assert.deepEqual(await tab.evaluate(() => window.__BUT_WHY_PAGE__.requests.slice(1).map(({ method }) => method)), ['DELETE', 'DELETE', 'DELETE']);
});

test('an error is told, and of a long list only the first rows', async (t) => {
  const { told, tab } = await open(t);
  await tab.evaluate(() => window.supabase.from('locked').insert({ total: 5 }));
  await tab.evaluate(() => window.supabase.from('many').select('*'));
  const [refused, many] = await told(2);
  assert.deepEqual([refused.status, refused.json.code, refused.body], [401, '42501', { total: 5 }]);
  assert.deepEqual([many.json.length, many.got], [201, 1_000]);
});

test('an address of the app that only looks like it is an ordinary request', async (t) => {
  const { tab, bodies } = await open(t);
  await tab.evaluate(() => fetch('/rest/v1/players').then((answer) => answer.json()));
  await tab.waitForTimeout(100);
  assert.deepEqual(bodies('supabase'), []);
  assert.deepEqual(await tab.evaluate(() => window.__BUT_WHY_PAGE__.requests.slice(1).map(({ id, json }) => [id, json])), [[null, [{ id: 1, coins: 7 }]]]);
});

test('without the key no row leaves the page: not to a developer whose app a stranger has opened', async (t) => {
  let isOpen = false;
  const { run, tab, bodies, calls, told } = await open(t, { supabase: ({ calls }) => (isOpen ? { taken: calls.length } : { error: 'No key', why: 'key', port: 9 }), page: () => null, last: () => null });
  await run('load');
  await until(() => bodies('supabase').length > 0);
  await tab.waitForTimeout(100);
  await run('load');
  await tab.waitForTimeout(100);
  assert.deepEqual([calls(), bodies('supabase').length], [[], 1], 'it does not knock again and again');
  isOpen = true;                                             // the person has said that it is their computer
  await tab.keyboard.down('Alt');
  assert.equal((await told(2)).length, 2, 'what waited is told with the next question');
});

test('the value now: the page looks with the session it has, and only where it has been', async (t) => {
  let look, asks = [];
  const question = (body) => {
    asks.push(body);
    return { ...card(body, { kind: 'strong', read: read('players', '1', 'coins', 50, ['a', 'src/app.ts', 10, 1]), confirmed: true }, { now: body.now ?? null }), ...(body.now === undefined && look && { look }) };
  };
  const { url, run, tab, db, asked } = await open(t, { xray: ({ items }) => items.map(() => ({ kind: 'strong', stale: false })), card: question });
  await run('load');
  const cell = { base: `${url}/rest/v1`, schema: 'shop', table: 'players', column: 'coins', key: { id: '1' } }, click = async () => {
    asks = [];
    db.got.length = 0;
    await tab.keyboard.press('Escape');
    await tab.locator('#value').click({ modifiers: ['Alt'] });
    await until(() => asks.length === (look ? 2 : 1));
    return [asks.at(-1).now, db.got.map(({ query, headers }) => [query, headers.apikey, headers.authorization, headers['accept-profile']])];
  };
  look = cell;
  assert.deepEqual(await click(), [{ stored: 50 }, [['?select=id%2Ccoins&id=eq.1&limit=1', KEY, `Bearer ${SESSION}`, 'shop']]]);
  look = { ...cell, key: { id: '99' } };
  assert.deepEqual((await click())[0], { gone: true });
  look = { ...cell, base: 'http://127.0.0.1:9/rest/v1' };
  const [now, sent] = await click();
  assert.ok('error' in now);
  assert.deepEqual(sent, [], 'an address the page has not used gets no session');
  assert.doesNotMatch(JSON.stringify(asked), new RegExp(`${KEY}|${SESSION}`));
});

test('a login: nothing of the session leaves the page, also not next to a value that is asked about', async (t) => {
  const { tab, asked, bodies } = await open(t, { xray: ({ items }) => items.map(() => ({ kind: 'missing', stale: false })), card: (body) => card(body, { kind: 'missing', reason: 'no-match' }) });
  await tab.evaluate(async () => {
    const { data } = await window.supabase.auth.signInWithPassword({ email: 'ada@example.com', password: 'pass-word-4711' });
    document.querySelector('p').innerHTML = `<b>${data.user.email}</b> <i>${data.user.user_metadata.nick}</i>`;
  });
  for (const element of ['b', 'i']) {
    const before = bodies('card').length;
    await tab.locator(`p ${element}`).click({ modifiers: ['Alt'] });
    await until(() => bodies('card').length > before);
    await tab.keyboard.press('Escape');
  }
  await tab.evaluate(() => window.supabase.from('players').select('name', { head: false }).then(() => {}));
  await until(() => bodies('supabase').length > 1);
  await tab.evaluate((key) => fetch(`/rest/v1/players?select=coins&apikey=${key}`, { headers: { apikey: key } }).then((answer) => answer.json()), KEY);
  await until(() => bodies('supabase').length > 2);
  assert.deepEqual(bodies('supabase').at(-1).calls[0].query, [['select', 'coins']]);
  assert.match(JSON.stringify(asked), /ada@example\.com/);
  assert.doesNotMatch(JSON.stringify(asked), new RegExp(`${KEY}|${SESSION}|pass-word`));
});

test('headers and bodies that the tool cannot read are left as they are, and it stays in the page', async (t) => {
  const { tab, db, told, run, calls } = await open(t);
  const results = await tab.evaluate(async (key) => {
    const address = `${location.origin}/rest/v1/players?id=eq.2`, status = (asked) => asked.then((answer) => answer.status, (error) => error.name);
    return [await status(fetch(address, { headers: { 'not a name': 'x' } })), await status(fetch(address, { headers: new Map([['apikey', key], ['x-once', 'yes']]).entries() })),
      await status(fetch(new Request(address, { method: 'PATCH', headers: { apikey: key, 'content-type': 'application/json' }, body: '{"coins":41}' })))];
  }, KEY);
  assert.deepEqual(results, ['TypeError', 200, 204]);
  assert.equal(db.got[0].headers['x-once'], 'yes', 'a list that can be read only once belongs to the app');
  assert.equal(db.players[1].coins, 41);
  await run('load');
  await told(1);
  assert.deepEqual(calls().map(({ method, query }) => [method, query.length]), [['GET', 2]], 'a write without its values is not told as one that has none');
});

test('an app that saves and leaves the page at once: the write is known', async (t) => {
  const { tab, told, run } = await open(t);
  await run('load');
  await told(1);                                             // the tool has answered this page: before that it is told nothing
  await tab.route('**/src/app.ts*', (route) => new Promise((resolve) => { setTimeout(() => resolve(route.continue().catch(() => {})), 1_500); }));
  await tab.evaluate(() => { window.supabase.from('players').update({ coins: 1 }).eq('id', 1).then(() => { location.href = '/other'; }); });
  await tab.waitForURL('**/other');
  const [, write] = await told(2);
  assert.deepEqual([write.method, write.body, write.range, write.places], ['PATCH', { coins: 1 }, '0-0/*', []], 'without its line: nobody could look it up any more');
});

test('a page that does not let anybody change URL or Error', async (t) => {
  const lock = "<script>Object.defineProperty(window, 'URL', { value: URL, writable: false, configurable: false })</script>";
  const { tab, run, told } = await open(t, {}, BODY, lock);
  await run('load');
  const [call] = await told(1);
  assert.deepEqual([call.table, call.got, call.places], ['players', 3, []]);
  assert.ok(await tab.evaluate(() => window.__BUT_WHY_PAGE__.requests.length > 1));
});

test('URL stays what it was for the app', async (t) => {
  const { tab } = await open(t);
  assert.deepEqual(await tab.evaluate(() => {
    class Own extends URL { get twice() { return this.pathname + this.pathname; } }
    const url = new URL('/rest/v1/x', 'http://a');
    let stack = '';
    try { new URL('no address'); } catch (error) { stack = `${error.name} ${error.stack}`; }
    return [url instanceof URL, url.constructor === URL, new Own('http://a/b').twice, new Own('http://a/b') instanceof Own, URL.canParse('http://a'), typeof URL.createObjectURL(new Blob([])), URL.name, URL.length,
      Object.prototype.toString.call(url), stack.startsWith('TypeError'), stack.includes('__but-why'), Error.stackTraceLimit, 'prepareStackTrace' in Error];
  }), [true, true, '/b/b', true, true, 'string', 'URL', 1, '[object URL]', true, false, 10, false]);
});
