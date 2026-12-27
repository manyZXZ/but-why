// Apps that make many clients of Prisma: one for each request, one after every edit in a development server, one for each tenant.
import assert from 'node:assert/strict';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { makeFixture } from '../../scripts/fixture.mjs';
import { startCollector } from '../../dist/collector/server.js';
import { startApp, until } from '../support/app.mjs';
import { startGate } from '../support/gate.mjs';
import { startPostgres } from '../support/postgres.mjs';

const TENANTS = 8;
const range = (length) => Array.from({ length }, (_, i) => i);
let postgres;

/** Every tenant has a database of its own, and as many coins as its number says. */
before(async () => {
  postgres = await startPostgres();
  const schema = await readFile(new URL('../../fixtures/prisma/base/schema.sql', import.meta.url), 'utf8');
  for (const n of range(TENANTS)) {
    await postgres.sql(`create database tenant${n}`);
    const client = new pg.Client(urlOf(n));
    await client.connect();
    await client.query(`${schema}; update users set coin_balance = ${100 + n}; alter table users add column bonus int not null default 7`);
    await client.end();
  }
});
after(() => postgres?.stop());

const urlOf = (n, url = postgres.url) => Object.assign(new URL(url), { pathname: `tenant${n}` }).href;

describe('many clients', { concurrency: 3 }, () => {
  for (const version of [5, 6, 7]) describe(`of Prisma ${version}`, { concurrency: 1 }, () => {
    let folder;

    before(async () => {
      folder = await makeFixture(`prisma/${version}`, `next${version}`);
      // A second client whose models call another column `coins`.
      const [usual, other] = ['prisma', 'other'].map((name) => path.join(folder, 'generated', name));
      await cp(usual, other, { recursive: true });
      for (const file of ['index.js', 'schema.prisma']) {
        const text = await readFile(path.join(other, file), 'utf8');
        await writeFile(path.join(other, file), text.replaceAll('coin_balance', 'bonus'));
      }
    });
    after(() => rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

    /** The app with the real collector. All its connections go through a gate that counts those of the tool. */
    async function start(t, addresses = (gate) => [urlOf(0, gate.url)]) {
      const collector = await startCollector();
      t.after(() => collector.close());
      const gate = await startGate(t, postgres.url);
      const app = await startApp(['node', '--expose-gc', 'clients.mjs'],
        { cwd: folder, env: { ADDRESSES: addresses(gate).join(' '), BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token } });
      t.after(() => app.stop());
      const { store } = collector;
      const coins = async (client, asked) => {
        const { requestId, status, body } = await app.get(`/coins?${new URLSearchParams({ client, to: 0, ...asked })}`);
        assert.equal(status, 200, body);
        const read = await until(() => store.reads([requestId]).find(({ value }) => value === Number(body)), `where ${client} has ${body} from`);
        return { shown: Number(body), cell: read.cell, now: () => collector.readNow(read.cell) };
      };
      return { app, gate, coins, names: () => [...store.databases.values()].map(({ db }) => db), knows: ({ cell }) => store.known(cell.db).length };
    }

    test('one address and the same models: one name, and a card opens one connection', async (t) => {
      const { coins, names, gate } = await start(t);
      const [first] = await Promise.all(range(12).map((n) => coins(`client${n}`)));
      assert.deepEqual(await first.now(), { stored: '100' });
      assert.equal(names().length, 1);
      assert.ok(gate.most <= 2, `${gate.most} at once`);       // the one of the catalog may still say goodbye
    });

    test('another address or other models: a name of its own, and every value is explained and read where it is', async (t) => {
      const { app, coins, names } = await start(t, () => [urlOf(1), urlOf(2)]);
      const asked = [];
      for (const round of [1, 2]) for (const [name, more] of [['one', { to: 0 }], ['two', { to: 1 }], ['other models', { to: 0, other: 1 }]]) asked.push(await coins(`${name}, ${round}`, more));
      assert.deepEqual(asked.map(({ shown, cell }) => [shown, cell.column, cell.db.split(':')[0]]).slice(3),
        [[101, 'coin_balance', 'tenant1'], [102, 'coin_balance', 'tenant2'], [7, 'bonus', 'tenant1']]);
      assert.deepEqual(await Promise.all(asked.map(({ now }) => now())), [101, 102, 7, 101, 102, 7].map((coins) => ({ stored: String(coins) })));
      assert.equal(names().length, 3);
      if (version === 7) return;
      // Without an address, `pg` would go to the usual port, where the user may have a database.
      for (const client of ['lost', 'lost too']) assert.equal((await app.get(`/coins?client=${client}`)).status, 500);
      await until(() => names().length === 5, 'a name for each client whose address is not known');
    });

    if (version < 7) test('a variable that has another address by the time of the first query: nobody knows where these clients go, so none share a name', async (t) => {
      const { app, names } = await start(t, () => [1, 2, 3].map((n) => urlOf(n)));
      for (const to of range(3)) assert.equal((await app.get(`/make?client=tenant${to}&to=${to}`)).status, 200);
      const shown = [];
      for (const to of range(3)) shown.push((await app.get(`/coins?client=tenant${to}`)).body);
      assert.deepEqual(shown, ['101', '102', '103']);
      await until(() => names().length === 3, 'a name for each of them');
    });

    test('a client for each request, disconnected after it: still one name, and the card reads the current value', async (t) => {
      const { coins, names } = await start(t);
      let last;
      for (const n of range(8)) last = await coins(`request${n}`, { end: 1 });
      assert.deepEqual(await last.now(), { stored: '100' });
      assert.equal(names().length, 1);
    });

    test('a database for each tenant: a few connections at once; the last ones that ended can be asked, and one that comes back', async (t) => {
      const { app, coins, names, knows, gate } = await start(t, (gate) => range(TENANTS).map((n) => urlOf(n, gate.url)));
      const asked = await Promise.all(range(TENANTS).map((to) => coins(`tenant${to}`, { to })));
      const values = async () => (await Promise.all(asked.map(({ now }) => now()))).map(({ stored, error }) => stored ?? error);
      const all = range(TENANTS).map((n) => String(100 + n));
      assert.deepEqual(await values(), all);
      assert.ok(gate.most <= 3, `${gate.most} at once`);

      for (const n of range(TENANTS)) await app.get(`/end?client=tenant${n}`);
      await until(() => !knows(asked[2]), 'the end of the third name');
      assert.deepEqual(await values(), all.map((value, n) => (n < 3 ? 'not connected' : value)));
      // The fourth is used again and stays as long as its client. The first is used once more and takes a place that is free now.
      await coins('tenant3');
      await coins('tenant0', { to: 0, end: 1 });
      await until(() => knows(asked[0]), 'the first name again');
      assert.deepEqual(await values(), all.map((value, n) => (n === 1 || n === 2 ? 'not connected' : value)));
      assert.equal(names().length, TENANTS);
    });

    test('clients that the app forgets without a word', async (t) => {
      const { app, coins, knows } = await start(t, (gate) => range(TENANTS).map((n) => urlOf(n, gate.url)));
      const asked = [];
      for (const to of range(TENANTS)) asked.push(await coins(`tenant${to}`, { to }));
      await app.get('/forget');
      await until(() => asked.filter(knows).length === 5, 'the end of three names');
    });

    if (version === 7) test('sockets from a function: its settings do not tell where a client goes', async (t) => {
      const { coins, names } = await start(t);
      const ports = await Promise.all([1, 2].map(async (n) => (await startGate(t, postgres.url, `tenant${n}`)).port));
      const asked = [];
      for (const [i, port] of ports.entries()) asked.push(await coins(`client${i}`, { port }));
      assert.deepEqual(asked.map(({ shown }) => shown), [101, 102]);
      assert.deepEqual(await Promise.all(asked.map(({ now }) => now())), [{ stored: '101' }, { stored: '102' }]);
      assert.equal(names().length, 2);
    });

    if (version === 7) test('settings that say nothing about the address: a function for the password, the size of the pool, a name for each request', async (t) => {
      const { coins, names } = await start(t);
      const [first] = await Promise.all(range(4).map((n) => coins(`client${n}`, { parts: n + 1 })));
      assert.deepEqual(await first.now(), { stored: '100' });
      assert.equal(names().length, 1);
    });
  });
});
