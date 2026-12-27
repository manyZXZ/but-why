import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { runScript } from '../support/app.mjs';
import { startPostgres } from '../support/postgres.mjs';

let db;
before(async () => { db = await startPostgres(); });
after(() => db?.stop());

test('a short script ends within a second, with its catalog', async (t) => {
  await db.sql(`create table users (id text primary key, coins int not null); insert into users values ('u1', 50)`);
  const events = [];
  const ms = await runScript('reader/script.mjs', { env: { DATABASE_URL: db.url }, watch: true, events });
  t.diagnostic(`${Math.round(ms)} ms`);
  assert.ok(events.some((event) => event.t === 'catalog'));
  assert.ok(ms < 1_000, `${ms} ms`);
});
