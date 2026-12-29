import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { installSets, makeFixture } from '../../scripts/fixture.mjs';
import { systemTexts } from '../../dist/shared/text.js';
import { startApp, stopTree, until, watchedEnv } from '../support/app.mjs';
import { startCollector } from '../support/collector.mjs';
import { startGate } from '../support/gate.mjs';
import { FAST_CLOCK, startPooler, waitsUntil } from '../support/pooler.mjs';
import { startPostgres } from '../support/postgres.mjs';
import { allowed } from '../support/speed.mjs';

let postgres;
before(() => installSets('next5', 'next6', 'next7'));
before(async () => { postgres = await startPostgres(); });
after(() => postgres?.stop());

// A pool of one connection in every version. `WAY`: its sockets come from a function, as with a connector, and all lead to the port `INSTANCE`.
const open = (version) => (version === 7
  ? `import net from 'node:net'; import { PrismaPg } from '@prisma/adapter-pg'; import { PrismaClient } from './generated/prisma/index.js';
    let one;
    const connected = () => { const socket = net.connect(Number(process.env.INSTANCE), '127.0.0.1'); socket.connect = () => socket; return socket; };
    const stream = { connector: connected, shared: () => one ??= connected() }[process.env.WAY];
    const open = () => new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 1, stream }) });`
  : `import { PrismaClient } from './generated/prisma/index.js';
    const open = () => new PrismaClient();`);

const files = {
  app: `
import http from 'node:http';
const prisma = open();
if (process.env.CONNECT_FIRST) await prisma.$connect();
let release;
const routes = {
  // The first query of the app is one inside a transaction.
  hold: () => new Promise((held, failed) => {
    prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: 'u1' }, data: { coins: 999 } });
      held();
      await new Promise((resolve) => { release = resolve; });
    }, { timeout: 60_000 }).catch(failed);
  }),
  release: async () => release(),
  coins: async () => (await prisma.user.findUnique({ where: { id: 'u1' } })).coins,
  disconnect: () => prisma.$disconnect(),
  end: async () => { await prisma.$disconnect(); server.close(); },
};
const server = http.createServer(async (request, response) => {
  try {
    response.setHeader('connection', 'close').end(JSON.stringify(await routes[request.url.slice(1)]() ?? null));
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
}).listen(process.env.PORT, '127.0.0.1');
process.on('exit', () => console.log('ended'));`,

  script: `
const prisma = open();
if (process.env.CONNECT_FIRST) await prisma.$connect();
await prisma.user.update({ where: { id: 'u1' }, data: { coins: 51 } });
await prisma.$disconnect();
const end = performance.now();
process.on('exit', () => console.log(performance.now() - end));`,

  // One client for each tenant, in the way of an app that knows only the variable.
  tenants: `
const clients = [];
for (const url of process.env.TENANTS.split(' ')) {
  process.env.DATABASE_URL = url;
  clients.push(open());
  await clients.at(-1).user.count();
}
setInterval(() => {}, 1_000);`,

  // The engine of a client has read the variable long before its first query, and the variable says something else by then.
  later: `
const clients = [];
for (const url of process.env.TENANTS.split(' ')) {
  process.env.DATABASE_URL = url;
  clients.push(open());
  await clients.at(-1).$connect();
}
for (const client of clients) await client.$transaction(async (tx) => console.log((await tx.user.findUnique({ where: { id: 'u1' } })).coins));
setInterval(() => {}, 1_000);`,

  // What a development server does after every change of the module that makes the client.
  forgotten: `
for (let i = 0; i < 5; i++) await open().user.count();
console.log('forgotten');
setInterval(gc, 100);`,
};

const cell = { schema: 'public', table: 'users', key: { id: 'u1' }, column: 'coin_balance' };

/**
 * Prisma's service in front of a database: a client of 5 or 6 asks it over HTTP, with `queryRaw` for the tool and `findUnique` for the app here.
 * The first question of the tool is answered late, as by a service that has to start first. `silent`: the tool gets no answer at all.
 */
async function startService(t, db, late) {
  const service = { silent: false, unanswered: 0, asked: [] };
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const part of request.setEncoding('utf8')) body += part;
    const { batch, ...single } = JSON.parse(body), answers = [];
    const raw = (batch ?? [single]).every(({ action }) => action === 'queryRaw');
    if (raw && !service.asked.length) await new Promise((resolve) => { setTimeout(resolve, late); });
    if (raw && service.silent) {
      service.unanswered++;
      return response.on('close', () => { service.unanswered--; });
    }
    for (const { query } of batch ?? [single]) {
      if (!raw) answers.push({ data: { findUniqueUser: { coins: 50 } } });
      else {
        const { query: text, parameters } = query.arguments;
        service.asked.push(text);
        const { rows, fields } = await db.query({ text, values: JSON.parse(parameters), rowMode: 'array' });
        answers.push({ data: { queryRaw: { columns: fields.map(({ name }) => name), types: fields.map(() => 'string'), rows } } });
      }
    }
    response.setHeader('content-type', 'application/json').end(JSON.stringify(batch ? { batchResult: answers } : answers[0]));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return Object.assign(service, { url: `http://127.0.0.1:${server.address().port}` });
}

describe('the reader', { concurrency: 3 }, () => {
  for (const version of [5, 6, 7]) describe(`with Prisma ${version}`, { concurrency: 1 }, () => {
    let folder, schema, databases = 0;

    before(async () => {
      folder = await makeFixture(`prisma/${version}`, `next${version}`);
      schema = await readFile(path.join(folder, 'schema.sql'), 'utf8');
      for (const [name, text] of Object.entries(files)) await writeFile(path.join(folder, `reader-${name}.mjs`), open(version) + text);
    });
    after(() => rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    async function database(t) {
      const name = `reader${version}_${++databases}`;
      await postgres.sql(`create database ${name}`);
      await postgres.sql(`alter database ${name} set timezone = 'Europe/Istanbul'`);
      const url = Object.assign(new URL(postgres.url), { pathname: name, search: version === 7 ? '' : '?connection_limit=1' }).href;
      const client = new pg.Client(url);
      client.on('error', () => {});
      await client.connect();
      t.after(() => client.end());
      await client.query(schema);
      // From another connection: inside a transaction Postgres repeats its first answer.
      const others = async (which = 'true') => (await postgres.sql(`select from pg_stat_activity where datname = $1 and pid <> $2 and ${which}`, [name, client.processID])).rows.length;
      return { name, url, others, client, close: () => client.end(), sql: async (text, params) => (await client.query(text, params)).rows };
    }

    async function start(t, url, env = {}) {
      const collector = await startCollector(t);
      const app = await startApp(['node', 'reader-app.mjs'], { cwd: folder, env: { DATABASE_URL: url, BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token, ...env } });
      t.after(() => app.stop());
      return { ...app, collector, ...asked(collector) };
    }

    /** A script that runs until the test ends. */
    async function startScript(t, name, env, flags = []) {
      const collector = await startCollector(t);
      const child = spawn('node', [...flags, `reader-${name}.mjs`], { cwd: folder, env: { ...process.env, ...watchedEnv(collector, folder), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
      const output = [];
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (part) => output.push(part));
      t.after(() => stopTree(child));
      return { collector, output, ...asked(collector) };
    }

    const asked = (collector) => {
      const catalog = (name) => until(() => collector.events.find((event) => event.t === 'catalog' && (!name || event.name === name)), `the catalog of ${name ?? 'the database'}`);
      return { catalog, read: async (more = {}, name) => {
        const { db, identity } = await catalog(name);
        return collector.ask({ do: 'read', db, cell: { ...cell, db: identity, ...more } });
      } };
    };

    const runScript = async (env, collector) => promisify(execFile)('node', ['reader-script.mjs'],
      { cwd: folder, env: { ...process.env, ...watchedEnv(collector, folder), ...env }, timeout: allowed(15_000) });

    test('reads the committed value while the app holds its only connection in a transaction', async (t) => {
      const { name, url } = await database(t);
      const app = await start(t, url);
      assert.equal((await app.get('/hold')).status, 200);
      const catalog = await app.catalog();
      assert.deepEqual([catalog.name, catalog.searchPath, catalog.timeZone], [name, ['public'], version === 7 ? 'Europe/Istanbul' : null]);
      const begin = performance.now();
      assert.deepEqual(await app.read(), { value: '50' });
      assert.ok(performance.now() - begin < allowed(2_000));
      assert.deepEqual(await app.read({ key: { id: 'nobody' } }), { gone: true });
      assert.deepEqual(await app.read({ column: 'nope' }), { error: { code: '42703', message: 'column "nope" does not exist' } });
      await app.get('/release');
      assert.equal((await app.get('/coins')).body, '999');
      assert.deepEqual(await app.read(), { value: '999' });

      const operations = app.collector.events.filter((event) => ['objects', 'sql', 'tx'].includes(event.t));
      const commits = version === 7 ? ['commit', 'commit'] : ['commit'];           // through an adapter `pg` tells it too
      assert.deepEqual(operations.map((event) => event.action ?? event.state ?? event.text), ['update', ...commits, 'findUnique']);  // nothing of the reader
      assert.equal(app.collector.events.filter((event) => event.t === 'catalog').length, 1);
      assert.deepEqual(app.output, []);
    });

    test('a short script ends soon, and its catalog arrives', async (t) => {
      const collector = await startCollector(t);
      const { stdout, stderr } = await runScript({ DATABASE_URL: (await database(t)).url }, collector);
      assert.ok(Number(stdout) < allowed(5_000), stdout);
      assert.equal(stderr, '');
      const kinds = collector.events.map((event) => event.t);
      assert.ok(kinds.includes('objects'));
      assert.ok(kinds.includes('catalog') || Number(stdout) > 490, `it ended after ${stdout} ms without the catalog, and may stay 500`);
    });

    test('a pooler that has no connection left for the reader does not hold a script, and the app is told', async (t) => {
      const { url } = await database(t);
      const { stdout } = await runScript({ DATABASE_URL: await startPooler(t, url), CONNECT_FIRST: '1' }, await startCollector(t));
      assert.ok(Number(stdout) < allowed(6_000), stdout);

      const app = await start(t, await startPooler(t, url), { CONNECT_FIRST: '1' });
      await app.get('/coins');
      await until(() => app.output.length, 'the line in the terminal', allowed(12_000));
      assert.match(app.output.join(''), /^but-why: [^\n]+\n$/);
      assert.equal((await app.get('/coins')).body, '51');
    });

    test('after five attempts without an answer there are no more, until the app has a new connection', async (t) => {
      const { NODE_OPTIONS } = watchedEnv({}, folder);
      const app = await start(t, await startPooler(t, (await database(t)).url), { NODE_OPTIONS: `${FAST_CLOCK} ${NODE_OPTIONS}` });
      await app.get('/coins');
      const waits = [10_000, 20_000, 40_000];                // the first one is 5000
      if (version === 7) {
        assert.deepEqual(await waitsUntil(app, 40_000), waits);
        await app.get('/disconnect');
        await app.get('/coins');
        assert.deepEqual(await waitsUntil(app, 60_000), [...waits, ...waits, 60_000]);
        return;
      }
      // With 5 and 6 the tool rests after five questions, and what it does not ask while it rests is no attempt. Only after the fifth one does a new connection begin anew.
      await waitsUntil(app, 40_000);
      const all = () => [...app.output.join('').matchAll(/^waits (\d+)$/gm)].map(([, ms]) => Number(ms));
      await until(async () => {
        await app.get('/disconnect');
        await app.get('/coins');
        return all().lastIndexOf(10_000) > 0;
      }, 'the first new attempt');
      const before = all().slice(0, all().lastIndexOf(10_000)), rests = before.filter((ms) => ms === 120_000);
      assert.ok(rests.length <= 5, `${rests.length} rests`);
      const attempts = before.filter((ms) => ms !== 120_000);                    // on a busy machine the fast clock ends some before they are let in, and nothing has to rest
      assert.deepEqual(attempts, [...waits, ...attempts.slice(3).fill(60_000)]);
      assert.ok(rests.length || attempts.length === 3, `${attempts.length} waits without a rest`);
    });

    test('a locked table keeps neither a question in the database nor the app alive', async (t) => {
      const db = await database(t);
      const app = await start(t, db.url);
      await app.get('/coins');
      await app.catalog();
      const waiting = () => db.others(`wait_event_type = 'Lock'`);
      await db.sql('begin; lock table users in access exclusive mode');
      const begin = performance.now();
      assert.ok((await app.read()).error);
      assert.ok(performance.now() - begin < allowed(5_000));
      await until(async () => await waiting() === 0, 'the end of the question', allowed(2_000));

      void app.read().catch(() => {});
      await until(async () => await waiting() === 1, 'the next question');
      assert.equal((await app.get('/end')).status, 200);
      await until(() => app.output.includes('ended\n'), 'the end of the app', allowed(6_000));
      await db.sql('rollback');
    });

    test('a connection that the database closed is not the end of a read', async (t) => {
      const db = await database(t);
      const app = await start(t, db.url);
      await app.get('/coins');
      assert.deepEqual(await app.read(), { value: '50' });
      await db.sql('select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()');
      assert.deepEqual(await app.read(), { value: '50' });
    });

    test('a card is told why there is no answer', async (t) => {
      const { url } = await database(t);
      const { hostname, port } = new URL(url);
      const open = new Set();
      const gate = net.createServer((client) => {
        const server = net.connect(Number(port), hostname);
        for (const [one, other] of [[client, server], [server, client]]) open.add(one.pipe(other).on('error', () => {}));
      }).listen(0, '127.0.0.1');
      await once(gate, 'listening');
      t.after(() => gate.close());
      const place = `127.0.0.1:${gate.address().port}`;

      const app = await start(t, Object.assign(new URL(url), { host: place }).href);
      await app.get('/coins');
      assert.deepEqual(await app.read(), { value: '50' });
      gate.close();
      for (const socket of open) socket.destroy();
      const { error } = await app.read();
      assert.match(error.message, new RegExp(`^Can't reach database server at [^\\n]*${place}[^\\n]*$`));
    });

    test('a read cannot write', async (t) => {
      const db = await database(t);
      await db.sql(`create table notes (text text);
        create function noted(value text) returns boolean language sql volatile as $$ insert into notes values (value); select true $$;
        create domain code as text check (noted(value)); create table odd (id code primary key, v text)`);
      const app = await start(t, db.url);
      await app.get('/coins');
      const { error } = await app.read({ table: 'odd', key: { id: 'x' }, column: 'v' });
      assert.equal(error?.code, '25006');
      assert.deepEqual(await db.sql('select * from notes'), []);
    });

    test('the database can be dropped right after its use', async (t) => {
      const db = await database(t);
      const app = await start(t, db.url);
      await app.get('/coins');
      assert.deepEqual(await app.read(), { value: '50' });
      await app.get('/disconnect');
      await until(async () => !await db.others(), 'the end of all connections', allowed(3_000));                    // how long Postgres would wait
      await db.close();
      await postgres.sql(`drop database ${db.name}`);
    });

    if (version === 7) for (const way of ['connector', 'shared']) test(`the sockets of the app come from a function (${way})`, async (t) => {
      const [db, wrong] = [await database(t), await database(t)];
      await wrong.sql('update users set coin_balance = 999');
      const usual = await startGate(t, db.url, wrong.name), instance = await startGate(t, db.url);
      const app = await start(t, Object.assign(new URL(db.url), { port: String(usual.port) }).href, { WAY: way, INSTANCE: String(instance.port) });
      assert.equal((await app.get('/coins')).body, '50');
      if (way === 'connector') assert.deepEqual(await app.read(), { value: '50' });
      else {
        // There is only one, and the app gets it first.
        await until(() => app.output.length, 'the line in the terminal');
        const { nothing, oneSocket } = systemTexts().tool;
        assert.deepEqual([app.output, app.collector.events.some((event) => event.t === 'catalog'), instance.opened], [[`but-why: ${nothing(oneSocket)}\n`], false, 1]);
      }
      assert.equal((await app.get('/coins')).body, '50');
      assert.equal(usual.opened, 0);
    });

    // As in a bundle that hides `pg` from the tool. An answer that Prisma gives by itself does not count, the tool waits for one from the database.
    if (version === 7) test('is there also when `pg` is not watched', async (t) => {
      const { url } = await database(t);
      const { NODE_OPTIONS } = watchedEnv({}, folder);
      const app = await start(t, url, { NODE_OPTIONS: `${NODE_OPTIONS} --import "data:text/javascript,__BUT_WHY__.pgClient=__BUT_WHY__.pgPool=()=>{};"` });
      assert.equal((await app.get('/coins')).body, '50');
      assert.deepEqual(await app.read(), { value: '50' });
      assert.deepEqual(app.output, []);
    });

    // `prisma dev` runs on PGlite, where a second connection does harm. The engine keeps to itself what the server is, so the address has to tell.
    if (version !== 7) test('stays away from the address of `prisma dev`', async (t) => {
      const db = await database(t), gate = await startGate(t, db.url, db.name);
      const app = await start(t, Object.assign(new URL(db.url), { host: `127.0.0.1:${gate.port}`, pathname: 'template1', search: '?connection_limit=1&sslmode=disable' }).href);
      assert.equal((await app.get('/coins')).body, '50');
      await until(() => app.output.length, 'the line in the terminal');
      const { nothing, pglite } = systemTexts().tool;
      assert.deepEqual([app.output, gate.opened], [[`but-why: ${nothing(pglite)}\n`], 1]);
    });

    if (version === 6) test('stays away from the HTTP address of `prisma dev`', async (t) => {
      const asked = [];
      const server = http.createServer((request, response) => {
        let body = '';
        request.setEncoding('utf8').on('data', (part) => { body += part; }).on('end', () => {
          asked.push(body);
          response.setHeader('content-type', 'application/json').end(JSON.stringify({ data: { findUniqueUser: { coins: 50 } } }));
        });
      }).listen(0, '127.0.0.1');
      await once(server, 'listening');
      t.after(() => { server.close(); server.closeAllConnections(); });
      const app = await start(t, `prisma+postgres://localhost:${server.address().port}/?api_key=key`);
      assert.equal((await app.get('/coins')).body, '50');
      await until(() => app.output.some((part) => part.includes('but-why')), 'the line in the terminal');
      const { nothing, pglite } = systemTexts().tool;
      assert.ok(app.output.includes(`but-why: ${nothing(pglite)}\n`), app.output.join(''));
      assert.equal(asked.length, 1, asked.join('\n'));
    });

    const viaService = (service) => ({ SERVICE: service.url, NODE_OPTIONS: `${watchedEnv({}, folder).NODE_OPTIONS} --import "data:text/javascript,${
      'const{fetch}=globalThis;globalThis.fetch=(url,init)=>fetch(String(url).replace(/^https:..[^/]+/,process.env.SERVICE),init)'}"` });

    if (version !== 7) test('reads through the service of Prisma, and an unanswered question does not keep the app alive', async (t) => {
      const { client } = await database(t);
      const service = await startService(t, client, 2_500);
      const app = await start(t, 'prisma+postgres://service.test/?api_key=key', viaService(service));
      assert.equal((await app.get('/coins')).body, '50');
      assert.deepEqual(await app.read(), { value: '50' });
      assert.equal(service.asked[0], 'select 1');
      assert.doesNotMatch(app.output.join(''), /^but-why/m);

      service.silent = true;
      const { error } = await app.read();
      assert.match(error.message, /did not answer/);
      await until(() => !service.unanswered, 'the end of the question');
      void app.read().catch(() => {});
      await until(() => service.unanswered, 'the next question');
      assert.equal((await app.get('/end')).status, 200);
      await until(() => app.output.includes('ended\n'), 'the end of the app', 15_000);              // Node itself would wait five minutes for the answer
    });

    if (version !== 7) test('a service of Prisma and a database that did not answer do not stop the catalogs of others', async (t) => {
      const db = await database(t), service = await startService(t, db.client, 0), collector = await startCollector(t), gate = await startGate(t, db.url);
      service.silent = gate.mute = true;
      const app = await startApp(['node', 'clients.mjs'], { cwd: folder, env: { ...viaService(service), BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token,
        ADDRESSES: `prisma+postgres://service.test/?api_key=key ${gate.url} ${db.url}` } });
      t.after(() => app.stop());
      for (const to of [0, 1]) assert.equal((await app.get(`/coins?client=${to}&to=${to}`)).status, 200);
      await until(() => service.unanswered && gate.open, 'both questions of the tool');
      await until(() => !service.unanswered && !gate.open, 'their end');
      assert.equal((await app.get('/coins?client=2&to=2')).status, 200);
      await asked(collector).catalog(db.name);
    });

    // A Prisma 7 client is handed its address, and the pool of `pg` lets go of its connections by itself.
    if (version !== 7) test('every client is read where it was opened, whatever the variable says now', async (t) => {
      const [one, two] = [await database(t), await database(t)];
      await two.sql(`update users set coin_balance = 222`);
      const app = await startScript(t, 'tenants', { TENANTS: `${one.url} ${two.url}` });
      await Promise.all([app.catalog(one.name), app.catalog(two.name)]);
      await until(async () => await one.others() === 1, 'the end of the reader\'s connection');          // the one that is left is the app's
      assert.deepEqual([await app.read({}, one.name), await app.read({}, two.name)], [{ value: '50' }, { value: '222' }]);
    });

    if (version !== 7) test('a client whose variable has changed since it was made is not read', async (t) => {
      const [one, two] = [await database(t), await database(t)];
      await two.sql(`update users set coin_balance = 222`);
      const app = await startScript(t, 'later', { TENANTS: `${one.url} ${two.url}` });
      assert.deepEqual(await app.read({}, two.name), { value: '222' });
      const { nothing, changed } = systemTexts().tool;
      await until(() => app.output.length > 2, 'the line in the terminal');
      assert.deepEqual(app.output.toSorted(), ['222\n', '50\n', `but-why: ${nothing(changed)}\n`]);

      const events = app.collector.events, catalogs = events.filter((event) => event.t === 'catalog');
      assert.deepEqual(catalogs.map((event) => event.name), [two.name]);
      const { db } = events.find((event) => event.t === 'models' && event.db !== catalogs[0].db);
      const { error } = await app.collector.ask({ do: 'read', db, cell: { ...cell, db: catalogs[0].identity } });
      assert.equal(error.message, changed);
    });

    // The constructor reads the file, so the variable may be set only after the tool has looked. This generator reads it once more, when the client is loaded.
    if (version !== 7) test('a client that finds its address in the file `.env` is read', async (t) => {
      const { url } = await database(t);
      const client = path.join(folder, 'generated/prisma/index.js'), file = path.join(folder, '.env'), text = await readFile(client, 'utf8');
      t.after(() => Promise.all([writeFile(client, text), rm(file, { force: true })]));
      await writeFile(client, text.replace('"rootEnvPath": null', '"rootEnvPath": "../../.env"').replace(/^warnEnvConflicts(?=\()/m, 'void '));
      await writeFile(file, `DATABASE_URL="${url}"\n`);
      const app = await start(t);
      assert.equal((await app.get('/coins')).body, '50');
      assert.deepEqual(await app.read(), { value: '50' });
    });

    if (version !== 7) test('a client that the app forgets gives its connections back', async (t) => {
      const db = await database(t);
      const app = await startScript(t, 'forgotten', { DATABASE_URL: db.url }, ['--expose-gc']);
      await until(() => app.output.length, 'the last client');
      await until(async () => !await db.others(), 'the end of all connections', allowed(12_000));
    });
  });
});
