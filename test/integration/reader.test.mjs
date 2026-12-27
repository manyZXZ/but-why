import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { makeFixture } from '../../scripts/fixture.mjs';
import { startApp, until, watchedEnv } from '../support/app.mjs';
import { startCollector } from '../support/collector.mjs';
import { startPostgres } from '../support/postgres.mjs';

let postgres;
before(async () => { postgres = await startPostgres(); });
after(() => postgres?.stop());

// A pool of one connection in every version.
const client = (version) => (version === 7
  ? `import { PrismaPg } from '@prisma/adapter-pg'; import { PrismaClient } from './generated/prisma/index.js';
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 1 }) });`
  : `import { PrismaClient } from './generated/prisma/index.js';
    const prisma = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL + '?connection_limit=1' } } });`);

const app = `
import http from 'node:http';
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
};
http.createServer(async (request, response) => {
  try {
    response.end(JSON.stringify(await routes[request.url.slice(1)]() ?? null));
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
}).listen(process.env.PORT, '127.0.0.1');`;

const script = `
await prisma.user.update({ where: { id: 'u1' }, data: { coins: 51 } });
await prisma.$disconnect();
const end = performance.now();
process.on('exit', () => console.log(performance.now() - end));`;

describe('the reader', { concurrency: 3 }, () => {
  for (const version of [5, 6, 7]) test(`with Prisma ${version}`, async (t) => {
    const cleanUp = [];                                      // last one first: Windows keeps a folder while an app runs in it
    t.after(async () => { for (const step of cleanUp.reverse()) await step(); });
    const folder = await makeFixture(`prisma/${version}`, `next${version}`);
    cleanUp.push(() => rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    await writeFile(path.join(folder, 'reader-app.mjs'), client(version) + app);
    await writeFile(path.join(folder, 'reader-script.mjs'), client(version) + script);

    const name = `reader${version}`;
    await postgres.sql(`create database ${name}`);
    await postgres.sql(`alter database ${name} set timezone = 'Europe/Istanbul'`);
    const url = Object.assign(new URL(postgres.url), { pathname: name }).href;
    const db = new pg.Client(url);
    await db.connect();
    cleanUp.push(() => db.end());
    await db.query(await readFile(path.join(folder, 'schema.sql'), 'utf8'));

    const collector = await startCollector(t);
    const it = await startApp(['node', 'reader-app.mjs'], { cwd: folder, env: { DATABASE_URL: url, BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token } });
    cleanUp.push(() => it.stop());
    assert.equal((await it.get('/hold')).status, 200);
    const catalog = await until(() => collector.events.find((event) => event.t === 'catalog'), 'the catalog');
    assert.deepEqual([catalog.name, catalog.searchPath, catalog.timeZone], [name, ['public'], version === 7 ? 'Europe/Istanbul' : null]);

    const cell = { db: catalog.identity, schema: 'public', table: 'users', key: { id: 'u1' }, column: 'coin_balance' };
    const read = (more) => collector.ask({ do: 'read', db: catalog.db, cell: { ...cell, ...more } });
    const begin = performance.now();
    assert.deepEqual(await read({}), { value: '50' });
    assert.ok(performance.now() - begin < 2_000);
    assert.deepEqual(await read({ key: { id: 'nobody' } }), { gone: true });
    assert.deepEqual(await read({ column: 'nope' }), { error: { code: '42703', message: 'column "nope" does not exist' } });
    await it.get('/release');
    assert.equal((await it.get('/coins')).body, '999');
    assert.deepEqual(await read({}), { value: '999' });

    const operations = collector.events.filter((event) => event.t === 'objects' || event.t === 'sql');
    assert.deepEqual(operations.map((event) => event.action ?? event.text), ['update', 'findUnique']);        // nothing of the reader
    assert.deepEqual(it.output, []);

    const second = await startCollector(t);
    const { stdout, stderr } = await promisify(execFile)('node', ['reader-script.mjs'],
      { cwd: folder, env: { ...process.env, ...watchedEnv(second, folder), DATABASE_URL: url } });
    assert.ok(Number(stdout) < 1_000, stdout);
    assert.equal(stderr, '');
    assert.deepEqual(second.events.filter((event) => ['objects', 'catalog'].includes(event.t)).map((event) => event.t).sort(), ['catalog', 'objects']);
  });
});
