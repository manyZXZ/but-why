// The questions of the tool over a connection of its own, made by the postgres.js of the app, and the card that comes of all of it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { TLSSocket } from 'node:tls';
import { after, before, describe, test } from 'node:test';
import { startCollector as startRealCollector } from '../dist/collector/server.js';
import { systemTexts } from '../dist/shared/text.js';
import { startApp, until, watchedEnv } from './support/app.mjs';
import { cert, key } from './support/certificate.mjs';
import { startCollector } from './support/collector.mjs';
import { startGate } from './support/gate.mjs';
import { shownAs } from './support/history.mjs';
import { freePort, startPostgres } from './support/postgres.mjs';
import { allowed } from './support/speed.mjs';

const fixture = 'test/fixtures/reader/postgres-js.mjs';
let server, databases = 0;

before(async () => { server = await startPostgres(); });
after(() => server?.stop());

async function database(sql = '') {
  const name = `shop${++databases}`;
  await server.sql(`create database ${name}`);
  const url = Object.assign(new URL(server.url), { pathname: name }).href;
  await run(url, `create table users (id text primary key, coins int not null); insert into users values ('u1', 50); ${sql}`);
  return { name, url, ours: async () => (await server.sql(`select pid from pg_stat_activity where datname = $1 and application_name = 'but-why'`, [name])).rows };
}

async function run(url, text) {
  const { default: postgres } = await import('postgres');
  const sql = postgres(url, { max: 1, onnotice() {} });
  await sql.unsafe(text);
  await sql.end();
}

/** In front of a Postgres without TLS: a proxy that has it, as a hosted database does. */
async function startTls(t, url) {
  const { hostname, port } = new URL(url);
  const proxy = net.createServer((client) => {
    client.on('error', () => {}).once('data', () => {
      client.write('S');
      const secure = new TLSSocket(client, { isServer: true, key, cert }).on('error', () => {});
      const behind = net.connect(Number(port), hostname).on('error', () => {});
      secure.pipe(behind).pipe(secure);
    });
  }).listen(0, 'localhost');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  return Object.assign(new URL(url), { port: String(proxy.address().port) }).href;
}

/** As PGlite: the one thing it says that Postgres never does is that the session belongs to nobody. */
async function startLikePglite(t, url) {
  const { hostname, port } = new URL(url), opened = [];
  const status = (value) => {
    const text = `session_authorization\0${value}\0`, message = Buffer.alloc(5 + text.length);
    message.write('S');
    message.writeInt32BE(4 + text.length, 1);
    message.write(text, 5);
    return message;
  };
  const proxy = net.createServer((client) => {
    opened.push(client.on('error', () => {}));
    const behind = net.connect(Number(port), hostname).on('error', () => {}).on('data', (part) => {
      const at = part.indexOf(status('postgres'));
      client.write(at < 0 ? part : Buffer.concat([part.subarray(0, at), status(''), part.subarray(at + status('postgres').length)]));
    });
    client.pipe(behind).on('close', () => client.destroy());
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  return { opened, url: Object.assign(new URL(url), { port: String(proxy.address().port) }).href };
}

for (const LIBRARY of ['postgres', 'postgres-3']) describe(LIBRARY, { concurrency: 4 }, () => {
  async function start(t, url, env = {}) {
    const collector = await startCollector(t);
    const app = await startApp([process.execPath, fixture], { env: { DATABASE_URL: url, LIBRARY, BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token, ...env } });
    t.after(() => app.stop());
    const catalogs = () => collector.events.filter((event) => event.t === 'catalog');
    return { ...app, collector, catalogs, catalog: () => until(() => catalogs()[0], 'the catalog'), json: async (address) => JSON.parse((await app.get(address)).body),
      read: async (cell) => {
        const ask = () => collector.ask({ do: 'read', db: catalogs()[0].db, cell: { schema: 'public', table: 'users', key: { id: 'u1' }, column: 'coins', ...cell } });
        const answer = await ask();
        return process.env.CI && answer.error?.code === 'late' ? ask() : answer;       // a new connection can take those machines longer than the tool waits
      } };
  }

  test('a card says who wrote the value, and names a lost write, a write that was not saved and a stale screen', async (t) => {
    const { url } = await database(), collector = await startRealCollector();
    t.after(() => collector.close());
    const app = await startApp([process.execPath, fixture], { env: { DATABASE_URL: url, LIBRARY, BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token } });
    t.after(() => app.stop());
    const ask = async (name, body) => {
      const answer = await fetch(`${collector.url}/api/${name}`, { method: 'POST', headers: { authorization: `Bearer ${collector.token}` }, body: JSON.stringify(body) });
      const text = await answer.text();
      return text && JSON.parse(text);
    };
    const cardOf = async ({ requestId, body }) => {
      const evidence = [{ from: 'json', requestId, key: 'coins', siblings: { id: 'u1' }, distance: 99, row: 'none', passed: false, asProp: false }];
      const question = { requestIds: [requestId], shown: shownAs(String(JSON.parse(body).coins), { evidence }), label: null, page: '/', lang: 'en' };
      return until(async () => {
        const card = await ask('card', question);
        // The page's questions go through the app, which sends what it saw first. This one does not: the read may still be on its way.
        return card.source?.read?.requestId === requestId && card.writes?.length && card.now ? card : null;
      }, `the writer of ${body}`);
    };
    const line = app.lineOf, written = (writes) => writes.map(({ stored, site }) => [stored, site.line]), kinds = ({ diagnoses }) => diagnoses.map(({ kind }) => kind);

    // Both read 50 before one of them writes.
    const added = await Promise.all([app.get('/add?n=1'), app.get('/add?n=2')]);
    const last = await app.get('/read'), { coins } = JSON.parse(last.body);
    const lost = await cardOf(last);
    assert.deepEqual([kinds(lost), lost.now, lost.read.site.line, written(lost.writes)], [['lost-update'], { stored: String(coins) }, line('read'), [[String(coins), line('add')], [String(103 - coins), line('add')]]]);
    assert.ok(added.every(({ status }) => status === 200));

    await app.get('/set?n=60');
    const stale = await cardOf(last);
    assert.deepEqual([kinds(stale), stale.now, written(stale.later)], [['stale'], { stored: '60' }, [['60', line('set')]]]);

    // A click whose write is taken back.
    const { requestId } = await app.get('/fail?n=77', { method: 'POST' });
    await ask('page', [{ t: 'initiator', tab: 'tab', requestId, clickId: 'c1', label: 'Save' }]);
    const action = await until(async () => {
      const card = await ask('last', { tab: 'tab', page: '/', lang: 'en' });
      return card?.diagnosis ? card : null;                  // that the write was taken back may still be on its way
    }, 'the card of the click');
    assert.deepEqual([action.diagnosis.kind, action.diagnosis.reason, action.request.rolledBack.line], ['not-saved', 'rolled-back', line('fail')]);

    // `pg` and postgres.js in one app, on one database: one name and one history.
    await app.get('/set-by-pg?n=61');
    const both = await cardOf(await app.get('/read'));
    assert.deepEqual([written(both.writes).slice(0, 2), both.now], [[['61', line('set by pg')], ['60', line('set')]], { stored: '61' }]);
    assert.equal(collector.store.databases.size, 1);
    assert.deepEqual(app.output, []);
  });

  test('reads the committed value while the app is inside a transaction, and nothing of the reader is told', async (t) => {
    const app = await start(t, (await database()).url);
    const held = app.get('/hold');
    await app.catalog();
    assert.deepEqual(await app.read(), { value: '50' });
    await app.get('/release');
    await held;
    await until(() => app.collector.events.some(({ t: type }) => type === 'tx'), 'the end of the transaction');
    assert.deepEqual(await app.read(), { value: '999' });
    assert.deepEqual(app.collector.events.filter(({ t: type }) => type === 'sql').map(({ text }) => text.split(' ')[0]), ['update']);
  });

  for (const WAY of ['url', 'localhost', 'password function', 'second host', 'tls', 'socket function', 'socket promise', 'own types']) test(`has a reader however the app reaches its database: ${WAY}`, async (t) => {
    const { url } = await database(), WRONG_PORT = String(await freePort());
    const app = await start(t, WAY === 'tls' ? await startTls(t, url) : url, { WAY, WRONG_PORT });
    assert.equal((await app.get('/read')).status, 200);
    const { searchPath, columns } = await app.catalog();
    assert.deepEqual([searchPath, columns.map(({ column, primaryKey }) => [column, primaryKey])], [['public'], [['id', true], ['coins', false]]]);
    for (let i = 0; i < 2; i++) assert.deepEqual(await app.read(), { value: '50' });
    assert.equal((await app.get('/read')).status, 200);
    assert.deepEqual(app.output, []);
  });

  test('the only socket of the app stays its own, and the terminal says that nothing can be shown', async (t) => {
    const app = await start(t, (await database()).url, { WAY: 'one socket', WRONG_PORT: String(await freePort()) });
    assert.deepEqual(await app.json('/read'), { id: 'u1', coins: 50 });
    await until(() => app.output.length, 'the line in the terminal');
    const { nothing, oneSocket } = systemTexts().tool;
    assert.deepEqual(app.output, [`but-why: ${nothing(oneSocket)}\n`]);
    assert.deepEqual(await app.json('/set?n=11'), { id: 'u1', coins: 11 });
    assert.deepEqual([await app.json('/calls'), app.catalogs()], [['called', 'called'], []]);
  });

  test('PGlite is not asked: it has one session for everybody', async (t) => {
    const { opened, url } = await startLikePglite(t, (await database()).url);
    const app = await start(t, url);
    assert.deepEqual(await app.json('/read'), { id: 'u1', coins: 50 });
    await until(() => app.output.length, 'the line in the terminal');
    assert.deepEqual(app.output, [`but-why: ${systemTexts().tool.nothing(systemTexts().tool.pglite)}\n`]);
    assert.deepEqual([app.catalogs(), opened.length], [[], 1]);
  });

  test('its questions only read and have a time limit', async (t) => {
    // The two casts do what a function of the database may do when somebody reads.
    const db = await database(`create table noted (n int); create type writer as (n int); create type sleeper as (n int);
      create function writes(writer) returns text language plpgsql as $$ begin insert into noted values (1); return 'written'; end $$;
      create function waits(sleeper) returns text language plpgsql as $$ begin perform pg_sleep(20); return 'late'; end $$;
      create cast (writer as text) with function writes(writer); create cast (sleeper as text) with function waits(sleeper);
      create table tricks (id text primary key, one writer, two sleeper); insert into tricks values ('u1', row(1), row(1))`), app = await start(t, db.url);
    await app.get('/read');
    await app.catalog();
    assert.equal((await app.read({ table: 'tricks', column: 'one' })).error.code, '25006');
    // The tool and Postgres stop at the same time. Whoever is first, nothing goes on in the database.
    const begin = performance.now();
    assert.match((await app.read({ table: 'tricks', column: 'two' })).error.code, /^(?:late|57014)$/);
    await until(async () => !(await db.ours()).length, 'the end of the question in the database', allowed(4_000));
    assert.ok(performance.now() - begin < allowed(6_000));
    assert.deepEqual(await app.read(), { value: '50' });
  });

  test('its connection says goodbye, closes soon, and one that is cut harms nobody', async (t) => {
    const db = await database(), gate = await startGate(t, db.url), app = await start(t, gate.url);
    await app.get('/read');
    await app.catalog();
    for (let i = 0; i < 2; i++) {
      await until(async () => !(await db.ours()).length, 'the end of the connection', allowed(4_000));
      assert.deepEqual(await app.read(), { value: '50' });
    }
    await until(() => !gate.open, 'the end of the connection');
    assert.deepEqual([gate.cut, gate.most], [0, 1]);

    assert.deepEqual(await app.read(), { value: '50' });
    await server.sql(`select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and application_name = 'but-why'`, [db.name]);
    await until(async () => !(await db.ours()).length, 'the end of the connection');
    assert.equal((await app.get('/read')).status, 200);
    assert.deepEqual(await app.read(), { value: '50' });
    assert.deepEqual(app.output, []);
  });

  test('a kept connection that ends just as a question goes out: the question goes over a new one', async (t) => {
    const db = await database(), gate = await startGate(t, db.url), app = await start(t, gate.url);
    await app.get('/read');
    await app.catalog();
    assert.deepEqual(await app.read(), { value: '50' });
    const before = gate.ours;
    gate.drops = true;
    assert.deepEqual(await app.read(), { value: '50' });
    assert.deepEqual([gate.drops, gate.ours], [false, before + 1]);
    assert.deepEqual(app.output, []);
  });

  // `localhost` has two addresses, and the first one may lead nowhere.
  for (const host of ['127.0.0.1', 'localhost']) test(`a database that never answers the tool does not hold up the app, nor the end of a script: ${host}`, async (t) => {
    const db = await database(), gate = await startGate(t, db.url), collector = await startCollector(t);
    gate.mute = true;
    const script = `const { default: postgres } = await import('./test/fixtures/postgres-js.mjs');
      const sql = postgres(process.env.DATABASE_URL, { max: 1 });
      const [{ coins }] = await sql\`select coins from users\`;
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      await sql.end();
      process.stdout.write(String(coins));`;
    let told;
    const child = execFile(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...watchedEnv(collector, process.cwd()), DATABASE_URL: gate.url.replace('127.0.0.1', host), LIBRARY } });
    child.stdout.on('data', (part) => { told = { part, at: performance.now() }; });
    assert.deepEqual(await once(child, 'exit'), [0, null]);
    assert.equal(told.part, '50');
    assert.ok(performance.now() - told.at < allowed(1_500), `${performance.now() - told.at} ms`);
    assert.equal(gate.ours, 1, 'the tool did ask');
  });
});
