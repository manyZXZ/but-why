// From an app on SQLite to the text on the card, with the real collector.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { after, before, describe, test } from 'node:test';
import { startCollector } from '../dist/collector/server.js';
import { startApp, until } from './support/app.mjs';
import { shownAs } from './support/history.mjs';

const file = 'test/fixtures/sqlite-shop.mjs';
let folder, count = 0;
before(async () => { folder = await mkdtemp(path.join(os.tmpdir(), 'but-why-sqlite-')); });
after(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));

async function start(t, library, isInMemory = false) {
  const collector = await startCollector();
  t.after(() => collector.close());
  const databaseFile = isInMemory ? ':memory:' : path.join(folder, `${++count}.db`);
  const app = await startApp([process.execPath, file], { env: { BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token, LIBRARY: library, DATABASE_FILE: databaseFile } });
  t.after(() => app.stop());
  const send = async (line) => {
    const [method, address] = line.split(' '), response = await fetch(app.url + address, { method });
    return { requestId: response.headers.get('x-but-why-request'), status: response.status, body: await response.json().catch(() => null) };
  };
  const api = async (name, body) => {
    const text = await (await fetch(`${collector.url}/api/${name}`, { method: 'POST', headers: { authorization: `Bearer ${collector.token}` }, body: JSON.stringify(body) })).text();
    return text ? JSON.parse(text) : null;
  };
  /** The card of a field of an answer to GET /me, as soon as it has what `isDone` wants. */
  const card = (me, key, requestIds, isDone = () => true) => until(async () => {
    const evidence = [{ from: 'json', requestId: me.requestId, key, siblings: { id: 'u1' }, distance: 99, row: 'none', passed: false, asProp: false }];
    const found = await api('card', { requestIds, shown: shownAs(String(me.body[key]), { evidence }), label: null, page: '/', lang: 'en' });
    return found.now && !found.now.error && isDone(found) ? found : null;
  }, `the card of ${key}`);
  const click = async (line) => {
    const sent = await send(line), clickId = `c${++count}`;
    await api('page', [{ t: 'initiator', tab: 'tab', requestId: sent.requestId, clickId, label: 'Buy' }]);
    return { ...sent, last: () => until(async () => {
      const found = await api('last', { tab: 'tab', page: '/', lang: 'en', requestIds: [] });
      return found?.request.id === sent.requestId && found.request.status !== null ? found : null;
    }, `the card of ${line}`) };
  };
  /** Another program changes the database, and the tool sees nothing of it. */
  const change = (text) => { const own = new Database(databaseFile); own.exec(text); own.close(); };
  return { ...app, send, card, click, change, at: (name) => ({ file, line: app.lineOf(`${library} ${name}`) }) };
}

for (const library of ['plain', 'drizzle']) describe(library, { concurrency: true }, () => {
  test('a lost write', async (t) => {
    const { send, click, card, at } = await start(t, library);
    const buy = click('POST /buy');
    await send('GET /has-read');
    const daily = await click('POST /daily');
    assert.equal((await send('GET /me')).body.coins, 150);
    await new Promise((resolve) => setTimeout(resolve, 600));                // two writes at about the same time have no order for the tool
    await send('POST /paid');
    const bought = await buy, me = await send('GET /me');
    assert.equal(me.body.coins, 20);
    const { diagnoses, prompt, writes, now } = await card(me, 'coins', [me.requestId]);
    assert.deepEqual(writes.map(({ value, site, requestId }) => [value, site, requestId]), [[20, at('set'), bought.requestId], [150, at('add'), daily.requestId]], prompt);
    assert.deepEqual([diagnoses.map(({ kind }) => kind), now], [['lost-update'], { stored: '20' }]);
    assert.deepEqual([diagnoses[0].readBefore.site, diagnoses[0].overwritten.site], [at('coins'), at('add')]);
    assert.match(prompt, /^Source: users\.coins, id = u1/m);
    assert.match(prompt, /lost write\. \/buy overwrote the 150 written by \/daily/);
  });

  for (const isInMemory of [false, true]) test(`a stale screen${isInMemory ? ', of a database in memory' : ''}`, async (t) => {
    const { send, click, card, at } = await start(t, library, isInMemory), me = await send('GET /me');
    await new Promise((resolve) => setTimeout(resolve, 400));
    const daily = await click('POST /daily');
    const { diagnoses, now, read } = await card(me, 'coins', [me.requestId, daily.requestId], ({ later }) => later.length);
    assert.deepEqual([diagnoses.map(({ kind, writer }) => [kind, writer.site]), now, read.site], [[['stale', at('add')]], { stored: '150' }, at('me')]);
  });

  test('a value that somebody else changed', async (t) => {
    const { send, card } = await start(t, library), me = await send('GET /me');
    await send('POST /elsewhere');
    const { now, writes, later } = await card(me, 'coins', [me.requestId]);
    assert.equal(now.stored, '7');
    assert.ok(writes.length + later.length <= 1);
  });

  test('a value of a transaction that was taken back: of the record the card says what it says without it, until somebody changes it', async (t) => {
    const { send, card, change } = await start(t, library), trial = await send('POST /trial'), nowIn = ({ prompt }) => prompt.split('\n').find((line) => line.startsWith('Current value: '));
    assert.equal(trial.body.coins, 20);
    const first = await card(trial, 'coins', [trial.requestId]);
    assert.deepEqual([first.read.stored, first.now, first.diagnoses], ['20', { stored: '50' }, []], first.prompt);
    const me = await send('GET /me'), plain = await card(me, 'coins', [me.requestId]);
    assert.deepEqual([me.body.coins, nowIn(first)], [50, nowIn(plain)]);
    assert.doesNotMatch(first.prompt, /I did not see this change/);
    change("update users set coins = 7 where id = 'u1'");
    const second = await card(trial, 'coins', [trial.requestId]);
    assert.equal(nowIn(second), 'Current value: 7. I did not see this change.');
  });

  test('an action that saved nothing: no row, a rule of the database, a transaction that was taken back', async (t) => {
    const { click, send, at } = await start(t, library);
    await send('GET /me');
    const reasonOf = async (line) => {
      const { diagnosis, prompt } = await (await click(line)).last();
      return [diagnosis?.kind, diagnosis?.reason, prompt];
    };
    const [zero, email, back] = [await reasonOf('POST /nobody'), await reasonOf('POST /email'), await reasonOf('POST /back')];
    assert.deepEqual([zero.slice(0, 2), email.slice(0, 2), back.slice(0, 2)], [['not-saved', 'zero-rows'], ['not-saved', 'error'], ['not-saved', 'rolled-back']]);
    assert.ok(zero[2].includes(`${file}:${at('setNobody').line}`), zero[2]);
    assert.match(email[2], /UNIQUE constraint failed: users\.email/);
    assert.ok(email[2].includes(`${file}:${at('email').line}`), email[2]);
  });
});

for (const [address, coins, causes] of [['/saw', 171, []], ['/tried', 51, [['lost-update', 50]]]]) {
  test(`what a request reads in a transaction that it takes back is known to it: ${address}`, async (t) => {
    const { send, click, card } = await start(t, 'plain'), slow = click(`POST ${address}`);
    await send('GET /has-read');
    await click('POST /other');
    await new Promise((resolve) => setTimeout(resolve, 600));                // two writes at about the same time have no order for the tool
    await send('POST /paid');
    await slow;
    const me = await send('GET /me'), { diagnoses, prompt } = await card(me, 'coins', [me.requestId]);
    assert.equal(me.body.coins, coins);
    assert.deepEqual(diagnoses.map(({ kind, readBefore }) => [kind, readBefore?.value]), causes, prompt);
  });
}

test('a change from outside is told of, also if only the transaction that was taken back had read the record before', async (t) => {
  const { send, card, change } = await start(t, 'plain'), edit = await send('POST /edit');
  change("update users set coins = 7 where id = 'u1'");
  const { read, prompt } = await card(edit, 'coins', [edit.requestId]);
  assert.equal(read.stored, '20');
  assert.ok(prompt.includes('Current value: 7. I did not see this change.'), prompt);
});

test('Drizzle: a boolean and a date stand on the card as the page shows them', async (t) => {
  const { send, click, card, at } = await start(t, 'drizzle'), me = await send('GET /me');
  assert.deepEqual([me.body.vip, me.body.joined], [false, '2026-12-27T09:00:00.000Z']);
  const vip = await click('POST /vip'), joined = await click('POST /joined'), ids = [me.requestId, vip.requestId, joined.requestId];
  const flag = await card(me, 'vip', ids, ({ later }) => later.length), date = await card(me, 'joined', ids, ({ later }) => later.length);
  assert.deepEqual([flag.read.value, flag.now, flag.later.map(({ value, site }) => [value, site])], [false, { stored: 'true' }, [[true, at('vip')]]]);
  assert.deepEqual([date.read.value, date.now, date.later.map(({ value, site }) => [value, site])], ['2026-12-27T09:00:00.000Z', { stored: '2026-12-28T09:00:00.000Z' }, [['2026-12-28T09:00:00.000Z', at('joined')]]]);
  assert.deepEqual(date.diagnoses.map(({ kind }) => kind), ['stale']);
  assert.ok(!JSON.stringify(date).includes(path.basename(folder)), 'where the file lies is not for the page');
});
