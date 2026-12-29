import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { runScript, watchedEnv } from '../support/app.mjs';
import { startCollector } from '../support/collector.mjs';
import { startPostgres } from '../support/postgres.mjs';
import { allowed } from '../support/speed.mjs';

let db;
before(async () => { db = await startPostgres(); });
after(() => db?.stop());

test('a short script ends within a second, with its catalog', async (t) => {
  await db.sql(`create table users (id text primary key, coins int not null); insert into users values ('u1', 50)`);
  const events = [];
  const ms = await runScript('reader/script.mjs', { env: { DATABASE_URL: db.url }, watch: true, events });
  t.diagnostic(`${Math.round(ms)} ms`);
  assert.ok(events.some((event) => event.t === 'catalog'));
  assert.ok(ms < allowed(1_000), `${ms} ms`);
});

test('to drop a database right after its use does not wait for the tool', async (t) => {
  const collector = await startCollector(t);
  await db.sql('create database used');
  const url = Object.assign(new URL(db.url), { pathname: 'used' }).href;
  const client = new pg.Client(url);
  await client.connect();
  await client.query('create table users (id text primary key, coins int not null)');
  await client.end();
  const running = promisify(execFile)('node', ['test/fixtures/reader/drop.mjs'],
    { env: { ...process.env, ...watchedEnv(collector, process.cwd()), DATABASE_URL: url, ADMIN_URL: db.url } });
  running.child.stdin.end();
  const { stdout, stderr } = await running;
  t.diagnostic(`${Math.round(stdout)} ms`);
  assert.ok(Number(stdout) < allowed(1_000), stdout);
  assert.equal(stderr, '');
});
