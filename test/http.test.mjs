import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { MARK } from '../dist/shared/page.js';
import { tokenOf } from '../dist/shared/proof.js';
import { startApp, until } from './support/app.mjs';
import { startStranger } from './support/collector.mjs';
import { freePort } from './support/postgres.mjs';
import { startRecorder } from './support/recorder.mjs';

const command = [process.execPath, 'test/fixtures/http-app.mjs'];
const KEY = 'nobody has it', TOKEN = tokenOf(KEY);
const PAGE = { 'sec-fetch-dest': 'document' };
// What a browser sends for a page at a name that it does not trust: it leaves out `Sec-Fetch-Dest`.
const OPENED = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };
const TAG = /<script src="\/__but-why\/overlay\.js" data-request="([0-9a-f-]{36})" data-host="([^"]*)"(?: data-door="\d+")?( nonce="[^"]*")?><\/script>/g;
const range = (count) => Array.from({ length: count }, (_, i) => i);
const body = `<title>Shop</title></head><body>${'Coins 20 '.repeat(200)}<p>END</p></body></html>`;

let app;                                                     // under the tool
let back;                                                    // a second server under the tool, with a collector of its own
let plain;                                                   // the same app without the tool
let recorder;
let phonePort;                                                // where everybody seems to be a phone

before(async () => {
  recorder = await startRecorder();
  phonePort = await freePort();
  [app, back, plain] = await Promise.all([startApp(command, { env: { ...recorder.env, PHONE_PORT: String(phonePort) } }), startApp(command), startApp(command, { env: { NODE_OPTIONS: '' } })]);
});
after(() => Promise.all([app?.stop(), back?.stop(), plain?.stop(), recorder?.stop()]));

/** One request with exactly these headers. */
function send(address, { method = 'GET', headers = {}, content } = {}) {
  return new Promise((resolve, reject) => {
    http.request(address, { method, headers, agent: false, signal: AbortSignal.timeout(15_000) }, (answer) => {
      const parts = [];
      answer.on('data', (part) => parts.push(part)).on('error', reject)
        .on('end', () => resolve({ status: answer.statusCode, message: answer.statusMessage, headers: answer.headers, body: Buffer.concat(parts) }));
    }).on('error', reject).end(content);
  });
}

/** Without an id the tool has switched itself off. It says why, and nobody waits for events that never come. */
const id = ({ headers }) => headers['x-but-why-request'] ?? assert.fail(`no id: ${app.output.join('')}`);
const html = (answer) => answer.body.toString().replace(TAG, '[script]');
const events = (t) => recorder.events.filter((event) => event.t === t);
/** Every event of the requests before this one has arrived: a process sends them in order. */
async function allEvents() {
  const marker = id(await send(`${app.url}/json`));
  await until(() => events('response').some((event) => event.id === marker), 'the last event');
}

test('the script stands right behind <head>, or before the first tag of a page without one, once', async () => {
  const cases = [
    [['<!doctype html><html><head><title>x</title></head></html>'], '<!doctype html><html><head>[script]<title>x</title></head></html>'],
    [['<!doctype html><html><he', 'ad><title>x</title></head></html>'], '<!doctype html><html><head>[script]<title>x</title></head></html>'],
    [[...'\n<!DOCTYPE html>\n<html lang="tr"><HEAD data-a="x>y"><title>ş</title>'], '\n<!DOCTYPE html>\n<html lang="tr"><HEAD data-a="x>y">[script]<title>ş</title>'],
    [['<!-- <head> --><!doctype html><html>', '<!-- a --', '> <head><title>x</title>'], '<!-- <head> --><!doctype html><html><!-- a --> <head>[script]<title>x</title>'],
    [['\ufeff<!doctype html><head><title>x</title>'], '\ufeff<!doctype html><head>[script]<title>x</title>'],
    [['<!doctype html>\n<h1>Coins 20</h1>', '<head>'], '<!doctype html>\n[script]<h1>Coins 20</h1><head>'],
    [['<!doctype html><html lang="en">', '<body>20</body></html>'], '<!doctype html>[script]<html lang="en"><body>20</body></html>'],
    [['<!doctype html><html><header>20</header></html>'], '<!doctype html>[script]<html><header>20</header></html>'],
    [['Coins 20'], '[script]Coins 20'],
    [['<!doctype html><!-- never closed <head>'], '<!doctype html>[script]<!-- never closed <head>'],
    [[''], ''],
  ];
  for (const [parts, expected] of cases) {
    const answer = await send(`${app.url}/parts?${new URLSearchParams(parts.map((part) => ['part', part]))}`, { headers: PAGE });
    assert.equal(html(answer), expected, JSON.stringify(parts));
  }
});

test('the script carries the id of the request that brought the page, and the name that the request called the server by', async () => {
  const answer = await send(`${app.url}/one-end`, { headers: { ...PAGE, Host: 'Shop.localhost:3000' } });
  assert.deepEqual([...answer.body.toString().matchAll(TAG)][0].slice(1, 3), [id(answer), 'shop.localhost:3000']);
  await until(() => events('request').some((event) => event.id === id(answer) && event.path === '/one-end'), 'the request');
});

test('the id of a request begins like the id of its command', async () => {
  const ids = [id(await send(`${app.url}/json`)), id(await send(`${app.url}/json`))];
  for (const one of ids) assert.match(one, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  assert.deepEqual([ids[0].slice(0, 8) === ids[1].slice(0, 8), ids[0] === ids[1]], [true, false]);
});

test('only a page that the browser opens gets the script', async () => {
  const navigates = { 'sec-fetch-mode': 'navigate' }, empty = { 'sec-fetch-dest': 'empty' };
  for (const headers of [{}, empty, { ...empty, 'sec-fetch-mode': 'cors', ...OPENED }, { 'sec-fetch-dest': 'iframe' },
    { ...empty, ...navigates },                              // a link with `download`: it would be in the file
    // A frame can be sandboxed: there it would write an error into the app's console.
    ...['iframe', 'object'].map((target) => ({ 'sec-fetch-dest': target, ...navigates, ...OPENED }))]) {
    const answer = await send(`${app.url}/set-length`, { headers });
    assert.equal(html(answer), `<!doctype html><html lang="en"><head>${body}`, JSON.stringify(headers));
    assert.equal(Number(answer.headers['content-length']), answer.body.length);
  }
  // The app's service worker has handed it on.
  assert.equal(html(await send(`${app.url}/set-length`, { headers: { ...empty, ...navigates, ...OPENED } })), `<!doctype html><html lang="en"><head>[script]${body}`);
});

test('a length and two cookies given to writeHead in every form: the last byte arrives, both cookies stay', async () => {
  for (const path of ['/set-length', '/head-object', '/head-message', '/head-flat', '/head-pairs']) {
    const answer = await send(app.url + path, { headers: PAGE });
    assert.equal(html(answer), `<!doctype html><html lang="en"><head>[script]${body}`, path);
    if (path !== '/set-length') assert.deepEqual(answer.headers['set-cookie'], ['a=1', 'b=2'], path);
    assert.equal(answer.message, path === '/head-message' ? 'Fine' : 'OK');
  }
});

test('a page that the browser has kept comes again, with the script and without its ETag', async () => {
  const headers = { ...PAGE, 'If-None-Match': '"v1"', 'If-Modified-Since': 'Sun, 27 Dec 2026 10:00:00 GMT' };
  assert.equal((await send(`${plain.url}/etag`, { headers })).status, 304);
  const answer = await send(`${app.url}/etag`, { headers });
  assert.equal(answer.status, 200);
  assert.equal(html(answer), `<!doctype html><html lang="en"><head>[script]${body}`);
  assert.deepEqual([answer.headers.etag, answer.headers['last-modified'], answer.headers['cache-control']], [undefined, undefined, 'no-store']);
});

test('the app finds the removed headers nowhere, and the others everywhere', async () => {
  const headers = { ...PAGE, 'Accept-Encoding': 'gzip', 'If-None-Match': '"v1"', 'If-Modified-Since': 'x', 'X-Last': 'here' };
  const seen = async (headers) => JSON.parse((await send(`${app.url}/headers`, { headers })).body);
  assert.deepEqual(await seen(headers), [[false, false, false], [false, false, false], ['here']]);
  assert.deepEqual(await seen({ ...headers, 'sec-fetch-dest': 'empty' }), [[true, true, true], [true, true, true], ['here']]);
});

test('a browser that accepts gzip can read the page, and it has the script', async () => {
  const headers = { ...PAGE, 'Accept-Encoding': 'gzip, br' };
  assert.equal(html(await send(`${app.url}/gzip`, { headers })), `<!doctype html><html lang="en"><head>[script]${body}`);
  // An app that compresses without being asked is left alone.
  assert.equal(gunzipSync((await send(`${app.url}/always-gzip`, { headers })).body).toString(), `<!doctype html><html lang="en"><head>${body}`);
});

/** A page that the app sends with these policies. */
const under = (policies, { status = 200, ...headers } = {}) => send(`${app.url}/policy?${new URLSearchParams([['status', status], ...policies.map((is) => ['is', is])])}`, { headers: { ...PAGE, ...headers } });

test('the script carries the nonce of the page', async () => {
  assert.match((await send(`${app.url}/csp`, { headers: PAGE })).body.toString(), /<head><script src="\/__but-why\/overlay\.js" data-request="[^"]+" data-host="[^"]+" nonce="abc"><\/script>/);
});

test('of several nonces the script carries the one that lets it run', async () => {
  const nonce = async (...policies) => [...(await under(policies)).body.toString().matchAll(TAG)].map(([, , , nonce]) => nonce);
  for (const [expected, ...policies] of [
    ['b', "script-src 'nonce-a'; script-src-elem 'nonce-b'"],
    ['b', "script-src-elem 'nonce-b'; script-src 'nonce-a'"],
    ['a', "style-src 'nonce-other'; default-src 'nonce-a'; connect-src 'self'"],
    ['Ab+/_-9==', "SCRIPT-SRC 'NONCE-Ab+/_-9=='"],
    ['b', "script-src 'nonce-a' 'nonce-b'", "script-src 'nonce-b' 'nonce-c'"],
    ['b', "script-src 'self' 'nonce-a'", "script-src 'nonce-b' 'strict-dynamic'"],
  ]) assert.deepEqual(await nonce(...policies), [` nonce="${expected}"`], policies.join());
});

test('a page whose policy stops the script stays as it is, and the terminal says so once', async () => {
  const { host, port } = new URL(app.url);
  const seen = async (...args) => html(await under(...args));
  const said = () => app.output.join('').split('\n').filter((line) => line.includes('Content-Security-Policy'));
  const lets = ["script-src 'self'", "SCRIPT-SRC 'Self'", "default-src 'none'; script-src 'nonce-abc' 'strict-dynamic'; connect-src 'self'", `script-src ${host}; connect-src http://localhost:*`,
    'default-src *', 'default-src http:', `script-src https://cdn.example.com http://*:${port}`, "img-src 'none'", "script-src-elem 'self'; script-src 'none'",
    "script-src 'self'; script-src 'none'", 'sandbox allow-forms allow-scripts allow-same-origin'];
  const stops = ["default-src 'none'", "script-src 'sha256-abc='", "script-src 'self' 'strict-dynamic'", "script-src 'unsafe-inline' https://cdn.example.com", "script-src-elem 'none'; script-src 'self'",
    "default-src 'self'; connect-src https://api.example.com", `connect-src http://localhost:${Number(port) + 1}`, 'default-src https:', 'script-src localhost',
    // Such a page has an origin of its own, and with it no server that it may ask.
    'sandbox allow-scripts', 'sandbox'];
  const together = [["script-src 'self'", "default-src 'none'"], ["script-src 'nonce-a'", "script-src 'nonce-A'"]];
  assert.equal(await seen(["default-src 'none'"], { status: 404 }), `<!doctype html><html lang="en"><head>${body}`);
  assert.deepEqual(said(), [], 'nobody looks for the tool on an error page, as Express sends it');
  for (const policy of lets) assert.equal(await seen([policy]), `<!doctype html><html lang="en"><head>[script]${body}`, policy);
  for (const policies of [...stops.map((policy) => [policy]), ...together]) assert.equal(await seen(policies), `<!doctype html><html lang="en"><head>${body}`, policies.join());
  // A server in front may speak HTTPS with the browser, and may add the port to the name that a browser leaves out.
  for (const [runs, policy, headers] of [
    ...['https', 'HTTPS', 'https, http'].map((scheme) => [true, 'default-src https:', { 'X-Forwarded-Proto': scheme }]),
    ...['http', 'http, https', 'httpsx', ''].map((scheme) => [false, 'default-src https:', { 'X-Forwarded-Proto': scheme }]),
    ...['localhost', 'localhost:80'].flatMap((Host) => ['localhost', 'localhost:80'].map((source) => [true, `default-src ${source}`, { Host }])),
    [false, 'default-src localhost:443', { Host: 'localhost:80' }],
    [true, 'default-src https://localhost', { Host: 'localhost:443', 'X-Forwarded-Proto': 'https' }],
  ]) assert.equal(await seen([policy], headers), `<!doctype html><html lang="en"><head>${runs ? '[script]' : ''}${body}`, `${policy} ${JSON.stringify(headers)}`);
  await until(() => said().length > 0, 'the line in the terminal');
  assert.equal(said().length, 1);
  assert.match(said()[0], /^but-why: .*\/policy/);
});

test('an answer that is no page is the same with and without the tool', async () => {
  const seen = async (url, options) => {
    const { status, message, headers, body } = await send(url, options);
    const { date, 'x-but-why-request': own, ...rest } = headers;
    return { status, message, headers: rest, body: body.toString('latin1') };
  };
  for (const path of ['/attachment', '/json', '/json-head', '/json-parts', '/late-type', '/bad-header', '/bad-status', '/own-context']) {
    for (const options of [{ headers: PAGE }, {}, { method: 'HEAD', headers: PAGE }]) {
      assert.deepEqual(await seen(app.url + path, options), await seen(plain.url + path, options), `${options.method ?? 'GET'} ${path}`);
    }
  }
  assert.deepEqual(await seen(`${app.url}/one-end`, { method: 'HEAD', headers: PAGE }), await seen(`${plain.url}/one-end`, { method: 'HEAD', headers: PAGE }));
});

test('a phone in the same network gets the page as it is, and nothing of the tool', async () => {
  const url = `http://127.0.0.1:${phonePort}`;
  // The second one lies about the address it wants to reach.
  for (const headers of [{ ...PAGE, Host: `192.168.1.10:${phonePort}` }, { ...PAGE, Host: `localhost:${phonePort}` }]) {
    const answer = await send(`${url}/etag`, { headers });
    assert.equal(html(answer), `<!doctype html><html lang="en"><head>${body}`);
    assert.equal(answer.headers.etag, '"v1"');
    assert.equal((await send(`${url}/etag`, { headers: { ...headers, 'If-None-Match': '"v1"' } })).status, 304);
    assert.equal((await send(`${url}/__but-why/overlay.js`, { headers })).status, 403);
  }
});

/** An app with a terminal of its own. `visit` opens a page there, `lines` waits for so many lines and returns all. */
async function startShop(t, language = 'en_US.UTF-8') {
  const phones = await freePort(), shop = await startApp(command, { env: { ...recorder.env, PHONE_PORT: String(phones), LC_ALL: language } });
  t.after(() => shop.stop());
  const { port } = new URL(shop.url), all = () => shop.output.join('').split('\n').filter(Boolean);
  return { port, phones, visit: (path, headers, options) => send(`http://127.0.0.1:${options?.to ?? port}${path}`, { headers: { ...OPENED, ...headers }, ...options }),
    lines: async (count) => { await until(() => all().length >= count, `${count} lines`); return all(); } };
}

test('a page that is not opened at localhost: the terminal says once for each name what to do, and nothing about other requests', async (t) => {
  const { port, phones, visit, lines } = await startShop(t);
  const name = { Host: 'myshop.test:3000' };
  // Not a page that somebody has opened, or one that the tool would not enter at localhost either.
  for (const headers of [{ accept: '*/*' }, { 'sec-fetch-dest': 'iframe' }]) await visit('/one-end', { ...name, ...headers });
  for (const path of ['/json', '/attachment', '/policy?is=img-src&status=404', '/policy?is=img-src&status=302']) await visit(path, name);
  await visit('/one-end', name, { method: 'HEAD' });
  await visit('/one-end', { ...name, Origin: 'https://evil.example' }, { method: 'POST', content: 'a=1' });
  await visit('/one-end', { Host: `localhost:${port}` });     // an old browser, at the right place

  const compressed = await visit('/gzip', { ...name, 'accept-encoding': 'gzip' });
  assert.equal(gunzipSync(compressed.body).toString(), `<!doctype html><html lang="en"><head>${body}`);
  await visit('/one-end', name);
  assert.equal((await visit('/etag', { Host: 'kept.test', 'if-none-match': '"v1"' })).status, 304);
  await visit('/one-end', { ...PAGE, Host: `localhost:${port}`, 'X-Forwarded-Host': 'shop.ngrok-free.app', 'X-Forwarded-For': '203.0.113.7' });
  // From another address: a phone, and an app in a container, whose port has another number outside.
  await visit('/one-end', { Host: '192.168.1.10:8080' }, { to: phones });
  for (const _ of range(2)) await visit('/one-end', { ...PAGE, Host: 'localhost:8080' }, { to: phones });
  assert.deepEqual(await lines(5), [
    `but-why: cannot work on myshop.test:3000, open the page at localhost:${port}`,
    `but-why: cannot work on kept.test, open the page at localhost:${port}`,
    `but-why: cannot work on shop.ngrok-free.app, open the page at localhost:${port}`,
    'but-why: cannot work on 192.168.1.10:8080, open the page at localhost:8080',
    'but-why: cannot work on localhost:8080, the requests reach your app from another address. If it runs in a container, start it outside of one',
  ]);
});

test('the same in Turkish', async (t) => {
  const { port, phones, visit, lines } = await startShop(t, 'tr_TR.UTF-8');
  await visit('/one-end', { Host: 'myshop.test:3000' });
  await visit('/one-end', { ...PAGE, Host: 'localhost:3000' }, { to: phones });
  assert.deepEqual(await lines(2), [
    `but-why: myshop.test:3000 adresinde çalışamaz, sayfayı localhost:${port} adresinde aç`,
    'but-why: localhost:3000 adresinde çalışamaz, istekler uygulamana başka bir adresten geliyor. Uygulama bir container içindeyse onu dışarıda başlat',
  ]);
});

test('a name that a visitor sends gets into the terminal only if it is one, not in full length, and not without end', async (t) => {
  const { port, visit, lines } = await startShop(t);
  for (const Host of ['shop\x9b31m.test', 'shop test', '<b>shop</b>', 'şop.test', `${'a'.repeat(5_000)}.myshop.test:3000`, ...range(20).map((n) => `shop-${n}.test`)]) {
    await visit('/one-end', { Host: Buffer.from(Host).toString('latin1') });
  }
  await visit('/one-end', { ...PAGE, Host: `localhost:${port}`, 'X-Forwarded-Host': 'shop\x9b31m.test' });
  const at = `open the page at localhost:${port}`;
  assert.deepEqual(await lines(5), [`but-why: cannot work on …${'a'.repeat(43)}.myshop.test:3000, ${at}`, ...range(4).map((n) => `but-why: cannot work on shop-${n}.test, ${at}`)]);
});

test('another website reaches neither the script in the page nor the tool', async () => {
  const { port, host } = new URL(app.url);
  const calls = recorder.calls.length;
  const foreign = [{ Host: 'evil.example' }, { Host: `evil.example:${port}` }, { Host: 'localhost.evil.example' }, { Origin: 'https://evil.example' }, { Origin: 'null' },
    { Origin: `http://127.0.0.1:${Number(port) + 1}` }, { Host: 'localhost:443', Origin: 'http://localhost' }, { Host: 'localhost:8080', Origin: 'http://localhost' },
    { Host: 'localhost:80', Origin: 'https://localhost', 'X-Forwarded-Proto': 'https' },
    // A tunnel may write this server's own name into `Host` and `Origin`. What it says about the visitor stays.
    ...['X-Forwarded-For: 203.0.113.7', 'X-Forwarded-For: 127.0.0.1, 203.0.113.7', 'X-Forwarded-For: 192.168.1.20', 'X-Forwarded-For: 2001:db8::1', 'X-Forwarded-For: unknown',
      'X-Forwarded-For: 127.0.0.1.evil.example', 'X-Forwarded-Host: shop.ngrok-free.app', 'X-Forwarded-Host: shop-3000.app.github.dev:443', 'Forwarded: for=203.0.113.7;proto=https',
      'Forwarded: for=127.0.0.1, for="[2001:db8::17]:4711"', 'Forwarded: proto=https; Host="shop.example"', 'Forwarded: for=_hidden', 'X-Real-IP: 203.0.113.7', 'CF-Connecting-IP: 203.0.113.7', 'True-Client-IP: 203.0.113.7'].map((line) => {
      const [name, value] = line.split(/: (.*)/);
      return { Host: host, Origin: `http://${host}`, [name]: value };
    })];
  for (const headers of foreign) {
    assert.equal((await send(`${app.url}/__but-why/overlay.js`, { headers })).status, 403, JSON.stringify(headers));
    assert.equal((await send(`${app.url}/__but-why/api/page`, { method: 'POST', headers, content: '[]' })).status, 403, JSON.stringify(headers));
    assert.equal(html(await send(`${app.url}/one-end`, { headers: { ...PAGE, ...headers } })), `<!doctype html><html lang="en"><head>${body}`);
  }
  for (const site of ['cross-site', 'same-site', 'none']) {        // a server in front of the app may write its own name into `Origin`
    const headers = { ...recorder.key, Host: host, Origin: `http://${host}`, 'Sec-Fetch-Site': site };
    assert.equal((await send(`${app.url}/__but-why/api/page`, { method: 'POST', headers, content: '[]' })).status, 403, site);
  }
  assert.equal(recorder.calls.length, calls);
  // What a proxy on this machine adds, for example Vite's with `xfwd`.
  const proxied = { 'X-Forwarded-For': '::ffff:127.0.0.1, ::1', 'X-Forwarded-Host': 'localhost:5173', 'X-Forwarded-Port': '5173', 'X-Forwarded-Proto': 'http', Forwarded: 'for="[::1]:4711";host="shop.localhost:5173";proto=http, for=127.0.0.1' };
  for (const headers of [{ Host: host, Origin: `http://${host}` }, { Host: host, Origin: `http://${host}`, ...proxied }, { Host: `localhost:${port}` }, { Host: `shop.localhost:${port}`, Origin: `http://shop.localhost:${port}` }, { Host: `[::1]:${port}` },
    // The port that a browser leaves out.
    { Host: 'localhost:80', Origin: 'http://localhost' }, { Host: 'localhost:443', Origin: 'https://localhost' }]) {
    const answer = await send(`${app.url}/__but-why/overlay.js`, { headers });
    assert.equal(answer.status, 200, JSON.stringify(headers));
    assert.match(answer.headers['content-type'], /^text\/javascript/);
  }
});

test('a page that a form brought under `Referrer-Policy: no-referrer` has the script, one that another website sent has not', async () => {
  const sent = async (from, target = 'document') => {
    const headers = { 'sec-fetch-dest': target, 'sec-fetch-site': from, Origin: 'null' };
    return html(await send(`${app.url}/one-end`, { method: 'POST', headers, content: 'a=1' })).includes('[script]');
  };
  assert.deepEqual([await sent('same-origin'), await sent('same-site'), await sent('cross-site'), await sent('same-origin', 'empty')], [true, false, false, false]);
  // The tool itself takes no such request: the script of a page names its origin.
  for (const target of ['document', 'empty']) {
    const headers = { 'sec-fetch-dest': target, 'sec-fetch-site': 'same-origin', Origin: 'null' };
    assert.equal((await send(`${app.url}/__but-why/api/page`, { method: 'POST', headers, content: '[]' })).status, 403);
  }
});

test('the collector learns the path of a request, never its query', async () => {
  const answer = await send(`${app.url}/api/me?id=u1`);
  const { method, path } = await until(() => events('request').find((event) => event.id === id(answer)), 'the request');
  assert.deepEqual({ method, path }, { method: 'GET', path: '/api/me' });
  const response = await until(() => events('response').find((event) => event.id === id(answer)), 'the response');
  assert.equal(response.status, 200);
});

test('a page of another origin may read the id of the request', async () => {
  assert.equal((await send(`${app.url}/api/me`)).headers['access-control-expose-headers'], undefined);
  const headers = { Origin: 'http://localhost:5173' };
  assert.equal((await send(`${app.url}/api/me`, { headers })).headers['access-control-expose-headers'], 'x-but-why-request');
  assert.equal((await send(`${app.url}/api/exposing`, { headers })).headers['access-control-expose-headers'], 'X-Total, x-but-why-request');
});

test('a process says what the terminal needs to know: a page with the script, one without it, and that the page of another server asks for data', async (t) => {
  const own = await startApp(command);
  t.after(own.stop);
  const said = async (address, headers, method) => {
    const before = own.events.length, sent = await send(own.url + address, { headers, method });
    await until(() => own.events.some((event) => event.t === 'response' && event.id === sent.headers['x-but-why-request']), 'the last event');
    return own.events.slice(before).filter((event) => event.t === 'watching').map(({ name, known }) => [name, known]);
  };
  const fetched = { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }, vite = { ...fetched, Referer: 'http://localhost:5173/shop?id=1' };
  await until(() => own.events.length, 'the server');
  // A health check, an address opened in the browser, an answer to a click that leads on, what the page is made of, a frame.
  for (const [address, headers, method] of [['/json'], ['/json', { ...PAGE, 'sec-fetch-mode': 'navigate' }], ['/policy?status=302', PAGE], ['/json', { ...fetched, 'sec-fetch-dest': 'script' }],
    ['/json', { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'no-cors' }], ['/one-end', { 'sec-fetch-dest': 'iframe' }], ['/one-end', PAGE, 'HEAD'], ['/one-end', { accept: '*/*' }]]) {
    assert.deepEqual(await said(address, headers, method), [], JSON.stringify([address, headers]));
  }
  assert.deepEqual(await said('/json', { 'sec-fetch-mode': 'cors' }), [], '`fetch` in a script or a test');
  assert.deepEqual(await said('/json', fetched), [], 'nobody knows which page');
  assert.deepEqual(await said('/json', { ...fetched, Referer: `${own.url}/shop` }), [], 'a page of this server, still open from before it was started again');
  assert.deepEqual(await said('/one-end', { ...PAGE, Host: 'shop.test' }), [['other page', false]], 'not opened at localhost');
  assert.deepEqual(await said('/json', vite), [['call', true]], 'as it comes through the proxy of Vite');
  assert.deepEqual(await said('/one-end', PAGE), [['page', true]]);
  for (const [address, headers] of [['/one-end', PAGE], ['/json', vite]]) assert.deepEqual(await said(address, headers), [], 'each once');

  const other = await startApp(command);
  t.after(other.stop);
  await send(`${other.url}/policy?status=500`, { headers: PAGE });
  await send(`${other.url}/policy?is=script-src%20'none'`, { headers: PAGE });
  await send(`${other.url}/json`, { headers: { ...fetched, Referer: 'https://shop.localhost/' } });
  await until(() => other.events.some(({ name }) => name === 'call'), 'the last of them');
  assert.deepEqual(other.events.filter((event) => event.t === 'watching').map(({ name }) => name), ['http', 'other page', 'call'], 'an error page, and one whose policy keeps the script out');
});

test('behind a proxy the browser gets the id of the proxy, and `child` leads to the server behind it', async () => {
  const answer = await send(`${app.url}/proxy?to=${encodeURIComponent(`${back.url}/api/behind`)}`);
  const inner = await until(() => back.events.find((event) => event.t === 'request' && event.path === '/api/behind'), 'the inner request');
  const child = await until(() => events('child').find((event) => event.parent === id(answer)), 'the child');
  assert.equal(child.id, inner.id);
  assert.notEqual(child.id, child.parent);
  assert.equal(events('request').find((event) => event.path === '/proxy').id, id(answer));
});

test('20 saves at once through a proxy that pipes their bodies: each child has the right parent', async () => {
  const answers = await Promise.all(range(20).map((n) => send(`${app.url}/proxy?to=${encodeURIComponent(`${back.url}/api/save/${n}`)}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, content: JSON.stringify({ n }) })));
  assert.deepEqual(answers.map((answer) => JSON.parse(JSON.parse(answer.body).got).n), range(20));
  await allEvents();
  const inner = range(20).map((n) => back.events.find((event) => event.t === 'request' && event.path === `/api/save/${n}`).id);
  assert.deepEqual(answers.map((answer) => events('child').filter(({ parent }) => parent === id(answer)).map((child) => child.id)), inner.map((one) => [one]));
});

test('20 requests at once that each call their own API with fetch and http.get: 40 children, all with the right parent', async () => {
  const answers = await Promise.all(range(20).map((n) => send(`${app.url}/both/${n}`)));
  await allEvents();
  const idOf = (path) => events('request').find((event) => event.path === path).id;
  for (const n of range(20)) {
    const children = events('child').filter(({ parent }) => parent === id(answers[n])).map((child) => child.id);
    assert.deepEqual(children.sort(), [idOf(`/api/item/${n}/fetch`), idOf(`/api/item/${n}/get`)].sort());
  }
});

test('an answer over HTTP/2: the child has its id, and the tool stays on', async () => {
  const answer = await send(`${app.url}/fetch-http2?id=inner-1`);
  await allEvents();
  assert.deepEqual(events('child').filter(({ parent }) => parent === id(answer)).map((child) => child.id), ['inner-1']);
});

test('a server behind the app that dies before it answers, or runs without the tool: the child is null, and of the second one it says so', async () => {
  const dies = http.createServer((request) => { request.resume().on('end', () => request.socket.destroy()); }).listen(0);
  await new Promise((resolve) => dies.once('listening', resolve));
  try {
    for (const inner of [`http://localhost:${dies.address().port}/api/save`, `${plain.url}/api/save`]) {
      for (const way of ['proxy', 'fetch']) {
        const answer = await send(`${app.url}/${way}?to=${encodeURIComponent(inner)}`, { method: 'POST', content: '{}' });
        await allEvents();
        const [child, ...more] = events('child').filter(({ parent }) => parent === id(answer));
        assert.deepEqual([child.id, child.unwatched, more], [null, inner.startsWith(plain.url) ? true : undefined, []], `${way} ${inner}`);
      }
    }
  } finally {
    dies.closeAllConnections();
    await new Promise((resolve) => dies.close(resolve));
  }
});

test('a server behind the app that is down: no child, the request never got there', async () => {
  const inner = encodeURIComponent(`http://localhost:${await freePort()}/api/save`);
  for (const way of ['proxy', 'fetch']) {
    const answer = await send(`${app.url}/${way}?to=${inner}`, { method: 'POST', content: '{}' });
    assert.equal(answer.body.toString(), 'ECONNREFUSED');
    await allEvents();
    assert.deepEqual(events('child').filter(({ parent }) => parent === id(answer)), []);
  }
});

test('what the tool sends to its collector is nobody\'s child', async () => {
  await allEvents();
  const requests = new Set(events('request').filter((event) => !/^\/(?:proxy|fetch|both)/.test(event.path)).map((event) => event.id));
  assert.deepEqual(events('child').filter(({ parent }) => requests.has(parent)), []);
});

test('relay: the collector gets the body and the key, the page gets the answer', async () => {
  recorder.answer = ({ url, body }) => ({ url, line: `heard ${body}` });
  const headers = { Origin: app.url, 'Content-Type': 'application/json', ...recorder.key };
  const answer = await send(`${app.url}/__but-why/api/page`, { method: 'POST', headers, content: '[{"label":"Kaydet, ş"}]' });
  assert.deepEqual([answer.status, answer.body.toString().startsWith(MARK)], [200, true]);
  assert.deepEqual(JSON.parse(answer.body), { url: '/api/page', line: 'heard [{"label":"Kaydet, ş"}]' });
  assert.deepEqual(recorder.calls.at(-1), { method: 'POST', url: '/api/page', authorization: `Bearer ${recorder.env.BUT_WHY_TOKEN}`, type: 'application/json', body: '[{"label":"Kaydet, ş"}]' });
  await allEvents();
  assert.equal(events('request').some((event) => event.path.startsWith('/__but-why')), false);

  assert.equal((await send(`${app.url}/json`)).body.toString().startsWith(MARK), false, 'an answer of the app is none of the tool');
  const calls = recorder.calls.length;
  for (const [method, path] of [['GET', '/__but-why/api/page'], ['POST', '/__but-why/events'], ['POST', '/__but-why/api/../events'], ['POST', '/__but-why/ai'], ['POST', '/__but-why/api/../ai'], ['POST', '/__but-why/api/'], ['GET', '/__but-why/x']]) {
    const { status, body } = await send(app.url + path, { method, content: '[]' });
    assert.deepEqual([status, body.toString()], [404, MARK], `${method} ${path}`);
  }
  assert.equal(recorder.calls.length, calls);
});

test('relay: a question comes after everything that the app has sent before it, and arrives whole', async () => {
  const content = JSON.stringify({ items: Array.from({ length: 300 }, (_, n) => ({ text: `${n} `.padEnd(1_000, 'ş') })) });
  recorder.hold = () => new Promise((resolve) => { setTimeout(resolve, 60); });          // the events take longer than the question
  recorder.answer = () => events('response').map((event) => event.id);
  try {
    for (const n of range(5)) {
      const answers = await Promise.all(range(4).map((i) => send(`${app.url}/api/before/${n}/${i}`)));
      const known = JSON.parse((await send(`${app.url}/__but-why/api/xray`, { method: 'POST', headers: recorder.key, content })).body);
      assert.deepEqual(answers.map(id).filter((one) => !known.includes(one)), []);
      assert.ok(recorder.calls.at(-1).body === content, 'another body');
    }
  } finally {
    recorder.hold = () => {};
    recorder.answer = () => ({});
  }
});

test('relay: another program has the port of the collector. It gets neither the question nor the key, and the page hears what it hears of a dead one', async (t) => {
  const [first, next, folder] = [await startRecorder(), await startRecorder(), await mkdtemp(path.join(tmpdir(), 'but-why-relay-'))];
  t.after(() => Promise.all([first.stop(), next.stop(), rm(folder, { recursive: true, force: true })]));
  [first.answer, next.answer] = [() => ({ line: 'first' }), () => ({ line: 'next' })];
  const file = path.join(folder, 'collector.json');
  const lonely = await startApp(command, { env: { ...first.env, BUT_WHY_FILE: file } });
  t.after(() => lonely.stop());
  let keyNow = first.key;
  const ask = async () => JSON.parse((await send(`${lonely.url}/__but-why/api/last`, { method: 'POST', headers: keyNow, content: '{"tab":"t1"}' })).body);
  for (const _ of range(3)) assert.deepEqual(await ask(), { line: 'first' });

  first.strange = true;                                      // an answer that is not from the collector does not reach the page
  const nobody = { error: `Error: connect ECONNREFUSED ${new URL(first.env.BUT_WHY_URL).host}`, why: 'gone' };
  assert.deepEqual(await ask(), nobody);
  await first.stop();
  assert.deepEqual(await ask(), nobody);
  const { asked } = await startStranger(t, { port: new URL(first.env.BUT_WHY_URL).port });
  assert.deepEqual(await Promise.all([ask(), ask()]), [nobody, nobody]);
  const { length } = asked;
  assert.deepEqual([await ask(), [...new Set(asked)]], [nobody, ['GET /health x-but-why-question']]);
  assert.ok(length <= 2 && asked.length === length, 'one that is known to be there is not asked again');

  await writeFile(file, JSON.stringify({ url: next.env.BUT_WHY_URL, token: next.env.BUT_WHY_TOKEN }));
  assert.deepEqual(await ask(), { line: 'next' });
  assert.deepEqual(await ask(), { error: 'No key', why: 'key', port: Number(new URL(next.env.BUT_WHY_URL).port) }, 'the app has the next one now: so must the page');
  keyNow = next.key;
  assert.deepEqual([await ask(), await ask()], [{ line: 'next' }, { line: 'next' }]);
  assert.deepEqual([asked.length, lonely.output], [length, []]);
});

test('relay: the page asks while the app is busy, then the collector goes and another program gets its port: it hears nothing', async (t) => {
  const first = await startRecorder(), folder = await mkdtemp(path.join(tmpdir(), 'but-why-busy-'));
  t.after(() => Promise.all([first.stop(), rm(folder, { recursive: true, force: true, maxRetries: 10 })]));
  const busy = await startApp(command, { env: first.env }), page = new http.Agent({ keepAlive: true, maxSockets: 1 });          // a browser keeps its connection
  t.after(() => { page.destroy(); return busy.stop(); });
  const ask = (heard) => new Promise((resolve, reject) => {
    http.request(`${busy.url}/__but-why/api/card`, { method: 'POST', agent: page, headers: first.key }, async (answer) => resolve(JSON.parse(Buffer.concat(await answer.toArray()))))
      .on('finish', heard).on('error', reject).end('{"text":"20"}');
  });
  assert.deepEqual(await ask(() => {}), {});
  const { headers } = await send(`${busy.url}/busy?${new URLSearchParams({ in: folder })}`);
  await until(() => first.events.some((event) => event.t === 'response' && event.id === headers['x-but-why-request']), 'its last event');
  await writeFile(path.join(folder, 'begin'), '');
  await until(() => existsSync(path.join(folder, 'begun')), 'the work');

  let answer;
  await new Promise((sent) => { answer = ask(sent); });
  await first.stop();
  const { asked } = await startStranger(t, { port: new URL(first.env.BUT_WHY_URL).port });
  await writeFile(path.join(folder, 'end'), '');
  assert.match((await answer).error, /ECONNREFUSED/);
  await send(`${busy.url}/json`);                             // what comes after it
  assert.deepEqual([...new Set(asked)], ['GET /health x-but-why-question']);
  assert.deepEqual(busy.output, []);
});

test('the browser asks for a script, a style or a picture: the event says so, because no page knows the id of that', async () => {
  const told = [];
  for (const target of [undefined, 'document', 'empty', 'script', 'style', 'image']) {
    const answer = await send(`${app.url}/one-end`, { headers: target ? { 'sec-fetch-dest': target } : {} });
    const { asset } = await until(() => events('request').find((event) => event.id === id(answer)), 'the request');
    told.push([target, asset]);
  }
  assert.deepEqual(told, [[undefined, undefined], ['document', undefined], ['empty', undefined], ['script', true], ['style', true], ['image', true]]);
});

test('relay: what the app has sent before has not arrived after half a second: the question goes on, and says so', async () => {
  const isLate = async () => {
    await send(`${app.url}/__but-why/api/card`, { method: 'POST', headers: recorder.key, content: '{}' });
    return recorder.calls.at(-1).late === true;
  };
  await allEvents();
  assert.equal(await isLate(), false);
  let release;
  recorder.hold = () => new Promise((resolve) => { release = resolve; });
  try {
    await send(`${app.url}/json`);
    assert.equal(await isLate(), true);
  } finally {
    recorder.hold = () => {};
    release?.();
  }
  await allEvents();
  assert.equal(await isLate(), false);
});

test('relay: without a collector the page gets an error with status 200, and the app goes on', async () => {
  const lonely = await startApp(command, { env: { BUT_WHY_URL: `http://127.0.0.1:${await freePort()}`, BUT_WHY_TOKEN: TOKEN } });
  try {
    for (const headers of [{ 'x-but-why-key': KEY }, {}]) {
      const answer = await send(`${lonely.url}/__but-why/api/last`, { method: 'POST', headers, content: '{}' });
      assert.equal(answer.status, 200);
      assert.ok(answer.body.toString().startsWith(MARK));
      const { error, why } = JSON.parse(answer.body);
      assert.match(error, /ECONNREFUSED/);
      assert.equal(why, 'gone', 'the page can tell this from an error of the collector itself');
    }
    assert.equal(html(await send(`${lonely.url}/one-end`, { headers: PAGE })), `<!doctype html><html lang="en"><head>[script]${body}`);
    assert.deepEqual(lonely.output, []);
  } finally {
    await lonely.stop();
  }
});
