import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { access, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { hostAt, LOCAL } from '../dist/shared/page.js';
import { mayAsk, mayReach, nonceFor } from '../dist/shared/policy.js';
import { hasPageKey, tokenOf } from '../dist/shared/proof.js';
import { texts } from '../dist/shared/text.js';
import { startApp, stopTree, until, watchedEnv } from './support/app.mjs';
import { cert, key } from './support/certificate.mjs';
import { freePort } from './support/postgres.mjs';
import { startRecorder } from './support/recorder.mjs';
import { allowed } from './support/speed.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const command = [process.execPath, 'test/fixtures/page-app.mjs'];
const files = mkdtempSync(path.join(os.tmpdir(), 'bw-page-'));
const secret = 'only the app may see this';

let browser;
let recorder;
let app;                                                     // under the tool
let api;                                                     // another server under the tool, on another port
let plain;                                                   // without the tool
let proxy;                                                   // under the tool, hands requests on

before(async () => {
  await access(path.join(root, 'dist/overlay.js'));          // made by `npm run build`, not by `tsc` alone
  recorder = await startRecorder();
  const bundle = (name, contents, options) => build({ stdin: { contents, resolveDir: root, loader: 'ts' }, outfile: path.join(files, name), bundle: true, format: 'iife', logLevel: 'error', ...options });
  const env = { FILES: files };
  [browser, app, api, plain, proxy] = await Promise.all([
    chromium.launch({ channel: 'chrome', headless: true, args: ['--host-resolver-rules=MAP *.test 127.0.0.1'] }),
    startApp(command, { env: { ...env, ...recorder.env } }),
    startApp(command, { env: { ...env, ...recorder.env } }),
    startApp(command, { env: { ...env, NODE_OPTIONS: '' } }),
    startApp([process.execPath, 'test/fixtures/http-app.mjs'], { env: recorder.env }),
    bundle('react.js', `
      import { createElement as h, version } from 'react';
      import { hydrateRoot } from 'react-dom/client';
      hydrateRoot(document, h('html', { lang: 'en' }, h('head', null, h('title', null, 'Shop')), h('body', null, h('main', null, h('p', null, '20'), h('button', null, 'Buy')))));
      window.reactVersion = version;`, { alias: { react: 'react-18', 'react-dom': 'react-dom-18' }, define: { 'process.env.NODE_ENV': '"development"' } }),
    bundle('net.js', `
      import './src/overlay/main.ts';
      import * as net from './src/overlay/net.ts';
      window.net = net;`),
  ]);
});
after(async () => {
  await browser?.close();
  await Promise.all([app?.stop(), api?.stop(), plain?.stop(), proxy?.stop(), recorder?.stop()]);
  await rm(files, { recursive: true, force: true });
});

/** Opens a page in a browser profile of its own. `said`: everything in its console, and every error that nobody handled. */
async function open(address = `${app.url}/`, context) {
  const own = context ?? await browser.newContext({ locale: 'en-US' });
  const page = await own.newPage();
  const said = [];
  page.on('console', (message) => said.push(`${message.type()}: ${message.text()}`));
  page.on('pageerror', (error) => said.push(`pageerror: ${error}`));
  await page.goto(address);
  return { page, said, close: () => own.close() };
}

const requests = (page) => page.evaluate(() => window.__BUT_WHY_PAGE__.requests);
/** The request to this path, once it is answered. */
const answered = (page, address) => until(async () => (await requests(page)).find((entry) => entry.path === address && entry.status !== null), `the answer of ${address}`);
/** The same once its JSON is there too. That is read after the status is known, on a busy machine a good while after. */
const withJson = (page, address) => until(async () => (await requests(page)).find((entry) => entry.path === address && entry.json !== null), `the JSON of ${address}`);
/** For tests that are not about time: on a busy machine an answer may take longer than the second that the tool gives it. */
const giveTime = (page) => page.evaluate(() => { const { setTimeout } = window; window.setTimeout = (step, ms) => setTimeout(step, ms * 60); });
/** From now on this button saves after `wait` milliseconds, at once if there is none. */
const saves = (page, id, address, wait) => page.evaluate(([id, address, wait]) => {
  const save = () => fetch(address, { method: 'POST' });
  document.getElementById(id).onclick = () => { if (wait === undefined) save(); else setTimeout(save, wait); };
}, [id, address, wait]);
/** One right after the other: on a busy machine a click of the mouse can take longer than the save that it has to come before. */
const clicks = (page, ...ids) => page.evaluate((ids) => { for (const id of ids) document.getElementById(id).click(); }, ids);
const requestOf = (address) => until(() => recorder.events.find((event) => event.t === 'request' && event.path === address), `the request ${address}`);
/** Holds Alt, clicks the number and waits for this card. Returns what the corner said before the click. */
async function askFor(page, title, note = '') {
  await page.keyboard.down('Alt');
  const corner = await page.locator('but-why .corner').innerText({ timeout: allowed(5_000) });
  const { x, y, width, height } = await page.locator('#coins').boundingBox();
  await page.mouse.click(x + width / 2, y + height / 2);
  await page.keyboard.up('Alt');
  const heading = page.locator('but-why .card').getByRole('heading', { name: title, exact: true });
  await heading.waitFor({ timeout: allowed(5_000) });
  assert.ok(await heading.evaluate((element) => element.scrollHeight <= element.clientHeight), 'the end of the title is cut off');
  assert.equal((await page.locator('but-why .card .body').allInnerTexts()).join(), note);
  return corner;
}
/** What a listener of the app hears of requests that a policy has stopped. */
async function violations(page) {
  await page.evaluate(() => {
    window.violations = [];
    window.addEventListener('securitypolicyviolation', ({ blockedURI }) => window.violations.push(blockedURI), true);
  });
  return () => page.evaluate(() => window.violations);
}
/**
 * A server in front of the app, without the tool. `host`: the name it calls the app by, else the one it is called by itself. `policy`: what it adds to every page.
 * `secure`: it speaks HTTPS. `drops`: it hands no header on that begins with "x-".
 */
async function startFront(t, { host, policy, secure, drops }) {
  const hand = (request, response) => {
    const { method, url, headers } = request;
    request.pipe(http.request(app.url + url, { method, headers: { ...headers, host: host ?? headers.host, ...(secure && { 'x-forwarded-proto': 'https' }) } }, (answer) => {
      const known = Object.entries(answer.headers).filter(([name]) => !drops || !name.startsWith('x-'));
      response.writeHead(answer.statusCode, { ...Object.fromEntries(known), ...(policy && { 'content-security-policy': policy }) });
      answer.pipe(response);
    }));
  };
  const server = (secure ? https.createServer({ key, cert }, hand) : http.createServer(hand)).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return `http://localhost:${server.address().port}`;
}
const messageAbout = (requestId) => until(() => recorder.initiators().find((event) => event.requestId === requestId), 'the message of the page');

test('a click that saves at once: the request carries the button\'s name, and the collector learns it', async () => {
  const { page, said, close } = await open();
  await saves(page, 'save', '/api/at-once');
  await page.click('#save');
  const entry = await withJson(page, '/api/at-once');
  const { id } = await requestOf('/api/at-once');
  assert.deepEqual({ ...entry, clickId: null }, { id, method: 'POST', path: '/api/at-once', status: 200, running: false, clickId: null, label: 'Save now', json: { ok: true, length: 0 } });
  const tab = await page.evaluate(() => window.__BUT_WHY_PAGE__.tab);
  assert.deepEqual(await messageAbout(id), { t: 'initiator', tab, requestId: id, clickId: entry.clickId, label: 'Save now' });
  assert.match(entry.clickId, /^[0-9a-f-]{36}$/);
  assert.match(tab, /^[0-9a-f-]{36}$/);

  // The first request of the list is the page itself.
  assert.deepEqual((await requests(page))[0], { id: recorder.events.findLast((event) => event.t === 'request' && event.path === '/').id, method: 'GET', path: '/', status: null, running: false, clickId: null, label: null, json: null });
  assert.equal(await page.evaluate(() => document.querySelectorAll('script').length), 0);
  assert.deepEqual(said, []);
  await close();
});

test('a request 1,500 ms after the click belongs to nobody', async () => {
  const { page, close } = await open();
  await saves(page, 'save', '/api/much-later', 1_500);
  await page.click('#save');
  const { id, clickId, label } = await answered(page, '/api/much-later');
  assert.deepEqual([clickId, label], [null, null]);
  assert.deepEqual([(await messageAbout(id)).clickId, (await messageAbout(id)).label], [null, null]);
  await close();
});

test('a request 450 ms after the click belongs to nobody if another button was pressed meanwhile', async () => {
  const { page, close } = await open();
  await saves(page, 'save', '/api/delayed-1', 450);
  await clicks(page, 'save', 'other');
  const { clickId, label } = await answered(page, '/api/delayed-1');
  assert.deepEqual([clickId, label], [null, null]);
  await close();
});

test('a request 450 ms after two clicks on the same button has its name', async () => {
  const { page, close } = await open();
  await saves(page, 'save', '/api/delayed-2', 450);
  await page.evaluate(() => { document.getElementById('save').addEventListener('click', ({ currentTarget }) => { currentTarget.textContent = 'Saving'; }); });
  await clicks(page, 'save', 'save');
  assert.equal((await answered(page, '/api/delayed-2')).label, 'Save now');
  await until(async () => (await requests(page)).filter((entry) => entry.path === '/api/delayed-2').length === 2, 'the second save');
  const twice = (await requests(page)).filter((entry) => entry.path === '/api/delayed-2');
  assert.equal(twice[0].clickId, twice[1].clickId);
  await close();
});

test('an icon button has the name that is read out, a checkbox that of its label', async () => {
  const { page, close } = await open();
  await saves(page, 'icon', '/api/icon');
  await page.click('#icon');
  assert.equal((await answered(page, '/api/icon')).label, 'Delete the item');

  await close();

  const other = await open();
  await other.page.evaluate(() => { document.querySelector('#done input').onchange = () => setTimeout(() => fetch('/api/done', { method: 'POST' }), 100); });
  await other.page.click('#done', { position: { x: 3, y: 3 } });
  assert.equal((await answered(other.page, '/api/done')).label, 'Done');
  await other.close();
});

test('a click on plain text started only what starts in the click itself', async () => {
  const { page, close } = await open();
  await saves(page, 'text', '/api/text-later', 100);
  await page.click('#text');
  assert.equal((await answered(page, '/api/text-later')).clickId, null);
  await saves(page, 'text', '/api/text');
  await page.click('#text');
  const { clickId, label } = await answered(page, '/api/text');
  assert.ok(clickId);
  assert.equal(label, 'Some text');
  // A long text is no name.
  await page.evaluate(() => { document.getElementById('text').textContent = 'A sentence that goes on for more than forty characters.'; });
  await saves(page, 'text', '/api/long-text');
  await page.click('#text');
  const long = await answered(page, '/api/long-text');
  assert.ok(long.clickId);
  assert.equal(long.label, null);
  await close();
});

test('a form that is sent with Enter has its own name, one that is sent with its button has the button\'s', async () => {
  const { page, close } = await open();
  await page.evaluate(() => { document.getElementById('form').onsubmit = (event) => { event.preventDefault(); fetch(`/api/${window.way}`, { method: 'POST' }); }; });
  await page.evaluate(() => { window.way = 'enter'; });
  await page.focus('#title');
  await page.keyboard.press('Enter');
  assert.equal((await answered(page, '/api/enter')).label, 'New item');
  await page.evaluate(() => { window.way = 'button'; });
  await page.click('#add');
  assert.equal((await answered(page, '/api/button')).label, 'Add');
  await page.evaluate(() => { window.way = 'key-on-button'; });
  await page.focus('#add');
  await page.keyboard.press('Enter');
  assert.equal((await answered(page, '/api/key-on-button')).label, 'Add');
  await close();
});

test('XMLHttpRequest: the id is there when the app\'s own listener runs, and the JSON is read', async () => {
  const { page, said, close } = await open();
  await page.evaluate(() => {
    window.seen = {};
    document.getElementById('save').onclick = () => {
      const xhr = new XMLHttpRequest();
      xhr.onreadystatechange = () => { if (xhr.readyState === 4) window.seen[4] = window.__BUT_WHY_PAGE__.requests.at(-1).id; };
      xhr.open('post', '/api/by-xhr');
      xhr.addEventListener('readystatechange', () => { window.seen[xhr.readyState] ??= window.__BUT_WHY_PAGE__.requests.at(-1).id; });
      xhr.send('{}');
    };
  });
  await page.click('#save');
  const { id, method, label, json } = await withJson(page, '/api/by-xhr');
  assert.deepEqual([id, method, label], [(await requestOf('/api/by-xhr')).id, 'POST', 'Save now']);
  await until(async () => (await page.evaluate(() => window.seen[4])) === id, 'the end of the request');
  assert.equal(await page.evaluate(() => window.seen[2]), id);
  assert.deepEqual(json, { ok: true, length: 2 });
  assert.equal((await messageAbout(id)).label, 'Save now');

  // One object for several requests, in every form an answer can have.
  const kept = await page.evaluate(async () => {
    const xhr = new XMLHttpRequest();
    const kept = [];
    for (const [type, address] of [['', '/api/me'], ['text', '/api/me'], ['json', '/api/me'], ['blob', '/api/me'], ['', '/api/broken'], ['', '/api/problem']]) {
      xhr.open('GET', address);
      xhr.responseType = type;
      await new Promise((resolve) => { xhr.onload = resolve; xhr.send(); });
      if (type === 'json') xhr.response.coins = 0;           // what the app does to its answer is not what the server said
      kept.push(window.__BUT_WHY_PAGE__.requests.at(-1).json);
    }
    return [kept, window.__BUT_WHY_PAGE__.requests.length];
  });
  const me = { id: 'u1', coins: 20 };
  assert.deepEqual(kept, [[me, me, me, null, null, { title: 'No' }], 8]);
  assert.deepEqual(said, []);
  await close();
});

test('an API on another port: its request id can be read, and one that is not watched leaves no trace in the console', async () => {
  const { page, said, close } = await open();
  await page.evaluate(async ([api, plain]) => {
    await fetch(`${api}/api/other-port`, { method: 'POST' });
    for (const address of [`${api}/api/other-port-xhr`, `${plain}/api/not-watched`]) {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', address);
      await new Promise((resolve) => { xhr.onload = resolve; xhr.send(); });
    }
  }, [api.url, plain.url]);
  for (const address of ['/api/other-port', '/api/other-port-xhr']) {
    const { id } = await requestOf(address);
    assert.equal((await answered(page, address)).id, id);
    await messageAbout(id);
  }
  const { id, status } = await answered(page, '/api/not-watched');
  assert.deepEqual([id, status], [null, 200]);
  assert.deepEqual(said, []);
  await close();
});

test('a page that leaves right after the save: the collector still learns who saved, and the tab stays the same', async () => {
  const { page, close } = await open();
  const tab = await page.evaluate(() => window.__BUT_WHY_PAGE__.tab);
  for (const n of [1, 2, 3, 4, 5]) {
    await page.evaluate((n) => { document.getElementById('save').onclick = async () => { await fetch(`/api/leave-${n}`, { method: 'POST' }); location.href = `/?${n}`; }; }, n);
    await Promise.all([page.waitForURL(`**/?${n}`), page.click('#save')]);
    const message = await messageAbout((await requestOf(`/api/leave-${n}`)).id);
    assert.deepEqual([message.label, message.tab], ['Save now', tab]);
  }
  await close();
});

test('the message about a save arrives also when the browser takes no more `keepalive` requests', async () => {
  const { page, said, close } = await open();
  await page.evaluate(() => {
    // The browser allows 64 KB of them at a time, and the app has the first word.
    void fetch('/api/used-up?wait=60000', { method: 'POST', keepalive: true, body: 'x'.repeat(65_500) });
    return fetch('/api/after-that', { method: 'POST' }).then((answer) => answer.text());
  });
  await messageAbout((await requestOf('/api/after-that')).id);
  assert.equal((await requests(page)).find((entry) => entry.path === '/api/used-up').status, null);      // still open: the 64 KB were taken
  assert.deepEqual(said, []);
  await close();
});

test('requests that are given up, broken answers and streams of lines: no error that the app would not have had', async () => {
  const { page, said, close } = await open();
  const names = await page.evaluate(async () => {
    const giveUp = async (address, ms, read) => {
      const control = new AbortController();
      const soon = () => setTimeout(() => control.abort(), ms);
      if (!read) soon();
      return fetch(address, { signal: control.signal }).then((response) => {
        if (!read) return response;
        soon();                                              // not before its status is there
        return response.json();
      }).catch((error) => error.name);
    };
    return [await giveUp('/api/late', 50, false), await giveUp('/api/drip', 120, true), (await (await fetch('/api/lines')).text()).length, await (await fetch('/api/broken')).text(),
      await fetch('http://').catch((error) => error.name)];
  });
  assert.deepEqual(names, ['AbortError', 'AbortError', 16, '<html>', 'TypeError']);
  await page.evaluate(() => fetch('/api/me').then((response) => response.text()));
  await withJson(page, '/api/me');
  const list = await requests(page);
  assert.deepEqual(list.slice(1).map((entry) => [entry.path, entry.status, entry.json]),
    [['/api/late', null, null], ['/api/drip', 200, null], ['/api/lines', 200, null], ['/api/broken', 200, null], ['/api/me', 200, { id: 'u1', coins: 20 }]]);
  assert.equal(list[1].id, null);
  assert.deepEqual(said, []);

  // An error that the app itself does not handle still shows, once.
  await page.evaluate(() => { const control = new AbortController(); void fetch('/api/late', { signal: control.signal }); setTimeout(() => control.abort(), 20); });
  await until(() => said.length > 0, 'the app\'s own error');
  await page.evaluate(() => fetch('/api/me').then((response) => response.text()));
  assert.equal(said.length, 1);
  assert.match(said[0], /^pageerror: AbortError/);
  await close();
});

test('a request is running until its answer or its failure is known', async () => {
  const { page, close } = await open();
  const nobody = `http://127.0.0.1:${await freePort()}/`;
  const seen = await page.evaluate(async (nobody) => {
    const last = (from = -1) => { const { status, running } = window.__BUT_WHY_PAGE__.requests.at(from); return [status, running]; };
    const seen = {};
    const byFetch = async (name, address, giveUp) => {
      const control = new AbortController();
      const answer = fetch(address, { method: 'POST', signal: control.signal }).catch(() => {});
      const start = last();
      if (giveUp) control.abort();
      await answer;
      seen[name] = [start, last()];
    };
    const byXhr = async (name, address, change) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', address);
      const end = new Promise((resolve) => { xhr.onloadend = resolve; });
      if (change === 'timeout') xhr.timeout = 30;
      xhr.send();
      const start = last();
      if (change === 'abort') xhr.abort();
      await end;
      seen[name] = [start, last()];
    };
    await byFetch('fetch, answered', '/api/late');
    await byFetch('fetch, given up', '/api/late', true);
    await byFetch('fetch, nobody there', nobody);
    await byXhr('xhr, answered', '/api/late');
    await byXhr('xhr, given up', '/api/late', 'abort');
    await byXhr('xhr, too late', '/api/late', 'timeout');
    await byXhr('xhr, nobody there', nobody);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/late');
    xhr.send();
    try { xhr.send(); } catch { seen['xhr, sent twice'] = [last(-2), last()]; }        // the one before it, and still the same one
    xhr.open('POST', '/api/late');
    seen['xhr, opened again'] = last();
    xhr.open('POST', nobody, false);
    try { xhr.send(); } catch { seen['xhr, waited for'] = last(); }
    return seen;
  }, nobody);
  const answered = [[null, true], [200, false]], failed = [[null, true], [null, false]];
  assert.deepEqual(seen, {
    'fetch, answered': answered, 'fetch, given up': failed, 'fetch, nobody there': failed,
    'xhr, answered': answered, 'xhr, given up': failed, 'xhr, too late': failed, 'xhr, nobody there': failed,
    'xhr, sent twice': [[null, false], [null, true]], 'xhr, opened again': [null, false], 'xhr, waited for': [null, false],
  });
  await close();
});

test('the server sees that a stream is closed, also one of JSON', async () => {
  const { page, close } = await open();
  const closed = () => page.evaluate(async () => (await (await fetch('/api/counts')).json()).closed);
  for (const address of ['/api/events', '/api/drip']) {
    const before = await closed();
    await page.evaluate(async (address) => {
      const reader = (await fetch(address)).body.getReader();
      await reader.read();
      void reader.cancel();
    }, address);
    await until(async () => await closed() === before + 1, `the end of ${address}`);
    assert.equal((await answered(page, address)).json, null);
  }
  await close();
});

test('after 400 polls the list has 301 entries: the page itself and the newest 300', async () => {
  const { page, close } = await open();
  await page.evaluate(async () => { for (let n = 0; n < 400; n += 20) await Promise.all(Array.from({ length: 20 }, (_, i) => fetch(`/api/poll/${n + i}`))); });
  const list = await requests(page);
  assert.deepEqual([list.length, list[0].path, list[1].path, list.at(-1).path], [301, '/', '/api/poll/100', '/api/poll/399']);
  await close();
});

test('the JSON of a request that has left the list is not held any more', async () => {
  const { page, close } = await open();
  await giveTime(page);
  await page.evaluate(async () => {
    const late = fetch('/api/late');                         // its answer comes when the others have pushed it out
    const poll = async () => (await fetch('/api/me')).text();
    for (let n = 0; n < 400; n += 50) await Promise.all(Array.from({ length: 50 }, poll));
    await (await late).text();
    await poll();
  });
  await until(async () => (await requests(page)).slice(1).every((entry) => entry.json), 'the JSON of all that are in the list');
  const cdp = await page.context().newCDPSession(page);
  /** How many objects of the page have a property of this name. */
  const held = async (name) => {
    await cdp.send('HeapProfiler.collectGarbage');
    const { result: { objectId } } = await cdp.send('Runtime.evaluate', { expression: 'Object.prototype' });
    const { objects } = await cdp.send('Runtime.queryObjects', { prototypeObjectId: objectId });
    const { result: { value } } = await cdp.send('Runtime.callFunctionOn', { objectId: objects.objectId, returnByValue: true, arguments: [{ value: name }],
      functionDeclaration: 'function (name) { return this.filter((object) => Object.hasOwn(object, name)).length; }' });
    return value;
  };
  assert.deepEqual([await held('coins'), await held('late')], [300, 0]);
  await close();
});

test('an error of a request names the line of the app, as without the tool', async () => {
  const nobody = `http://127.0.0.1:${await freePort()}/`;
  const stacks = async (address) => {
    const { page, close } = await open(address);
    const seen = await page.evaluate(async (nobody) => {
      const seen = [];
      const fails = (method, address, async) => {
        const xhr = new XMLHttpRequest();
        try {
          xhr.open(method, address, async);
          xhr.send();
        } catch (error) {
          seen.push(error.stack);
        }
      };
      await fetch(nobody).catch((error) => seen.push(error.stack));
      await fetch('http://').catch((error) => seen.push(error.stack));
      fails('GET', nobody, false);
      fails('GET', 'http://', true);
      const given = Object.freeze(new Error('enough')), control = new AbortController();
      control.abort(given);
      await fetch('/api/me', { signal: control.signal }).catch((error) => seen.push(error === given));
      return seen;
    }, nobody);
    await close();
    return seen;
  };
  const alone = await stacks(`${plain.url}/`);
  assert.equal(alone.length, 5);
  assert.match(alone[0], /^TypeError: Failed to fetch\n +at /);
  assert.deepEqual(await stacks(`${app.url}/`), alone);
});

test('JSON over 2 MB is not kept, and all of it together stays under 20 MB', async () => {
  const { page, close } = await open();
  await giveTime(page);
  await page.evaluate(async () => {
    for (let n = 0; n < 12; n += 1) await (await fetch('/api/big?size=1900000')).text();
    await (await fetch('/api/big?size=2100000')).text();
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/api/big?size=2100000');
    await new Promise((resolve) => { xhr.onload = resolve; xhr.send(); });
  });
  const kept = () => page.evaluate(() => window.__BUT_WHY_PAGE__.requests.slice(1).map((entry) => entry.json?.text.length ?? null));
  await until(async () => (await kept())[11], 'the JSON of the last one that is small enough');
  assert.deepEqual(await kept(), [null, null, ...Array(10).fill(1_900_000), null, null]);
  await close();
});

test('what the development servers ask for themselves is not in the list', async () => {
  const { page, close } = await open();
  const own = ['/__nextjs_original-stack-frames', '/shop/__nextjs_font/a', '/_next/static/a.js', '/shop/_next/data/b.json', '/@vite/client', '/node_modules/.vite/deps/react.js'];
  await page.evaluate(async (own) => { for (const address of [...own, '/api/me', 'data:text/plain,20']) await (await fetch(address, address.startsWith('data:') ? {} : { method: 'POST' })).text(); }, own);
  assert.deepEqual((await requests(page)).map((entry) => entry.path), ['/', '/api/me']);
  await close();
});

test('what SvelteKit and Nuxt load behind a link is a request of the page, and its values are read from their places', async () => {
  const { page, close } = await open();
  const list = [{ products: 1, me: 6, at: 8, none: -1, tags: 9 }, [2, 5], { id: 3, name: 4, stock: 3 }, 5, 'Bowl', { id: 4, self: 5 }, ['Ref', 7], { coins: 3 }, ['Date', '2026-12-28T09:00:00.000Z'], ['Set', 4, 3]];
  const answers = { '/__data.json': { type: 'data', nodes: [null, { type: 'data', data: list }, { type: 'skip' }] }, '/shop/_payload.json': list, '/shop/__data.json': { type: 'redirect', location: '/' }, '/api/data.json': list };
  await page.route(/\.json$/, async (route) => route.fulfill({ response: await route.fetch(), status: 200, json: answers[new URL(route.request().url()).pathname] }));
  await page.evaluate(async (all) => { for (const address of all) await (await fetch(address)).text(); }, Object.keys(answers));
  await withJson(page, '/api/data.json');
  const values = await page.evaluate(() => window.__BUT_WHY_PAGE__.requests.slice(1).map(({ id, json }) => {
    const seen = new Set();
    return [typeof id, JSON.stringify(json, (_, value) => (typeof value !== 'object' || value === null ? value : seen.has(value) ? 'again' : (seen.add(value), value)))];
  }));
  const opened = { products: [{ id: 5, name: 'Bowl', stock: 5 }, { id: 'Bowl', self: 'again' }], me: { coins: 5 }, at: '2026-12-28T09:00:00.000Z', tags: ['Bowl', 5] };
  assert.deepEqual(values.map(([id, json]) => [id, JSON.parse(json)]), [['string', { 'node 1': opened }], ['string', opened], ['string', answers['/shop/__data.json']], ['string', list]]);
  await close();
});

test('nothing of a request\'s body, and no query, reaches the collector', async () => {
  const { page, close } = await open();
  await page.evaluate(async (secret) => {
    await fetch(`/api/private?note=${encodeURIComponent(secret)}`, { method: 'POST', body: JSON.stringify({ note: secret }) });
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/private-xhr');
    await new Promise((resolve) => { xhr.onload = resolve; xhr.send(secret); });
  }, secret);
  for (const address of ['/api/private', '/api/private-xhr']) await messageAbout((await requestOf(address)).id);
  const all = JSON.stringify([recorder.events, recorder.calls]);
  assert.equal(all.includes(secret) || all.includes(encodeURIComponent(secret)), false);
  await close();
});

test('a page that the browser has kept: the script is there as soon as the tool runs, with the id of the server that runs now', async () => {
  const port = await freePort();
  const address = `http://127.0.0.1:${port}/kept`;
  const start = async (env) => {
    const child = spawn(command[0], [path.join(root, command[1])], { cwd: root, detached: process.platform !== 'win32', stdio: 'ignore', env: { ...process.env, FILES: files, PORT: String(port), ...env } });
    await until(() => new Promise((resolve) => http.get(`http://127.0.0.1:${port}/api/me`, (answer) => { answer.resume(); resolve(true); }).on('error', () => resolve(false))), 'the server');
    return () => stopTree(child);
  };
  const watched = { ...watchedEnv({ url: '', token: '' }, root), ...recorder.env };
  const context = await browser.newContext();
  const page = await context.newPage();
  const script = () => page.evaluate(() => window.__BUT_WHY_PAGE__?.requests[0].id ?? null);
  const newest = () => recorder.events.findLast((event) => event.t === 'request' && event.path === '/kept')?.id ?? null;
  let stop = await start({});
  try {
    await page.goto(address);
    await page.goto(address);
    assert.equal(await script(), null);
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/counts`)).json()).unchanged, 1);      // the browser has kept it
    const seen = [];
    for (const go of ['goto', 'reload']) {
      await stop();
      stop = await start(watched);
      await (go === 'goto' ? page.goto(address) : page.reload());
      const id = await script();
      assert.ok(id, `no script after ${go}`);
      await until(() => newest() === id, 'the request of the page');
      seen.push(id);
    }
    assert.notEqual(seen[0], seen[1]);
  } finally {
    await stop();
    await context.close();
  }
});

test('React 18 hydrates the whole document and says no more than without the tool', async () => {
  const hydrate = async (address) => {
    const { page, said, close } = await open(address);
    assert.equal(await page.evaluate(() => window.reactVersion), '18.3.1');
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve))));
    const script = await page.evaluate(() => !!window.__BUT_WHY_PAGE__?.requests[0].id);
    await close();
    return { script, said };
  };
  const without = await hydrate(`${plain.url}/react`);
  assert.equal(without.said.filter((line) => !/React DevTools/.test(line)).length, 0);
  assert.deepEqual(await hydrate(`${app.url}/react`), { script: true, said: without.said });
  // This is what it says about a tag that stays.
  assert.match((await hydrate(`${plain.url}/react-with-a-tag`)).said.join(), /Hydration failed/);
});

test('a page that came through two watched servers belongs to the one the browser talks to', async () => {
  const { page, said, close } = await open(`${proxy.url}/proxy?to=${encodeURIComponent(`${app.url}/no-head`)}`);
  const { id } = await requestOf('/proxy');
  assert.deepEqual(await page.evaluate(() => [window.__BUT_WHY_PAGE__.requests.map((entry) => entry.id), document.querySelectorAll('script').length]), [[id], 0]);
  assert.deepEqual(said, []);
  await close();
});

test('a strict policy lets the script run, and a page without <head> keeps its language', async () => {
  const strict = await open(`${app.url}/strict`);
  await recorder.confirm(strict.page.context(), app.url);
  await strict.page.evaluate(() => fetch('/api/me', { method: 'POST' }).then((response) => response.text()));
  await messageAbout((await answered(strict.page, '/api/me')).id);
  assert.deepEqual(strict.said, []);
  await strict.close();
  const two = await open(under("script-src 'nonce-a'; script-src-elem 'nonce-b'"));
  assert.deepEqual([await two.page.evaluate(() => typeof window.__BUT_WHY_PAGE__), two.said], ['object', []]);
  await two.close();

  const { page, said, close } = await open(`${app.url}/no-head`);
  assert.deepEqual(await page.evaluate(() => [!!window.__BUT_WHY_PAGE__.requests[0].id, document.documentElement.lang, document.documentElement.className, document.compatMode, document.body.innerText]),
    [true, 'tr', 'dark', 'CSS1Compat', '20']);
  assert.deepEqual(said, []);
  await close();
});

const STOPPED = ['But Why cannot ask anything on this page.', "Its security rule (Content-Security-Policy, connect-src) does not allow requests to its own server. If its values come from a database, add connect-src 'self' to the rule while you develop. A demo or a page of fixed content has nothing to trace."];
const under = (header, ...metas) => `${app.url}/policy?${new URLSearchParams([...(header ? [['header', header]] : []), ...metas.map((policy) => ['meta', policy])])}`;

for (const [name, header, ...metas] of [
  ["connect-src 'none', as on the page of the first person who tried the tool", null, "default-src 'self'; connect-src 'none'; script-src 'self'"],
  ["default-src 'none' without connect-src", null, "default-src 'none'"],
  ['connect-src with other addresses only', null, 'connect-src https://api.example.com'],
  ['one of three', null, "img-src 'self'", "connect-src 'none'", "connect-src 'self'"],
  ['beside a header that lets the tool in', "connect-src 'self'", "connect-src 'none'"],
]) {
  test(`a policy in <meta> that stops the tool, ${name}: a click says so, and nothing leaves the page`, async () => {
    const { page, said, close } = await open(under(header, ...metas));
    const heard = await violations(page), calls = recorder.calls.length;
    assert.equal(await askFor(page, ...STOPPED), STOPPED.join(' '), 'the corner invites nobody to click');
    assert.deepEqual([said, await heard(), recorder.calls.length], [[], [], calls]);
    await close();
  });
}

test('the same in Turkish', async () => {
  const { page, close } = await open(under(null, "connect-src 'none'"), await browser.newContext({ locale: 'tr-TR' }));
  await askFor(page, 'But Why bu sayfada bir şey soramıyor.', "Sayfanın güvenlik kuralı (Content-Security-Policy, connect-src) kendi sunucusuna istek göndermesine izin vermiyor. Değerler bir veritabanından geliyorsa geliştirirken kurala connect-src 'self' ekle. Demo ya da sabit içerikli bir sayfada izlenecek bir şey yoktur.");
  await close();
});

test('a policy that lets only the addresses of the app through: a save works as ever, and the tool sends no message about it', async () => {
  const { page, said, close } = await open(under(null, `connect-src ${app.url}/api/`));
  const heard = await violations(page);
  await saves(page, 'save', '/api/under-a-policy');
  await page.click('#save');
  const { id, label } = await answered(page, '/api/under-a-policy');
  assert.equal(label, 'Save now');
  await askFor(page, ...STOPPED);                            // that comes after every message
  assert.deepEqual([said, await heard(), recorder.initiators().filter(({ requestId }) => requestId === id)], [[], [], []]);
  await close();
});

test('a policy that only the browser knows, from a server in front of the app: the tool asks once, and the app hears of its own requests only', async (t) => {
  const front = await startFront(t, { policy: "connect-src 'none'" });
  const { page, said, close } = await open(front);
  const heard = await violations(page);
  await askFor(page, ...STOPPED);
  const lines = said.length;                                 // the browser writes them, nobody can hold them back
  await page.keyboard.press('Escape');
  assert.equal(await askFor(page, ...STOPPED), STOPPED.join(' '));
  assert.equal(said.length, lines);
  await page.evaluate(() => fetch('/api/me').catch(() => {}));
  await until(async () => (await heard()).length > 0, 'the event');
  assert.deepEqual(await heard(), [`${front}/api/me`]);
  await close();
});

test('a policy means to the tool what it means to the browser', async () => {
  const { port } = new URL(plain.url), context = await browser.newContext(), page = await context.newPage();
  const sources = ["'self'", "'SELF'", "'none'", '*', 'http:', 'https:', 'ws:', '', 'localhost', 'http://localhost', `localhost:${port}`, `LocalHost:${port}/`, `http://localhost:${port}`, `https://localhost:${port}`,
    `ws://localhost:${port}`, 'localhost:*', 'http://localhost:*', `http://localhost:${port}/api/`, `localhost:${Number(port) + 1}`, `*:${port}`, 'http://*', 'http://*:*', `*.localhost:${port}`, `127.0.0.1:${port}`,
    "https://api.example.com 'self'", 'https://api.example.com'].map((source) => `connect-src ${source}`);
  const others = ["img-src 'none'", "default-src 'none'", "default-src 'none'; connect-src 'self'", "default-src 'self'; connect-src 'none'", "connect-src 'self'; connect-src 'none'", "connect-src 'none'; connect-src 'self'",
    "connect-src 'self', img-src 'none'", "connect-src 'self', default-src 'none'", ";; connect-src\n  'self' ;"];
  const wrong = [];
  for (const host of ['localhost', 'app.localhost']) for (const policy of [...sources, ...others]) {
    const origin = `http://${host}:${port}`;
    await page.goto(`${origin}/policy?${new URLSearchParams({ meta: policy })}`);
    const lets = await page.evaluate(() => fetch('/__but-why/api/messages', { method: 'POST' }).then(() => true, () => false));
    if (mayAsk(policy, origin) !== lets) wrong.push(`${host}: ${policy}: the browser ${lets ? 'lets it through' : 'stops it'}`);
  }
  assert.deepEqual(wrong, []);
  await context.close();
});

test('a page that is open at another address than its server knows, through a server in front: the tool does not ask, and says where it answers', async (t) => {
  const { host } = new URL(app.url), front = await startFront(t, { host });
  const { page, said, close } = await open(front);
  const calls = recorder.calls.length, sentences = [`This page is open at ${new URL(front).host}.`, `But Why only answers at your app's own address, ${host}.`];
  await saves(page, 'save', '/api/through-a-front');
  await page.click('#save');
  await answered(page, '/api/through-a-front');
  assert.equal(await askFor(page, ...sentences), sentences.join(' '));
  assert.deepEqual([said, recorder.calls.length], [[], calls]);
  await close();
});

test('a click is answered through a server in front of the app', async (t) => {
  recorder.answer = ({ url }) => ({ '/api/xray': [], '/api/card': { error: 'as the collector said' } })[url] ?? null;
  t.after(() => { recorder.answer = () => ({}); });
  const [usual, secure, strict] = await Promise.all([startFront(t, { host: 'shop.localhost:80' }), startFront(t, { host: 'shop.localhost:443', secure: true }), startFront(t, { drops: true })]);
  const ports = [[80, usual], [443, secure]].map(([port, front]) => `MAP shop.localhost:${port} 127.0.0.1:${new URL(front).port}`);
  const own = await chromium.launch({ channel: 'chrome', headless: true, args: [`--host-resolver-rules=${ports}`] });
  t.after(() => own.close());
  for (const [name, address] of [
    ['that adds the port to the name which a browser leaves out', 'http://shop.localhost/'],
    ['the same under policies that name this server', under('default-src shop.localhost:80; connect-src shop.localhost', 'connect-src shop.localhost:80').replace(app.url, 'http://shop.localhost')],
    ['that speaks HTTPS, under a policy that asks for it', under('default-src https:').replace(app.url, 'https://shop.localhost')],
    ['that drops the headers it does not know', strict],
  ]) {
    await t.test(name, async () => {
      const { page, said, close } = await open(address, await own.newContext({ locale: 'en-US', ignoreHTTPSErrors: true }));
      if (name.includes('polic')) await recorder.confirm(page.context(), address);
      await askFor(page, 'But Why could not answer: as the collector said');
      assert.deepEqual(said, []);
      await close();
    });
  }
});

/** From now on a service worker of the app hands every page load on. */
const startWorker = (page) => page.evaluate(async () => {
  const { serviceWorker } = navigator, controlled = new Promise((resolve) => { serviceWorker.addEventListener('controllerchange', resolve, { once: true }); });
  await serviceWorker.register('/worker.js');
  await controlled;
});

test('a service worker of the app that hands page loads on: the page has the script, also after a reload', async () => {
  const { page, said, close } = await open();
  await startWorker(page);
  const [first] = await requests(page);
  await page.reload();
  const [controlled, second] = await page.evaluate(() => [!!navigator.serviceWorker.controller, window.__BUT_WHY_PAGE__?.requests[0]]);
  assert.ok(controlled);
  assert.ok(second?.id && second.id !== first.id, 'no script');
  assert.deepEqual(said, []);
  await close();
});

test('a frame that comes through such a worker looks like a page to the server: the tool does not start in it', async () => {
  const { page, said, close } = await open();
  await startWorker(page);
  for (const [top, runs] of [[app.url, true], [plain.url, false]]) {           // in a page of the app, and in one of another origin
    await page.goto(`${top}/`);
    await page.evaluate((src) => new Promise((resolve) => { document.body.append(Object.assign(document.createElement('iframe'), { src, onload: resolve })); }), `${app.url}/`);
    const [outside, inside] = await Promise.all(page.frames().map((frame) => frame.evaluate(() => [
      performance.getEntriesByType('resource').some(({ name }) => name.endsWith('/__but-why/overlay.js')), '__BUT_WHY_PAGE__' in window, document.querySelectorAll('script, but-why').length])));
    assert.deepEqual([outside, inside], [[runs, runs, 0], [true, false, 0]], top);
  }
  assert.deepEqual(said, []);
  await close();
});

test('a page that the browser saves as a file is in there as the app has sent it', async () => {
  const { page, close } = await open();
  const [saved] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => Object.assign(document.createElement('a'), { href: '/no-head', download: '' }).click())]);
  assert.equal(await readFile(await saved.path(), 'utf8'), await (await fetch(`${plain.url}/no-head`)).text());
  await close();
});

test('a page that is opened by another name than localhost stays as it is, and the terminal says once where to open it', async (t) => {
  const shop = await startApp(command, { env: { FILES: files, ...recorder.env, LC_ALL: 'en_US.UTF-8' } });
  t.after(() => shop.stop());
  const { port } = new URL(shop.url), lines = () => shop.output.join('').split('\n').filter(Boolean);
  const { page, said, close } = await open(`http://myshop.test:${port}/`);
  assert.equal(await page.evaluate(() => typeof window.__BUT_WHY_PAGE__), 'undefined');
  await page.evaluate(() => fetch('/').then((response) => response.text()));
  await page.reload();
  await page.goto(`http://other.test:${port}/`);              // what came before it has arrived when its line is there
  await until(() => lines().length > 1, 'the second line');
  assert.deepEqual(lines(), ['myshop.test', 'other.test'].map((name) => `but-why: cannot work on ${name}:${port}, open the page at localhost:${port}`));
  assert.deepEqual(said, []);
  await close();
});

test('without an answer the card says what is so: the collector failed, the command is gone, the app runs without the tool, nobody is there', async (t) => {
  const own = await startRecorder(), its = await startApp(command, { env: { FILES: files, ...own.env } });
  t.after(() => Promise.all([own.stop(), its.stop()]));
  const { page, close } = await open(`${its.url}/policy?${new URLSearchParams({ meta: "default-src 'self'; script-src 'none'" })}`);
  await own.confirm(page.context(), its.url);
  const next = async (...sentences) => {
    const corner = await askFor(page, ...sentences);
    await page.keyboard.press('Escape');
    return corner;
  };
  // An error of the collector may sound like one of the way to it.
  own.answer = ({ url }) => ({ '/api/xray': [], '/api/card': { error: 'fetch failed: connect ECONNREFUSED 127.0.0.1:5432' } })[url] ?? null;
  assert.equal(await next('But Why could not answer: fetch failed: connect ECONNREFUSED 127.0.0.1:5432'), 'Click a value to see where it came from.');
  await own.stop();
  const gone = ['Your app cannot reach the but-why command that started it.', 'Start your app with but-why again.'];
  assert.equal(await next(...gone), gone.join(' '));
  await its.stop();
  const silent = 'But Why does not answer. Is your app still running with it?';
  const other = http.createServer((request, response) => response.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Cannot POST"}')).listen(new URL(its.url).port, '127.0.0.1');
  t.after(() => other.close());
  await new Promise((resolve) => other.once('listening', resolve));
  assert.equal(await next(silent), silent);
  await new Promise((resolve) => { other.close(resolve); other.closeAllConnections(); });
  assert.equal(await next(silent), silent);
  await close();
});

test('a tab that the page opens gets an id of its own, and keeps it', async () => {
  const { page, close } = await open();
  const tabOf = (one) => one.evaluate(() => window.__BUT_WHY_PAGE__.tab);
  const first = await tabOf(page);
  const [opened] = await Promise.all([page.context().waitForEvent('page'), page.evaluate(() => { window.open('/'); })]);
  await opened.waitForLoadState();
  const second = await tabOf(opened);
  assert.notEqual(second, first);
  await opened.reload();
  assert.equal(await tabOf(opened), second);
  await opened.goto(`${app.url}/?next`);
  assert.equal(await tabOf(opened), second);
  await page.reload();
  assert.equal(await tabOf(page), first);
  await close();
});

test('for the card: `settled` waits for the messages, `ask` never rejects', async () => {
  const { page, close } = await open(`${plain.url}/own`);
  const result = await page.evaluate(async () => {
    const { ask, settled } = window.net;
    await fetch('/api/with-id', { method: 'POST' });
    window.fetch = () => Promise.reject(new Error('the app has changed fetch'));
    const before = await ask('messages', {});
    await settled();
    return { before, after: await ask('messages', {}), noJson: Object.keys(await ask('no-json', {})), requests: window.__BUT_WHY_PAGE__.requests.length };
  });
  assert.deepEqual(result, { before: { messages: 0 }, after: { messages: 1 }, noJson: ['error'], requests: 2 });
  await close();
});

test('for the card: `askedOf` tells requests apart by method, address, query and body, and the list does not hold it', async () => {
  const { page, close } = await open(`${plain.url}/own`);
  const { same, list } = await page.evaluate(async () => {
    const { requests } = window.__BUT_WHY_PAGE__;
    const xhr = (method, address, body) => new Promise((resolve) => {
      const request = new XMLHttpRequest();
      request.open(method, address);
      request.onloadend = resolve;
      request.send(body);
    });
    const post = (body, address = '/api/rpc') => fetch(address, { method: 'POST', body });
    const form = new FormData(), long = 'x'.repeat(100_001), other = new URL('/api/me?id=1', location);
    other.hostname = '127.0.0.1';
    const pairs = {
      'the same address': [() => fetch('/api/me?id=1'), () => fetch(new URL('/api/me?id=1#here', location))],
      'a Request without a body': [() => fetch('/api/me?id=1'), () => fetch(new Request('/api/me?id=1'))],
      'the same text': [() => post('{"id":1}'), () => post('{"id":1}')],
      'fetch and XMLHttpRequest': [() => post('{"id":1}'), () => xhr('post', '/api/rpc', '{"id":1}')],
      'no body': [() => post(), () => xhr('POST', '/api/rpc', null)],
      'another query': [() => fetch('/api/me?id=1'), () => fetch('/api/me?id=2')],
      'another query, XMLHttpRequest': [() => xhr('GET', '/api/me?id=1'), () => xhr('GET', '/api/me?id=2')],
      'another origin': [() => fetch('/api/me?id=1'), () => fetch(other)],
      'another method': [() => fetch('/api/rpc'), () => post()],
      'another text': [() => post('{"id":1}'), () => post('{"id":2}')],
      'another text, XMLHttpRequest': [() => xhr('POST', '/api/rpc', '{"id":1}'), () => xhr('POST', '/api/rpc', '{"id":2}')],
      'a body that is no text': [() => post(form), () => post(form)],
      'a Request with a body': [() => fetch(new Request('/api/rpc', { method: 'POST', body: 'a' })), () => fetch(new Request('/api/rpc', { method: 'POST', body: 'a' }))],
      'a very long text': [() => post(long), () => post(long)],
    };
    const same = [];
    for (const [name, pair] of Object.entries(pairs)) {
      for (const send of pair) await send();
      const [first, second] = requests.slice(-2).map(window.net.askedOf);
      if (first === second) same.push(name);
    }
    return { same, list: JSON.stringify(requests) };
  });
  assert.deepEqual(same, ['the same address', 'a Request without a body', 'the same text', 'fetch and XMLHttpRequest', 'no body']);
  assert.doesNotMatch(list, /id=|"id\\?":1/);
  await close();
});

test('the first error of the tool takes the script out of the page, and nobody hears of it', async () => {
  const { page, said, close } = await open(`${plain.url}/own`);
  const result = await page.evaluate(async () => {
    const { quietly, listen, onRemove } = window.net;
    const heard = [];
    listen('click', () => { heard.push('click'); throw new Error('a mistake of the tool'); });
    onRemove(() => heard.push('gone'));
    const watched = [window.fetch, XMLHttpRequest.prototype.open, XMLHttpRequest.prototype.send];
    document.getElementById('save').click();
    document.getElementById('save').click();
    const now = [window.fetch, XMLHttpRequest.prototype.open, XMLHttpRequest.prototype.send];
    const [oldFetch] = watched;                              // an app that has kept it can go on with it
    const text = await (await oldFetch('/api/me')).json();
    return { heard, native: now.map((one) => /native code/.test(String(one))), changed: now.every((one, i) => one !== watched[i]), text,
      after: quietly(() => 'never') ?? null, requests: window.__BUT_WHY_PAGE__.requests.length };
  });
  assert.deepEqual(result, { heard: ['click', 'gone'], native: [true, true, true], changed: true, text: { id: 'u1', coins: 20 }, after: null, requests: 1 });
  assert.deepEqual(said, []);
  await close();
});

// The examples that the Python code is held against too, see test/python-policy.test.mjs.
const cases = JSON.parse(readFileSync(path.join(root, 'test/fixtures/page-cases.json'), 'utf8'));
const pairsOf = (lines) => lines.map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 2)]);

const HTML = ['Content-Type', 'text/html'];
// Takes what Node says about a connection from the request, and answers what the request tells it to.
const MIRROR = `
  const http = require('node:http');
  const server = http.createServer((request, response) => {
    const { head = [], parts = [] } = JSON.parse(Buffer.from(request.headers['x-test-answer'], 'base64'));
    response.writeHead(200, head).flushHeaders();
    const written = parts.slice(0, -1).map((part) => {
      const { bytesWritten } = request.socket;
      response.write(Buffer.from(part, 'latin1'));
      return request.socket.bytesWritten > bytesWritten;
    });
    response.end(Buffer.from((parts.at(-1) ?? '').replace('WRITTEN', written), 'latin1'));
  });
  const { emit } = server;
  server.emit = function (event, request, ...more) {
    if (event === 'request') {
      const { headers, socket } = request, client = headers['x-test-client'];
      Object.defineProperty(socket, 'remoteAddress', { value: client || undefined });
      if ('x-test-port' in headers) Object.defineProperty(socket, 'localPort', { value: Number(headers['x-test-port']) });
      if (headers['x-test-scheme'] === 'https') Object.defineProperty(socket, 'encrypted', { value: true });
    }
    return emit.call(this, event, request, ...more);
  };
  server.listen(Number(process.env.PORT));`;

/** An app under the tool. `send` writes a request byte by byte as it is given: with two headers of one name, or without `Host`, which only HTTP/1.0 may leave out. */
async function startMirror(t) {
  const mirror = await startApp([process.execPath, '-e', MIRROR], { env: { LC_ALL: 'en_US.UTF-8' } });
  t.after(mirror.stop);
  const send = ({ method = 'GET', path = '/', headers = [], client = '127.0.0.1', port, scheme = 'http' }, { head = HTML, parts: body = ['<head>'] } = {}) => new Promise((resolve, reject) => {
    const answer = Buffer.from(JSON.stringify({ head, parts: body })).toString('base64');
    const lines = [`${method} ${path} HTTP/1.0`, ...headers, `X-Test-Client: ${client}`, `X-Test-Scheme: ${scheme}`, `X-Test-Answer: ${answer}`, ...(port ? [`X-Test-Port: ${port}`] : [])];
    const parts = [], socket = net.connect(Number(new URL(mirror.url).port), 'localhost', () => socket.write(Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1')));
    socket.setTimeout(allowed(15_000), () => socket.destroy(new Error(`no answer: ${method} ${path} ${headers}`)));
    socket.on('data', (part) => parts.push(part)).on('error', reject).on('end', () => {
      const text = Buffer.concat(parts).toString('latin1'), end = text.indexOf('\r\n\r\n'), [first, ...rest] = text.slice(0, end).split('\r\n');
      const given = Object.fromEntries(pairsOf(rest).map(([name, value]) => [name.toLowerCase(), value]));
      const status = Number(first.split(' ')[1]);
      // Without an id the tool has switched itself off, or Node has refused the request: both would pass for a no.
      const id = given['x-but-why-request'];
      if (status === 400 || (!id && !path.startsWith('/__but-why/'))) return reject(new Error(`${first}: ${method} ${path} ${headers}\n${mirror.output.join('')}`));
      resolve({ status, headers: given, id, body: text.slice(end + 4) });
    });
  });
  return { ...mirror, send };
}

/** Holds every example of a rule against what `says` finds out, and names all that differ. */
async function hold(rule, says, list = cases[rule]) {
  const wrong = [];
  for (const one of list) {
    const said = await says(one);
    if (JSON.stringify(said) !== JSON.stringify(one.is)) wrong.push(`${rule} ${JSON.stringify(one)}: ${JSON.stringify(said)}`);
  }
  assert.deepEqual(wrong, []);
}
// The app never sets it: the tool does, for a page that gets the script.
const hasScript = ({ headers }) => headers['cache-control'] === 'no-store';
const saysTarget = ({ headers }) => headers.some((line) => line.startsWith('Sec-Fetch-Dest'));

test('the examples of the rules: each rule has one for yes and one for no, and where Python differs it is stricter', () => {
  const { about, hostAt, originOf, tokenOf, ...rules } = cases;    // these three say a name
  for (const [rule, list] of Object.entries(rules)) {
    const isNo = ({ is }) => is === false || is === null;
    assert.deepEqual([list.some(isNo), list.every(isNo)], [true, false], rule);
    // The other two are about the place of the script, and about a line in the terminal.
    for (const one of list) if ('python' in one && !['placeIn', 'isOfOtherPage'].includes(rule)) assert.deepEqual([rule, one.is, one.python], ['isForeign', false, true]);
  }
});

test('the examples of the rules that can be asked: names, policies and the key', async () => {
  // As Node joins them.
  const joined = (lines, name) => pairsOf(lines).flatMap(([one, value]) => (one.toLowerCase() === name ? [value] : [])).join(name === 'cookie' ? '; ' : ', ') || undefined;
  const request = (lines) => ({ headers: { 'x-but-why-key': joined(lines, 'x-but-why-key'), cookie: joined(lines, 'cookie') } });
  await hold('hostAt', ({ protocol, host }) => hostAt(protocol, host));
  await hold('isLocalName', ({ name }) => LOCAL.test(name));
  await hold('nonceFor', ({ policies, origin }) => nonceFor(policies, origin));
  await hold('mayAsk', ({ policies, origin }) => mayAsk(policies, origin));
  await hold('mayReach', ({ policies, address }) => mayReach(policies, address));
  await hold('tokenOf', ({ key }) => tokenOf(key));
  await hold('hasPageKey', ({ key, token = tokenOf(key), headers }) => hasPageKey(token, request(headers)));
});

test('the examples of the rules for a request, each sent to an app', async (t) => {
  const { send, events } = await startMirror(t);
  const script = (one) => send({ ...one, path: '/__but-why/overlay.js' });
  await hold('isLocal', async (one) => (await script(one)).status === 200);
  // Only the page of another website is told that it may read the id.
  const isToldOfId = async (one) => 'access-control-expose-headers' in (await send(one)).headers;
  await hold('isForeign', isToldOfId);
  await hold('isOwnForm', async (one) => !(await isToldOfId(one)));
  await hold('opensPage', async (one) => hasScript(await send({ ...one, headers: ['Host: localhost', ...one.headers] })), cases.opensPage.filter(saysTarget));
  await hold('getsScript', async (one) => hasScript(await send(one)));
  await hold('isOwn', async (one) => !(await send({ ...one, headers: ['Host: localhost'] })).id);
  await hold('isApi', async (one) => (await send({ ...one, headers: ['Host: localhost'] })).body.includes('"No key"'));
  await hold('mayEnter', async (one) => (await send(one)).status !== 403);
  await hold('isAsset', async (one) => {
    const { id } = await send(one);
    return (await until(() => events.find((event) => event.t === 'request' && event.id === id), 'the request')).asset === true;
  });
  // The whole origin is in a policy. One of `http:` would let HTTPS through too.
  await hold('originOf', async (one) => {
    const opened = { ...one, headers: [...one.headers, 'Sec-Fetch-Dest: document'] };
    const under = async (policy) => hasScript(await send(opened, { head: [...HTML, 'Content-Security-Policy', policy] }));
    return await under(`default-src ${one.is}`) && await under('default-src https:') === one.is.startsWith('https:') ? one.is : 'another';
  });
});

test('the examples of the rules for an answer, each given by an app', async (t) => {
  const { send } = await startMirror(t);
  const page = { headers: ['Host: localhost', 'Sec-Fetch-Dest: document'] };
  await hold('isPage', async ({ headers }) => hasScript(await send(page, { head: pairsOf(headers).flat() })));
  const placed = ({ body }) => [body.search(/<script src="\/__but-why/), body.replace(/<script src="\/__but-why.*?<\/script>/, '')];
  await hold('placeIn', async ({ start, complete, rest = '' }) => {
    if (complete) {
      const [at, body] = placed(await send(page, { parts: [start] }));
      return body === start ? at : body;
    }
    // The start goes on to the browser as soon as the place is clear.
    const [at, body] = placed(await send(page, { parts: [start, `${rest}<!--WRITTEN-->`] }));
    return body === `${start}${rest}<!--true-->` ? at : body === `${start}${rest}<!--false-->` ? null : body;
  });
  await hold('placeIn', async ({ start, rest }) => placed(await send(page, { parts: [start + rest] }))[0],
    cases.placeIn.filter(({ then }) => then).map((one) => ({ ...one, is: one.then })));
});

test('the examples of the rules that only the terminal and the command hear of', async (t) => {
  const mirror = await startMirror(t), lines = () => mirror.output.join('').split('\n').filter(Boolean);
  const noFirst = (list) => [...list].sort((a, b) => Number(Boolean(a.is)) - Number(Boolean(b.is)));
  const opened = (one) => mirror.send({ ...one, headers: [...one.headers, 'Accept: text/html'] });
  for (const one of noFirst(cases.lineFor)) await opened(one);
  const { otherName, otherAddress } = texts.en.tool, said = cases.lineFor.flatMap(({ is }) => (is ? [is] : []));
  await until(() => lines().length >= said.length, 'the lines');
  assert.deepEqual(lines(), said.map(({ other, name, own }) => `but-why: ${other ? otherName(name, own) : otherAddress(name)}`));

  // Without `Sec-Fetch-Dest` no page gets the script. That one was opened is heard in the terminal, at a name that is not local.
  const other = await startMirror(t), unsaid = noFirst(cases.opensPage.filter((one) => !saysTarget(one)));
  for (const [i, one] of unsaid.entries()) await other.send({ ...one, headers: [`Host: shop-${i}.test`, ...one.headers] });
  const named = () => [...other.output.join('').matchAll(/shop-\d+\.test/g)].map(([name]) => name), yes = unsaid.flatMap(({ is }, i) => (is ? [`shop-${i}.test`] : []));
  await until(() => named().length >= yes.length, 'the lines');
  assert.deepEqual(named(), yes);

  // A process says it once.
  const calls = ({ events }) => events.filter((event) => event.t === 'watching' && event.name === 'call').length;
  const settled = async ({ send, events }) => {
    const { id } = await send({});
    await until(() => events.some((event) => event.t === 'response' && event.id === id), 'the last event');
  };
  for (const one of cases.isOfOtherPage.filter(({ is }) => !is)) await mirror.send(one);
  await settled(mirror);
  assert.equal(calls(mirror), 0);
  for (const one of cases.isOfOtherPage.filter(({ is }) => is)) {
    const own = await startMirror(t);
    await own.send(one);
    await settled(own);
    assert.equal(calls(own), 1, JSON.stringify(one));
  }
});
