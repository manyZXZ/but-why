import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { makeFixture } from '../../scripts/fixture.mjs';
import { systemTexts } from '../../dist/shared/text.js';
import { stopTree, watchedEnv } from '../support/app.mjs';
import { startCollector } from '../support/collector.mjs';
import { startGate } from '../support/gate.mjs';
import { freePort } from '../support/postgres.mjs';
import { allowed } from '../support/speed.mjs';

// Every write is one that waits for the one before it, but for the first ten with `AT_ONCE`.
const app = `
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/index.js';
const { DATABASE_URL: connectionString, LIBRARY, AT_ONCE } = process.env;
const libraries = {
  pg() {
    const pool = new pg.Pool({ connectionString });
    return { first: async () => {}, end: () => pool.end(),
      write: (coins, by = pool) => by.query('update users set coin_balance = $1 where id = $2', [coins, 'u1']),
      transaction: async (work) => {
        const client = await pool.connect();
        await client.query('begin');
        await work(client);
        await client.query('commit');
        client.release();
      } };
  },
  'Prisma 7'() {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
    return { first: () => prisma.user.createMany({ data: [] }), end: () => prisma.$disconnect(),        // an answer that is not from the database
      write: (coins, by = prisma) => by.user.update({ where: { id: 'u1' }, data: { coins } }),
      transaction: (work) => prisma.$transaction(work) };
  },
};
const { first, write, transaction, end } = libraries[LIBRARY]();
const failed = [];
const note = (work) => work.catch((error) => { failed.push(error.message); });
await note(first());
if (AT_ONCE) await Promise.all(Array.from({ length: 10 }, (_, n) => note(write(n))));
for (let n = 0; n < 30; n++) await note(write(n));
for (let n = 0; n < 5; n++) await note(transaction(async (tx) => { await write(n, tx); await write(-n, tx); }));
await end();
console.log(JSON.stringify(failed));`;

let folder, server, url;
before(async () => {
  folder = await makeFixture('prisma/7', 'next7');
  await writeFile(path.join(folder, 'writes.mjs'), app);
  await cp(new URL('../fixtures/reader/pglite.mjs', import.meta.url), path.join(folder, 'pglite.mjs'));
  const ports = await Promise.all([1, 2, 3, 4].map(() => freePort()));
  const kept = path.join(folder, 'kept');                    // the server writes into the folder of the user's programs
  const output = [];
  server = fork(path.join(folder, 'pglite.mjs'), ports.map(String), { cwd: folder, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, HOME: kept, LOCALAPPDATA: kept, XDG_DATA_HOME: kept, XDG_CACHE_HOME: kept, CHECKPOINT_DISABLE: '1' } });
  server.stderr.setEncoding('utf8').on('data', (part) => output.push(part));
  [url] = await Promise.race([once(server, 'message'), once(server, 'exit').then(() => { throw new Error(output.join('')); })]);
  const client = new pg.Client(url);
  await client.connect();
  await client.query(await readFile(path.join(folder, 'schema.sql'), 'utf8'));
  await client.end();
});
after(async () => {
  if (server) await stopTree(server);
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// All connections share one session there, and there is room for ten, as many as a pool of the app can open.
for (const library of ['pg', 'Prisma 7']) for (const atOnce of [false, true]) {
  test(`${library} writes to the database of \`prisma dev\`${atOnce ? ', ten at once' : ''}, and the tool stays away from it`, async (t) => {
    const gate = await startGate(t, url), collector = await startCollector(t);
    const { stdout, stderr } = await promisify(execFile)('node', ['writes.mjs'], { cwd: folder, timeout: allowed(60_000), env: { ...process.env, ...watchedEnv(collector, folder),
      DATABASE_URL: Object.assign(new URL(url), { host: `127.0.0.1:${gate.port}` }).href, LIBRARY: library, AT_ONCE: atOnce ? '1' : '' } });
    assert.deepEqual(JSON.parse(stdout), []);
    const { nothing, pglite } = systemTexts().tool;
    assert.equal(stderr, `but-why: ${nothing(pglite)}\n`);
    assert.equal(gate.opened, atOnce ? 10 : 1);              // the app's own
    assert.ok(collector.events.some((event) => event.t === (library === 'pg' ? 'sql' : 'objects')));
    assert.ok(!collector.events.some((event) => event.t === 'catalog'));
  });
}
