// From an app on MySQL to the text on the card, with the real collector.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startCollector } from '../dist/collector/server.js';
import { startApp, until } from './support/app.mjs';
import { shownAs } from './support/history.mjs';
import { noMysql, startMysql } from './support/mysql.mjs';

const file = 'test/fixtures/mysql-shop.mjs';

describe('the card of an app on MySQL', { skip: noMysql }, () => {
  let server, count = 0;
  before(async () => { server = await startMysql({ options: ['--default-time-zone=+03:00'] }); });
  after(() => server?.stop());

  async function start(t, library) {
    const name = `shop${++count}`, url = server.url.replace(/\w+$/, name);
    for (const text of [`create database ${name}`, `create table ${name}.users (id int primary key, email varchar(40) unique, coins int not null check (coins >= 0), vip tinyint(1) not null default 0, joined datetime not null)`,
      `insert into ${name}.users values (1, 'ada@x.y', 50, 0, '2026-12-27 09:00:00'), (2, 'bob@x.y', 70, 1, '2026-12-27 09:00:00')`,
      `create table ${name}.orders (id int primary key auto_increment, item varchar(20) not null)`,
      `create table ${name}.items (id varchar(36) primary key, \`left\` int not null)`]) await server.sql(text);
    const collector = await startCollector();
    t.after(() => collector.close());
    const app = await startApp([process.execPath, file], { env: { BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token, LIBRARY: library, MYSQL_URL: url } });
    t.after(() => app.stop());
    const send = async (line) => {
      const [method, address] = line.split(' '), response = await fetch(app.url + address, { method });
      return { requestId: response.headers.get('x-but-why-request'), status: response.status, body: await response.json().catch(() => null) };
    };
    const api = async (name, body) => {
      const text = await (await fetch(`${collector.url}/api/${name}`, { method: 'POST', headers: { authorization: `Bearer ${collector.token}` }, body: JSON.stringify(body) })).text();
      return text ? JSON.parse(text) : null;
    };
    /** The card of a field of an answer, as soon as it has what `isDone` wants: the query of that answer may be heard after the answer. */
    const card = (answer, key, requestIds, isDone = ({ read }) => read) => until(async () => {
      const evidence = [{ from: 'json', requestId: answer.requestId, key, siblings: { id: answer.body.id }, distance: 99, row: 'none', passed: false, asProp: false }];
      const found = await api('card', { requestIds, shown: shownAs(String(answer.body[key]), { evidence }), label: null, page: '/', lang: 'en' });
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
    return { send, card, click, sql: (text) => server.sql(text.replaceAll('shop.', `${name}.`)), at: (name) => ({ file, line: app.lineOf(`${library} ${name}`) }) };
  }

  for (const library of ['callbacks', 'promises', 'drizzle']) describe(library, { concurrency: true }, () => {
    test('a lost write', async (t) => {
      const { send, click, card, at } = await start(t, library);
      const buy = click('POST /buy');
      await send('GET /has-read');
      const daily = await click('POST /daily');
      assert.equal((await send('GET /me')).body.coins, 150);
      await new Promise((resolve) => setTimeout(resolve, 600));              // two writes at about the same time have no order for the tool
      await send('POST /paid');
      const bought = await buy, me = await send('GET /me');
      assert.equal(me.body.coins, 20);
      const { diagnoses, prompt, writes, now } = await card(me, 'coins', [me.requestId]);
      assert.deepEqual(writes.map(({ value, site, requestId }) => [value, site, requestId]), [[20, at('set'), bought.requestId], [150, at('add'), daily.requestId]], prompt);
      assert.deepEqual([diagnoses.map(({ kind }) => kind), now], [['lost-update'], { stored: '20' }], prompt);
      assert.deepEqual([diagnoses[0].readBefore.site, diagnoses[0].overwritten.site], [at('coins'), at('add')]);
      assert.match(prompt, /^Source: shop\d+\.users\.coins, id = 1/m);
      assert.match(prompt, /lost write\. \/buy overwrote the 150 written by \/daily/);
    });

    test('a stale screen', async (t) => {
      const { send, click, card, at } = await start(t, library), me = await send('GET /me');
      await new Promise((resolve) => setTimeout(resolve, 400));
      const daily = await click('POST /daily');
      const { diagnoses, now, read } = await card(me, 'coins', [me.requestId, daily.requestId], ({ later }) => later.length);
      assert.deepEqual([diagnoses.map(({ kind, writer }) => [kind, writer.site]), now, read.site], [[['stale', at('add')]], { stored: '150' }, at('me')]);
      const joined = await click('POST /joined'), date = await card(me, 'joined', [me.requestId, daily.requestId, joined.requestId], ({ later }) => later.length);
      assert.deepEqual([date.now, date.diagnoses.map(({ kind }) => kind)], [{ stored: '2026-12-28 09:00:00.000' }, ['stale']]);
    });

    test('a value that somebody else changed', async (t) => {
      const { send, card, sql } = await start(t, library), me = await send('GET /me');
      await sql("update shop.users set coins = 7 where id = 1");
      const { now, writes, later } = await card(me, 'coins', [me.requestId]);
      assert.deepEqual([now.stored, writes, later], ['7', [], []]);
      await sql("delete from shop.users where id = 1");
      assert.deepEqual((await card(me, 'coins', [me.requestId], (found) => 'gone' in found.now)).now, { gone: true });
    });

    test('a row that got its number from the database', async (t) => {
      const { send, click, card, at } = await start(t, library), { body: id, requestId } = await click('POST /order'), orders = await send('GET /orders');
      assert.deepEqual(orders.body, { id, item: 'a cap' });
      const { writes, now } = await card(orders, 'item', [orders.requestId]);
      assert.deepEqual([writes.map(({ value, site, requestId }) => [value, site, requestId]), now], [[['a cap', at('order'), requestId]], { stored: 'a cap' }]);
    });

    test('a key in other letters: a UUID and a word that was read before are surely that row, a word in other letters may be another', async (t) => {
      const { send, card, sql, click } = await start(t, library), id = '3f2b8c1e-9d4a-4c57-8e21-0b6a7d9f1c33';
      for (const key of [id, 'cap']) await sql(`insert into shop.items values ('${key}', 1)`);
      const answers = await Promise.all([id, 'cap'].map((key) => send(`GET /item?${key}`))), ids = answers.map(({ requestId }) => requestId);
      for (const key of [id, 'cap']) ids.push((await click(`POST /item?${key}`)).requestId);
      for (const answer of answers) assert.equal((await card(answer, 'left', ids, ({ later }) => later.length)).later.length, 1);
      ids.push((await click('POST /item?CAP')).requestId);
      const word = await card(answers[1], 'left', ids);
      assert.deepEqual([word.later.length, word.now], [1, { stored: '2' }]);
    });

    if (library === 'drizzle') for (const [route, name] of [['GET /me', 'me'], ['GET /found', 'found']]) test(`a boolean stands on the card as the page shows it: ${route}`, async (t) => {
      const { send, click, card, at } = await start(t, library), me = await send(route);
      assert.equal(me.body.vip, false);
      await new Promise((resolve) => setTimeout(resolve, 400));
      const vip = await click('POST /vip'), { read, now, later } = await card(me, 'vip', [me.requestId, vip.requestId], (found) => found.later.length);
      assert.deepEqual([read.value, read.site, now, later.map(({ value, site }) => [value, site])], [false, at(name), { stored: 'true' }, [[true, at('vip')]]]);
    });

    test('an action that saved nothing: no row, a rule of the database, a transaction that was taken back', async (t) => {
      const { click, send, at } = await start(t, library);
      await send('GET /me');
      const reasonOf = async (line) => {
        const { diagnosis, prompt } = await (await click(line)).last();
        return [diagnosis?.kind, diagnosis?.reason, prompt];
      };
      const [zero, email, taken, debt, back] = [await reasonOf('POST /nobody'), await reasonOf('POST /email'), await reasonOf('POST /taken'), await reasonOf('POST /debt'), await reasonOf('POST /back')];
      assert.deepEqual([zero, email, debt, back].map((one) => one.slice(0, 2)), [['not-saved', 'zero-rows'], ['not-saved', 'error'], ['not-saved', 'rejected'], ['not-saved', 'rolled-back']]);
      assert.equal(taken[0], undefined, '"it is already there" is an ordinary answer');
      assert.ok(zero[2].includes(`${file}:${at('setNobody').line}`), zero[2]);
      assert.match(email[2], /Duplicate entry 'bob@x\.y' for key/);
      assert.ok(email[2].includes(`${file}:${at('email').line}`), email[2]);
      assert.match(debt[2], /Check constraint/);
    });
  });
});
