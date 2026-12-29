import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { parse } from 'pg-connection-string';
import { startCollector as startRealCollector } from '../dist/collector/server.js';
import { askPg, readCell, readWithPg, watchConnection } from '../dist/preload/reader.js';
import { systemTexts } from '../dist/shared/text.js';
import { startApp, stopTree, until, watchedEnv } from './support/app.mjs';
import { startCollector } from './support/collector.mjs';
import { startGate } from './support/gate.mjs';
import { shownAs } from './support/history.mjs';
import { FAST_CLOCK, startPooler, waitsUntil } from './support/pooler.mjs';
import { freePort, startPostgres } from './support/postgres.mjs';
import { allowed } from './support/speed.mjs';

watchConnection(pg.Connection);                              // for the clients in this file; in an app the tool does it when `pg` loads

let postgres;
let databases = 0;

before(async () => { postgres = await startPostgres(); });
after(() => postgres?.stop());

/** A database of its own, so that the tests can run side by side. */
async function database(t, sql = '') {
  const name = `shop${++databases}`;
  await postgres.sql(`create database ${name}`);
  const url = Object.assign(new URL(postgres.url), { pathname: name }).href;
  const client = new pg.Client(url);
  await client.connect();
  t.after(() => client.end());
  await client.query(`create table users (id text primary key, coins int not null); insert into users values ('u1', 50); ${sql}`);
  const ours = async () => (await client.query(`select pid from pg_stat_activity where datname = $1 and application_name = 'but-why'`, [name])).rows;
  return { name, url, ours, sql: async (text, params) => (await client.query(text, params)).rows };
}

async function start(t, url, env = {}) {
  const collector = await startCollector(t);
  const app = await startApp(['node', 'test/fixtures/reader/app.mjs'],
    { env: { DATABASE_URL: url, BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token, ...env } });
  t.after(() => app.stop());
  const catalogs = () => collector.events.filter((event) => event.t === 'catalog');
  return { ...app, collector, catalogs, catalog: () => until(() => catalogs()[0], 'the catalog', allowed(60_000)),     // on a busy machine the tool may have to try again, each time later
    read: async (cell) => collector.ask({ do: 'read', db: catalogs()[0].db, cell: { schema: 'public', table: 'users', key: { id: 'u1' }, column: 'coins', ...cell } }) };
}

/** An app behind connectors. The place in its settings exists and answers too, with other values. */
async function startBehind(t, collector, instances, way = 'connector') {
  const { hostname, username, password } = new URL(postgres.url);
  const usual = await startGate(t, postgres.url, (await database(t, 'update users set coins = 999')).name);
  const file = 'test/fixtures/reader/connector.mjs';
  const app = await startApp(['node', file], { env: { BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token, WAY: way, INSTANCES: instances.map(({ port }) => port).join(' '),
    PGHOST: hostname, PGPORT: String(usual.port), PGUSER: username, PGPASSWORD: password, PGDATABASE: 'postgres' } });
  t.after(() => app.stop());
  return { ...app, usual, place: `${hostname}:${usual.port}`, writer: (name) => app.site(file, `WRITE:${name}`), json: async (address) => JSON.parse((await app.get(address)).body) };
}

/** A socket that is on its way already, as a connector gives one to `pg`. */
function connected(port) {
  const socket = net.connect(port, '127.0.0.1');
  socket.connect = () => socket;
  return socket;
}

/** The same as a stream of its own kind, with no more than `pg` needs. */
function tunnel(port) {
  const socket = net.connect(port, '127.0.0.1').on('error', () => {});
  const stream = Duplex.from({ readable: socket, writable: socket });
  socket.once('connect', () => stream.emit('connect'));
  return Object.assign(stream, { connect() {}, setNoDelay() {} });
}

/** What the tool writes when the app and the database were too slow for it. */
const TOO_SLOW = /^(?:but-why: [^\n]*(?:timeout|did not answer)[^\n]*\n)?$/;

describe('the reader', { concurrency: 4 }, () => {
  test('reads the committed value while the app holds its only connection in a transaction', async (t) => {
    const app = await start(t, (await database(t)).url);
    assert.equal((await app.get('/hold')).status, 200);
    await app.catalog();
    const begin = performance.now();
    assert.deepEqual(await app.read({}), { value: '50' });
    assert.ok(performance.now() - begin < allowed(2_000));
    assert.equal((await app.get('/coins')).body, '999');
    await app.get('/release');

    await until(() => app.collector.events.some((event) => event.t === 'tx' && event.state === 'rollback'), 'the end of the transaction');
    assert.deepEqual(app.collector.events.filter((event) => event.t === 'sql' || event.t === 'tx').map((event) => event.state ?? event.text.split(' ')[0]),
      ['update', 'select', 'rollback']);                                            // nothing of the reader
  });

  test('tells the catalog, again when asked', async (t) => {
    const db = await database(t, `create type kind as enum ('a'); create domain cents as numeric(10,2); create schema shop;
      create table shop.items (b int, a uuid, kind kind not null, price cents, seen timestamp(0), twice int generated always as (b * 2) stored,
        label text generated always as (b || ' ' || (price * b)) stored, one int generated always as (1) stored, primary key (a, b));
      create view shop.dear as select price from shop.items; create materialized view shop.cheap as select price from shop.items;
      create function same() returns trigger language plpgsql as $$ begin return new; end $$;
      create trigger t instead of update on shop.dear for each row execute function same();
      create trigger t before update on shop.items for each row execute function same();
      create table quiet (id text primary key references users); create trigger t1 after insert on quiet for each row execute function same();
      create trigger t2 before insert on quiet for each statement execute function same();
      create trigger t3 before insert on quiet for each row execute function same(); alter table quiet disable trigger t3;
      create table kept (id int); create trigger t before delete on kept for each row execute function same();
      create table days (day int) partition by range (day); create table day1 partition of days for values from (1) to (2); create table day2 partition of days for values from (2) to (3);
      create trigger t1 before update on days for each row execute function same(); create trigger t2 before insert on day2 for each row execute function same()`);
    const app = await start(t, `${db.url}?options=-c%20search_path%3Dshop%2Cpublic`);
    await app.get('/coins');
    const { columns, ...catalog } = await app.catalog();
    const [{ identity }] = await db.sql(`select current_database() || ':' || oid || ':' || extract(epoch from pg_postmaster_start_time()) as identity
      from pg_database where datname = current_database()`);
    assert.deepEqual(catalog, { t: 'catalog', db: catalog.db, identity, name: db.name, searchPath: ['shop', 'public'], timeZone: null });
    const [{ oid }] = await db.sql(`select 'shop.items'::regclass::oid::int as oid`);
    const cents = (10 << 16) + 2 + 4;
    assert.deepEqual(columns.filter((column) => column.tableId === oid), [['b', 'int4', true, -1], ['a', 'uuid', true, -1], ['kind', 'enum', false, -1], ['price', 'numeric', false, cents],
      ['seen', 'timestamp', false, 0], ['twice', 'int4', false, -1, ['b']], ['label', 'text', false, -1, ['b', 'price']], ['one', 'int4', false, -1, []]]
        .map(([column, type, primaryKey, modifier, generated = null], i) =>
      ({ tableId: oid, schema: 'shop', table: 'items', columnId: i + 1, column, type, primaryKey, modifier, generated, view: false, triggered: 16 })));
    const tables = new Map(columns.map(({ schema, table, view, triggered }) => [`${schema}.${table}`, { view, triggered }]));
    // 4 is insert, 8 delete, 16 update.
    const view = { view: true, triggered: 0 }, table = (triggered) => ({ view: false, triggered });
    assert.deepEqual(Object.fromEntries(tables), { 'public.users': table(0), 'public.quiet': table(0), 'public.kept': table(8), 'public.days': table(20), 'public.day1': table(16),
      'public.day2': table(20), 'shop.items': table(16), 'shop.dear': view, 'shop.cheap': view });

    await db.sql('alter table users add column nick text');
    assert.deepEqual(await app.collector.ask({ do: 'catalog', db: catalog.db }), { done: true });
    assert.ok(app.catalogs().at(-1).columns.some(({ table, column }) => table === 'users' && column === 'nick'));
  });

  test('the app goes on when the connection of the reader is cut', async (t) => {
    const db = await database(t);
    const app = await start(t, db.url);
    await app.get('/coins');
    await app.catalog();
    assert.deepEqual(await app.read({}), { value: '50' });
    assert.deepEqual((await db.sql(`select pg_terminate_backend(pid) as cut from pg_stat_activity where datname = $1 and application_name = 'but-why'`, [db.name])), [{ cut: true }]);
    await until(async () => (await db.ours()).length === 0, 'the end of the connection');
    assert.equal((await app.get('/coins')).status, 200);
    assert.deepEqual(await app.read({}), { value: '50' });
    assert.deepEqual(app.output, []);
  });

  test('its connection closes right after the catalog, soon after a read, and opens again when it is needed', async (t) => {
    const db = await database(t);
    const app = await start(t, db.url);
    await app.get('/coins');
    await app.catalog();
    await until(async () => (await db.ours()).length === 0, 'the end after the catalog', allowed(3_000));
    assert.deepEqual(await app.read({}), { value: '50' });
    await until(async () => (await db.ours()).length === 0, 'the end after the read', allowed(3_000));
    assert.deepEqual(await app.read({}), { value: '50' });
  });

  test('the questions of one card share a connection', async (t) => {
    const db = await database(t);
    const ask = askPg(new pg.Client(db.url));
    const backend = async (keep) => (await ask('select pg_backend_pid()::text', [], keep))[0][0];
    const first = await backend(500);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await backend(), first);
    await until(async () => !(await db.ours()).length, 'the end of the connection', allowed(3_000));                    // nobody asked to keep it
    assert.notEqual(await backend(), first);
  });

  test('a database can be dropped right after its use', async (t) => {
    for (const name of ['dropped_at_once', 'dropped_later']) {
      const collector = await startCollector(t);
      await postgres.sql(`create database ${name}`);
      const url = Object.assign(new URL(postgres.url), { pathname: name }).href;
      const client = new pg.Client(url);
      await client.connect();
      await client.query('create table users (id text primary key, coins int not null)');
      await client.end();
      const running = promisify(execFile)('node', ['test/fixtures/reader/drop.mjs'],
        { env: { ...process.env, ...watchedEnv(collector, process.cwd()), DATABASE_URL: url, ADMIN_URL: postgres.url } });
      if (name === 'dropped_later') await until(() => collector.events.some((event) => event.t === 'catalog'), 'the catalog');
      running.child.stdin.end();
      assert.match((await running).stderr, TOO_SLOW);        // nothing about a database that is gone
    }
  });

  test('says nothing about a database that is gone', async (t) => {
    const collector = await startCollector(t);
    const { stderr } = await promisify(execFile)('node', ['--input-type=module', '-e', `
      import pg from 'pg'; import { readWithPg } from './dist/preload/reader.js';
      readWithPg('gone', new pg.Client(process.env.DATABASE_URL)); setTimeout(() => {}, 1_000);`],
    { env: { ...process.env, BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token, DATABASE_URL: Object.assign(new URL(postgres.url), { pathname: 'dropped' }).href } });
    // On Windows the end of the connection can overtake what Postgres said last: that there is no such database.
    if (process.platform !== 'win32' || !/^but-why: [^\n]*\(read ECONNRESET\)\n$/.test(stderr)) assert.match(stderr, TOO_SLOW);
  });

  test('two databases behind connectors and one without, all with the same settings: each value has its own writer', async (t) => {
    const other = await startPostgres();
    t.after(() => other.stop());
    for (const { sql } of [postgres, other]) await sql(`create table users (id text primary key, coins int not null)`).then(() => sql(`insert into users values ('u1', 50)`));
    const collector = await startRealCollector();
    t.after(() => collector.close());
    const instances = [await startGate(t, postgres.url), await startGate(t, other.url)];
    const app = await startBehind(t, collector, instances);
    for (const name of ['first', 'second']) assert.equal((await app.get(`/write-${name}`)).status, 200);

    const cardOf = async (name) => {
      const { requestId, body } = await app.get(`/read-${name}`);
      const evidence = [{ from: 'json', requestId, key: 'coins', siblings: { id: 'u1' }, distance: 99, row: 'none', passed: false, asProp: false }];
      const question = { requestIds: [requestId], shown: shownAs(String(JSON.parse(body).coins), { evidence }), label: null, page: '/', lang: 'en' };
      const ask = async () => (await fetch(`${collector.url}/api/card`, { method: 'POST', headers: { authorization: `Bearer ${collector.token}` }, body: JSON.stringify(question) })).json();
      return until(async () => {
        const card = await ask();
        return card.writes.length ? card : null;
      }, `the writer of ${body}`);
    };
    const databases = () => [...collector.store.databases.values()], identities = async () => {
      await until(() => databases().every(({ catalog }) => catalog), 'the catalog of every database');
      return new Set(databases().map(({ catalog }) => catalog.identity));
    };
    const check = async (name, coins) => {
      const card = await cardOf(name);
      assert.deepEqual([card.writes.map(({ stored, site }) => [stored, site]), card.later, card.now], [[[coins, app.writer(name)]], [], { stored: coins }]);
      assert.match(card.prompt, new RegExp(`^  ${coins} .*connector\\.mjs:${app.writer(name).line}$`, 'm'));
      // How the tool tells the two apart is its own matter.
      for (const { db } of databases()) assert.ok(!JSON.stringify(card).includes(db), db);
    };
    await check('first', '11');
    await check('second', '22');
    const known = await identities();
    assert.deepEqual([known.size, new Set([...known].map((identity) => identity.replace(/:[\d.]+$/, ''))).size], [2, 1]);              // the same but for the start of the server
    await app.get('/edit');
    await check('first', '11');                              // through a new function, and the history is still that of the same database
    assert.deepEqual([(await identities()).size, databases().length, app.usual.opened], [2, 3, 0]);

    const [byPg, ...calls] = await app.json('/calls');
    assert.deepEqual(byPg[0], 'Connection');
    for (const call of calls) assert.deepEqual(call, byPg);
    assert.equal(1 + calls.length, instances[0].opened + instances[1].opened);

    await app.get('/write-usual');
    await check('usual', '33');
    await check('second', '22');
    assert.deepEqual(app.output, []);
  });

  for (const way of ['shared', 'socket']) test(`the only socket of the app stays the app's (${way}), and the terminal says that nothing can be shown`, async (t) => {
    const db = await database(t), collector = await startCollector(t);
    const instance = await startGate(t, postgres.url, db.name);
    const app = await startBehind(t, collector, [instance], way);
    assert.deepEqual(await app.json('/read-first'), { id: 'u1', coins: 50 });
    await until(() => app.output.length, 'the line in the terminal');
    const { nothing, oneSocket, otherPlace } = systemTexts().tool;
    const line = `but-why: ${nothing(way === 'shared' ? oneSocket : otherPlace(app.place))}\n`;
    const name = await until(() => collector.events.find((event) => event.t === 'sql')?.db, 'the query');
    if (way === 'shared') for (let i = 0; i < 2; i++) assert.equal((await collector.ask({ do: 'catalog', db: name })).error.message, oneSocket);
    await app.json('/write-first');
    assert.deepEqual(await app.json('/read-first'), { id: 'u1', coins: 11 });

    assert.deepEqual(app.output, [line]);
    assert.deepEqual(await app.json('/calls'), way === 'shared' ? ['shared', 'shared'] : []);                // the second one is the reader's, and it does not ask again
    assert.deepEqual([instance.opened, app.usual.opened, collector.events.filter((event) => event.t === 'catalog')], [1, 0, []]);
  });

  test('a socket that something else reads from is left alone', async (t) => {
    const gate = await startGate(t, postgres.url);
    let busy = null;
    const app = new pg.Client({ ...parse(postgres.url), port: 1, stream: () => busy ?? connected(gate.port) });
    await app.connect();
    t.after(() => app.end());
    busy = connected(gate.port).on('data', () => {}).on('error', () => {});                  // when the test is over, the gate may cut it first
    t.after(() => busy.destroy());
    await once(busy, 'connect');
    const heard = () => busy.eventNames().map((name) => [name, busy.listenerCount(name)]);
    const before = heard();
    readWithPg('busy', app);
    await assert.rejects(readCell({ db: 'busy', schema: 'public', table: 'users', key: { id: 'u1' }, column: 'coins' }, 'busy'), { message: systemTexts().tool.oneSocket });
    assert.deepEqual([heard(), busy.destroyed, busy.bytesWritten], [before, false, 0]);
  });

  test('has a reader however the app reaches its database', async (t) => {
    const db = await database(t), instance = await startGate(t, db.url);
    const wrong = { port: (await startGate(t, postgres.url, (await database(t, 'update users set coins = 999')).name)).port };
    const cell = { db: db.name, schema: 'public', table: 'users', key: { id: 'u1' }, column: 'coins' };
    for (const [name, options] of Object.entries({ localhost: { host: 'localhost' }, address: { host: '127.0.0.1' }, 'own socket': { stream: () => new net.Socket() },
      connector: { ...wrong, stream: () => connected(instance.port) }, tunnel: { ...wrong, stream: () => tunnel(instance.port) } })) {
      const app = new pg.Client({ ...parse(db.url), ...options });
      await app.connect();
      t.after(() => app.end());
      readWithPg(`${db.name} ${name}`, app);
      assert.equal(await readCell(cell, `${db.name} ${name}`), '50', name);
    }
  });

  test('Drizzle names the database behind a function as `pg` does', async (t) => {
    const { url } = await database(t), collector = await startCollector(t);
    const child = spawn('node', ['test/fixtures/reader/drizzle.mjs'], { env: { ...process.env, ...watchedEnv(collector, process.cwd()), DATABASE_URL: url }, stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => stopTree(child));
    const [found] = await once(child.stdout.setEncoding('utf8'), 'data');
    assert.deepEqual(JSON.parse(found), [{ id: 'u1', coins: 50 }]);
    const names = await Promise.all(['sql', 'models', 'objects', 'catalog'].map((kind) => until(() => collector.events.find((event) => event.t === kind)?.db, `the ${kind}`)));
    assert.deepEqual(new Set(names).size, 1, names.join(', '));
  });

  test('an app that stands still in a debugger does not keep a table locked', async (t) => {
    const db = await database(t);
    const child = spawn('node', ['test/fixtures/reader/paused.mjs'], { env: { ...process.env, DATABASE_URL: db.url }, stdio: 'ignore' });
    t.after(() => stopTree(child));
    await until(async () => (await db.sql(`select from pg_stat_activity where datname = $1 and state = 'idle in transaction' and query like 'select coins%'`, [db.name])).length,
      'the question of the reader');
    await db.sql(`begin; set local lock_timeout = '6s'; lock table users in access exclusive mode; rollback`);
  });

  test('a refused connection leaves the app alone, says so once and works later', async (t) => {
    const db = await database(t, `create role narrow login password 'narrow' connection limit 1; grant select on users to narrow`);
    const app = await start(t, Object.assign(new URL(db.url), { username: `narrow`, password: 'narrow' }).href);
    await app.get('/coins');
    await until(() => app.output.length, 'the line in the terminal');
    assert.match(app.output.join(''), /^but-why: .*too many connections for role "narrow".*\n$/);
    assert.equal((await app.get('/coins')).status, 200);
    await db.sql(`alter role narrow connection limit 2`);
    await app.catalog();
    assert.equal(app.output.length, 1);
    assert.ok(app.collector.events.filter((event) => event.t === 'sql').length >= 2);
  });

  test('after five attempts without an answer there are no more, until the app has a new connection', async (t) => {
    const app = await start(t, await startPooler(t, (await database(t)).url), { NODE_OPTIONS: `${FAST_CLOCK} ${watchedEnv({}).NODE_OPTIONS}` });
    await app.get('/coins');
    const waits = [10_000, 20_000, 40_000];                  // the first one is 5000
    assert.deepEqual(await waitsUntil(app, 40_000), waits);
    await app.get('/renew');
    await app.get('/coins');
    assert.deepEqual(await waitsUntil(app, 60_000), [...waits, ...waits, 60_000]);
    assert.equal(app.output.join('').match(/^but-why/gm).length, 1);
  });

  test('a short script ends soon, and its catalog arrives', async (t) => {
    const collector = await startCollector(t);
    const { stdout, stderr } = await promisify(execFile)('node', ['test/fixtures/reader/script.mjs'],
      { env: { ...process.env, ...watchedEnv(collector, process.cwd()), DATABASE_URL: (await database(t)).url } });
    // Beside other tests. In test/speed it has the machine for itself: there it is faster, and the catalog always arrives.
    assert.ok(Number(stdout) < allowed(5_000), stdout);
    assert.equal(stderr, '');
    const kinds = collector.events.map((event) => event.t);
    assert.ok(kinds.includes('sql'));
    assert.ok(kinds.includes('catalog') || Number(stdout) > 490, `it ended after ${stdout} ms without the catalog, and may stay 500`);
  });

  test('finds a row by any key and says when there is none', async (t) => {
    const db = await database(t, `create type kind as enum ('a', 'b');
      create table "Odd ""name""" (at timestamptz, id uuid, kind kind, n bigint, "Value" numeric(10,2), primary key (at, id, kind, n));
      insert into "Odd ""name""" values ('2026-12-27T09:00:00.123456Z', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 'b', 9007199254740993, 12.5);
      create table later (id int primary key, v text)`);
    const app = new pg.Client(db.url);
    readWithPg(db.name, app);
    const key = { at: '2026-12-27T09:00:00.123Z', id: 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11', kind: 'b', n: '9007199254740993' };
    const odd = { db: db.name, schema: 'public', table: 'Odd "name"', key, column: 'Value' };
    assert.equal(await readCell(odd, db.name), '12.50');
    assert.equal(await readCell({ ...odd, key: { ...key, n: '9007199254740992' } }, db.name), undefined);
    await assert.rejects(readCell({ ...odd, key: null }, db.name), /not known/);
    await assert.rejects(readCell({ ...odd, column: 'value' }, db.name), { code: '42703' });
    await assert.rejects(readCell({ ...odd, key: { Value: '1' } }, db.name), { code: '42703' });

    await db.sql(`create table newer (id int primary key, v text); insert into newer values (7, null)`);      // after the first catalog
    assert.equal(await readCell({ ...odd, table: 'newer', key: { id: '7' }, column: 'v' }, db.name), null);
  });

  test('refuses to write, and does not call a hidden row gone', async (t) => {
    const db = await database(t, `create role guest login password 'guest'; grant select on users to guest; alter table users enable row level security`);
    await assert.rejects(askPg(new pg.Client(db.url))('update users set coins = 1', []), { code: '25006' });
    assert.deepEqual(await db.sql('select coins from users'), [{ coins: 50 }]);

    readWithPg('as guest', new pg.Client(Object.assign(new URL(db.url), { username: `guest`, password: 'guest' }).href));
    await assert.rejects(readCell({ db: db.name, schema: 'public', table: 'users', key: { id: 'u1' }, column: 'coins' }, 'as guest'), /Row security/);
  });

  test('says why it cannot connect', async () => {
    const port = await freePort();
    await assert.rejects(askPg(new pg.Client({ host: 'localhost', port }))('select 1', []), { code: 'ECONNREFUSED', message: /ECONNREFUSED/ });
  });

  test('gives up after two seconds', async (t) => {
    const db = await database(t);
    readWithPg(db.name, new pg.Client(db.url));
    const cell = { db: db.name, schema: 'public', table: 'users', key: { id: 'u1' }, column: 'coins' };
    assert.equal(await readCell(cell, db.name), '50');
    await db.sql('begin');
    await db.sql('lock table users in access exclusive mode');
    const begin = performance.now();
    await assert.rejects(readCell(cell, db.name));
    assert.ok(performance.now() - begin < allowed(2_500));
    await db.sql('rollback');
    assert.equal(await readCell(cell, db.name), '50');
  });
});
