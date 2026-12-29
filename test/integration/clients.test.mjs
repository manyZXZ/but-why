// Apps that make many clients of Prisma: one for each request, one after every edit in a development server, one for each tenant.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import tls from 'node:tls';
import pg from 'pg';
import { installSets, makeFixture } from '../../scripts/fixture.mjs';
import { startCollector } from '../../dist/collector/server.js';
import { startApp, stopTree, until, watchedEnv } from '../support/app.mjs';
import { cert, key } from '../support/certificate.mjs';
import { startGate } from '../support/gate.mjs';
import { startPostgres } from '../support/postgres.mjs';
import { allowed } from '../support/speed.mjs';

const TENANTS = 8;
const range = (length) => Array.from({ length }, (_, i) => i);
let postgres;

before(() => installSets('next5', 'next6', 'next7'));
/** Every tenant has a database of its own, and as many coins as its number says. */
before(async () => {
  postgres = await startPostgres();
  const schema = await readFile(new URL('../../fixtures/prisma/base/schema.sql', import.meta.url), 'utf8');
  for (const n of range(TENANTS)) {
    // All from one template, so their tables have the same ids.
    await postgres.sql(`create database tenant${n}${n ? ' template tenant0' : ''}`);
    const client = new pg.Client(urlOf(n));
    await client.connect();
    if (!n) await client.query(`${schema}; alter table users add column bonus int not null default 7`);
    await client.query(`update users set coin_balance = ${100 + n}`);
    await client.end();
  }
});
after(() => postgres?.stop());

const urlOf = (n, url = postgres.url) => Object.assign(new URL(url), { pathname: `tenant${n}` }).href;

/** For `NODE_OPTIONS`: the tool's long waits are fifty times shorter, and its two minutes are over when the app is asked for `/later`. */
const SOON = `--import "data:text/javascript,${`
  import timers from 'node:timers';
  import { syncBuiltinESMExports } from 'node:module';
  const { setTimeout } = timers;
  globalThis.later = [];
  globalThis.waited = [];
  timers.setTimeout = (run, ms, ...rest) => ms === 120000 ? setTimeout(() => later.push(run), 0)
    : setTimeout(() => { waited.push(ms); run(...rest); }, ms > 5000 ? ms / 50 : ms);
  syncBuiltinESMExports();`.replaceAll(/\s+/g, '%20')}"`;

/** Another way to this Postgres, open only to those who ask for TLS. */
async function startTls(t) {
  const { hostname, port } = new URL(postgres.url), WANTS_TLS = 80877103;
  const server = net.createServer((client) => client.on('error', () => {}).once('data', (first) => {
    if (first.readInt32BE(4) !== WANTS_TLS) return client.destroy();
    client.write('S');
    const inside = new tls.TLSSocket(client, { isServer: true, key, cert }), behind = net.connect(Number(port), hostname);
    inside.pipe(behind).pipe(inside);
    for (const [one, other] of [[inside, behind], [behind, inside]]) one.on('error', () => {}).on('close', () => other.destroy());
  })).listen(0, '127.0.0.1');
  await new Promise((resolve) => { server.once('listening', resolve); });
  t.after(() => server.close());
  return Object.assign(new URL(postgres.url), { port: String(server.address().port) }).href;
}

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
    async function start(t, addresses = (gate) => [urlOf(0, gate.url)], env = {}) {
      const collector = await startCollector();
      t.after(() => collector.close());
      const gate = await startGate(t, postgres.url);
      const app = await startApp(['node', '--expose-gc', 'clients.mjs'],
        { cwd: folder, env: { ADDRESSES: addresses(gate).join(' '), BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token, PGPORT: '1', ...env } });  // never the user's own Postgres
      t.after(() => app.stop());
      const { store } = collector;
      const coins = async (client, asked, ms) => {
        const { requestId, status, body } = await app.get(`/coins?${new URLSearchParams({ client, to: 0, ...asked })}`);
        assert.equal(status, 200, body);
        const read = await until(() => store.reads([requestId]).find(({ value }) => value === Number(body)), `where ${client} has ${body} from`, ms);
        return { shown: Number(body), cell: read.cell, now: () => collector.readNow(read.cell) };
      };
      const call = async (route, asked) => {
        const { status, body } = await app.get(`/${route}?${new URLSearchParams(asked)}`);
        assert.equal(status, 200, body);
        return body;
      };
      /** What the tool says about a value: for each source the tenant and the current value, or why there is none. `silent`: it may say nothing, but then the terminal has told why. */
      const said = async (client, asked, silent = false) => {
        const { requestId, status, body } = await app.get(`/coins?${new URLSearchParams({ client, to: 0, ...asked })}`);
        assert.equal(status, 200, body);
        const sources = () => store.reads([requestId]).filter(({ cell }) => cell.column === 'coin_balance');
        await until(() => sources().length || (silent && app.output.length), `where ${client} has ${body} from`);
        if (silent) await coins('to be sure that all has arrived', { to: 0 });
        return { shown: Number(body), said: await Promise.all(sources().map(async ({ cell }) => {
          const { stored, error } = await collector.readNow(cell);
          return [cell.db.split(':')[0], stored ?? error];
        })) };
      };
      return { app, gate, coins, call, said, store, names: () => [...store.databases.values()].map(({ db }) => db), knows: ({ cell }) => store.known(cell.db).length };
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
      const { app, call, names } = await start(t, () => [1, 2, 3].map((n) => urlOf(n)));
      for (const to of range(3)) {
        await call('point', { way: 'variable', to });
        await call('make', { client: `tenant${to}`, way: 'variable', connect: 1 });
      }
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

    for (const mute of [true, 'questions']) test(`databases that let the tool in and never answer${mute === true ? '' : ' its questions'}: a program that is done ends, however many it has used`, async (t) => {
      const gate = await startGate(t, postgres.url), collector = await startCollector();
      t.after(() => collector.close());
      gate.mute = mute;
      const child = spawn('node', ['finished.mjs'], { cwd: folder, stdio: ['ignore', 'pipe', 'inherit'],
        env: { ...process.env, ...watchedEnv(collector, folder), ADDRESSES: range(TENANTS).map((n) => urlOf(n, gate.url)).join(' ') } });
      t.after(() => stopTree(child));
      let output = '';
      child.stdout.setEncoding('utf8').on('data', (part) => { output += part; });
      await until(() => output, 'its last line');
      await until(() => child.exitCode !== null, 'its end', 9_000);
      assert.match(output, /^done\n\d/);
      assert.ok(Number(output.slice(5)) < 7_000, output);
      assert.ok(gate.most <= 3, `${gate.most} at once`);
    });

    // Beside each connection that is silent the engine of 5 and 6 opens one more when it is asked again after 15 s, and it closes none of them.
    if (version !== 7) test('databases that let the tool in and never answer its questions: after five there are no more, however often the app and the cards ask', async (t) => {
      const { gate, coins, call } = await start(t, (gate) => [0, 1, 2].map((n) => urlOf(n, gate.url)).concat(urlOf(3)), { NODE_OPTIONS: `${watchedEnv({}, folder).NODE_OPTIONS} ${SOON}` });
      const known = await coins('tenant0', { to: 0 });
      await until(() => !gate.open, 'the end of our connections');
      gate.mute = 'questions';
      for (const to of [1, 2]) await call('coins', { client: `tenant${to}`, to });
      await until(() => gate.ours > 2, 'a connection for a catalog');
      const healthy = coins('tenant3', { to: 3 }, 60_000);
      assert.match((await known.now()).error, /did not answer/);
      await until(async () => await call('resting') === '3', 'the end of the questions', allowed(60_000));
      assert.equal((await healthy).cell.db.split(':')[0], 'tenant3');

      const goOn = async (more) => {
        const { ours } = gate;
        for (const n of range(8)) {
          await call('coins', { client: `${more} ${n}`, to: 0 });      // a client for each request
          assert.match((await known.now()).error, /did not answer/);
        }
        assert.ok(gate.ours <= ours + more, `${gate.ours - ours} more connections`);
      };
      await goOn(0);
      await call('later');
      await goOn(3);                                         // one more try for each database
      gate.answer();
      await call('later');
      assert.deepEqual(await known.now(), { stored: '100' });
      await until(() => !gate.open, 'the end of our connections');
    });

    if (version !== 7) test('a database that is silent from the start of the app and wakes up while the tool rests: its values have a source, without a new connection of the app', async (t) => {
      const { gate, coins, call } = await start(t, (gate) => [urlOf(0, gate.url)], { NODE_OPTIONS: `${watchedEnv({}, folder).NODE_OPTIONS} ${SOON}` });
      gate.mute = 'questions';
      await call('coins', { client: 'one', to: 0 });
      await until(async () => await call('resting') === '1', 'the end of the questions', allowed(60_000));
      await until(async () => JSON.parse(await call('waited')).includes(40_000), 'the wait before the fifth attempt');
      gate.answer();
      await call('later');
      assert.deepEqual(await (await coins('one')).now(), { stored: '100' });
    });

    // The engine of 5 and 6 cannot let go of a connection that owes an answer, also when it says that it has disconnected.
    test('databases that let the tool in and never answer its questions: three connections at first, and all are explained when they answer', async (t) => {
      const { gate, coins } = await start(t, (gate) => range(TENANTS).map((n) => urlOf(n, gate.url)));
      const read = (to) => coins(`tenant${to}`, { to }, 60_000);
      const known = await read(0);
      assert.deepEqual(await known.now(), { stored: '100' });
      await until(() => !gate.open, 'the end of our connections');
      gate.mute = 'questions';
      const others = range(TENANTS - 1).map((n) => read(n + 1).catch((error) => error));
      for (const _ of range(4)) assert.match((await known.now()).error, /did not answer/);
      assert.ok(gate.most <= 3, `${gate.most} at once`);
      gate.answer();
      const all = await Promise.all(others);
      assert.deepEqual(all.map((one) => one.cell?.db.split(':')[0] ?? one), range(TENANTS - 1).map((n) => `tenant${n + 1}`));
      await until(() => !gate.open, 'the end of our connections, also where nobody has asked again');
      assert.deepEqual(await Promise.all([known, ...all].map(({ now }) => now())), range(TENANTS).map((n) => ({ stored: String(100 + n) })));
      assert.ok(gate.most <= 3, `${gate.most} at once`);
      await until(() => !gate.open, 'the end of our connections');
    });

    test('databases that let the tool in and never answer: another one is explained when they had their time, and they are too when they answer again', async (t) => {
      const other = await startGate(t, postgres.url);
      const { gate, coins, call } = await start(t, (gate) => [0, 1, 2, 3].map((n) => urlOf(n, gate.url)).concat(urlOf(4, other.url)));
      const tenant = async (to) => (await coins(`tenant${to}`, { to })).cell.db.split(':')[0];
      const use = (to) => call('coins', { client: `tenant${to}`, to });
      let before;
      other.came = () => { before ??= gate.ours; };
      gate.mute = true;
      for (const to of [0, 1]) await use(to);
      await until(() => gate.ours === 2, 'both connections for catalogs');
      // A database asks for its turn when the app has an answer from it. Asked at the same moment, any of the three can be the first.
      for (const to of [4, 2, 3]) await use(to);
      assert.equal(await tenant(4), 'tenant4');
      assert.ok(before <= 3, `${before - 2} of those that asked later had their turn before`);                      // one of them gets the other place at the same moment
      gate.mute = false;
      assert.deepEqual(await Promise.all(range(4).map(tenant)), range(4).map((n) => `tenant${n}`));
    });

    for (const way of version === 7 ? ['settings', 'variables'] : ['variable']) {
      for (const connect of [false, true]) test(`the address of all clients changes (${way}): one that is connected is read where it is, one that comes back${connect ? ' with $connect' : ''} where it goes then`, async (t) => {
        const { call, said, gate } = await start(t, (gate) => [urlOf(1, gate.url), urlOf(2, gate.url)]);
        await call('point', { way, to: 0 });
        await call('make', { client: 'one', way });
        assert.deepEqual(await said('one'), { shown: 101, said: [['tenant1', '101']] });
        await call('point', { way, to: 1 });
        await until(() => !gate.open, 'the end of our connection');
        assert.deepEqual(await said('one'), { shown: 101, said: [['tenant1', '101']] });
        await call('end', { client: 'one' });
        if (connect) await call('connect', { client: 'one' });
        // The engine of 5 stays, and with it the address.
        assert.deepEqual(await said('one'), version === 5 ? { shown: 101, said: [['tenant1', '101']] } : { shown: 102, said: [['tenant2', '102']] });
      });

      if (version === 7) for (const [order, asked] of [[['one', 'two'], {}], [['two', 'one'], { raw: 1 }]]) test(`connected before the address changes (${way}), ${order[0]} is used first: no value of the other tenant`, async (t) => {
        const { call, said } = await start(t, () => [urlOf(1), urlOf(2)]);
        for (const [to, client] of ['one', 'two'].entries()) {
          await call('point', { way, to });
          await call('make', { client, way, connect: 1 });
        }
        for (const client of [...order, ...order]) {
          const { shown, said: sources } = await said(client, asked, true);
          for (const [tenant, now] of sources) assert.deepEqual([tenant, now], [`tenant${shown - 100}`, String(shown)]);
        }
      });
    }

    if (version === 7) test('the variables of `pg` change where `pg` is not watched: a client is read where it is', async (t) => {
      const { NODE_OPTIONS } = watchedEnv({}, folder);
      const { call, said, gate } = await start(t, (gate) => [urlOf(1, gate.url), urlOf(2, gate.url)],
        { NODE_OPTIONS: `${NODE_OPTIONS} --import "data:text/javascript,__BUT_WHY__.pgClient=__BUT_WHY__.pgPool=()=>{};"` });
      await call('point', { way: 'variables', to: 0 });
      await call('make', { client: 'one', way: 'variables' });
      assert.deepEqual(await said('one'), { shown: 101, said: [['tenant1', '101']] });
      await call('point', { way: 'variables', to: 1 });
      await until(() => !gate.open, 'the end of our connection');
      assert.deepEqual(await said('one'), { shown: 101, said: [['tenant1', '101']] });
    });

    if (version === 7) test('what stands only in the address, as the wish for TLS, holds for our connection too', async (t) => {
      const url = await startTls(t);
      const { said } = await start(t, () => [`${urlOf(1, url)}?sslmode=no-verify`]);
      assert.deepEqual(await said('one'), { shown: 101, said: [['tenant1', '101']] });
    });

    if (version === 7) test('the same SQL of several tenants in batches of one moment: every row belongs to its request and its database', async (t) => {
      const { app, coins, store } = await start(t, () => range(TENANTS).map((n) => urlOf(n)));
      await Promise.all(range(TENANTS).map((to) => coins(`tenant${to}`, { to })));
      for (const round of range(5)) {
        const asked = await Promise.all(range(TENANTS * 2).map(async (i) => ({ n: i % TENANTS, ...await app.get(`/coins?client=tenant${i % TENANTS}&raw=1`) })));
        const sources = ({ requestId }) => store.reads([requestId]).filter(({ cell }) => cell.column === 'coin_balance').map(({ cell, value }) => [cell.db.split(':')[0], value]);
        await until(() => asked.flatMap(sources).length === asked.length, `the rows of round ${round}`);
        for (const one of asked) for (const source of sources(one)) assert.deepEqual(source, [`tenant${one.n}`, 100 + one.n]);
      }
    });

    if (version === 7) test('a class of the app around the adapter: silent if it connects in its own way, read at its settings if not', async (t) => {
      const { app, said, names } = await start(t, () => [urlOf(1), urlOf(2)]);
      assert.deepEqual(await said('plain'), { shown: 101, said: [['tenant1', '101']] });
      assert.deepEqual(await said('with the same settings', { really: 1 }, true), { shown: 102, said: [] });
      assert.match(app.output.join(''), /^but-why: [^\n]+ connects\)\n$/);
      assert.deepEqual(await said('by its number', { numbered: 1 }), { shown: 102, said: [['tenant2', '102']] });
      assert.equal(names().length, 3);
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
