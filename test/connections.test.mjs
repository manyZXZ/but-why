// How many connections the reader has at once. All tests of this file share the limit of their process, so they run one after the other.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { readCell, readWithPg, refreshCatalog } from '../dist/preload/reader.js';
import { stopTree, until } from './support/app.mjs';
import { startCollector } from './support/collector.mjs';
import { startGate } from './support/gate.mjs';
import { startPostgres } from './support/postgres.mjs';
import { allowed } from './support/speed.mjs';

const cell = { db: 'any', schema: 'public', table: 'users', key: { id: 'u1' }, column: 'coins' };
let postgres;
before(async () => {
  postgres = await startPostgres();
  await postgres.sql(`create table users (id text primary key, coins int not null)`);
  await postgres.sql(`insert into users values ('u1', 50)`);
});
after(() => postgres?.stop());

let names = 0;
/** New names for the database behind a gate, as an app has them that uses many. */
const use = (count, { url }) => Array.from({ length: count }, () => {
  const name = `name ${++names}`;
  readWithPg(name, new pg.Client(url));
  return name;
});
const read = (name, more) => readCell({ ...cell, ...more }, name);
const outcome = (promise) => promise.then((value) => value, ({ message }) => message);
const timed = async (promise) => {
  const begin = performance.now(), value = await promise;
  return { value, ms: performance.now() - begin };
};

test('never more than three at once, however many databases the app uses and however many cards ask', async (t) => {
  const gate = await startGate(t, postgres.url), all = use(10, gate);
  for (const _ of [1, 2]) assert.deepEqual(await Promise.all(all.map((name) => read(name))), all.map(() => '50'));
  // Three that are only kept for a next question, here for a minute, are given up for somebody who waits.
  await Promise.all(all.slice(0, 3).map((name) => refreshCatalog(name, 60_000)));
  for (const name of all.toReversed()) assert.equal(await read(name), '50');
  assert.ok(gate.most <= 3, `${gate.most} at once`);
});

test('the catalogs of databases that do not answer: a card does not wait for them, also not for a new catalog of its own', async (t) => {
  const gate = await startGate(t, postgres.url), slow = await startGate(t, postgres.url), [mine] = use(1, gate);
  assert.equal(await read(mine), '50');
  slow.silent = true;
  use(4, slow);
  await until(() => slow.opened === 2, 'the first of them');
  await postgres.sql('create table later as select * from users');
  await postgres.sql('alter table later add primary key (id)');
  const { value, ms } = await timed(read(mine, { table: 'later' }));
  assert.equal(value, '50');
  assert.ok(ms < Math.min(allowed(3_000), 4_500), `${ms} ms`); // the others give up after 5 s
  await until(() => slow.opened === 4, 'the others, after the first ones gave up');
});

test('cards on a database that hangs take every place: another card gets its answer or an error in the time of one question', async (t) => {
  const gate = await startGate(t, postgres.url), slow = await startGate(t, postgres.url), [mine] = use(1, gate), others = use(6, slow);
  assert.deepEqual(new Set(await Promise.all([mine, ...others].map((name) => read(name)))), new Set(['50']));
  await until(async () => !(await postgres.sql(`select from pg_stat_activity where application_name = 'but-why'`)).rows.length, 'the end of all connections');
  slow.silent = true;
  const { opened } = slow, before = others.slice(0, 3).map((name) => outcome(read(name)));
  await until(() => slow.opened === opened + 3, 'all three');
  before.push(...others.slice(3).map((name) => outcome(read(name))));                 // their turn comes when their time is nearly over
  const { value, ms } = await timed(outcome(read(mine)));
  assert.match(value, /^(?:50|The database did not answer within 5000 ms)$/);
  assert.ok(ms < Math.min(allowed(7_000), 9_500), `${ms} ms`); // two questions take 10 s
  assert.deepEqual(new Set(await Promise.all(before)), new Set(['The database did not answer within 5000 ms']));
  // What was given up has left its place, although the database has not said goodbye.
  const next = await timed(read(mine));
  assert.equal(next.value, '50');
  assert.ok(next.ms < allowed(1_500), `${next.ms} ms`);
});

test('a question that fails ends the connection with a goodbye, or Postgres would write into its log that somebody was cut off', async (t) => {
  const gate = await startGate(t, postgres.url), [mine] = use(1, gate);
  assert.match(await outcome(read(mine, { column: 'nothing' })), /does not exist/);
  assert.equal(await read(mine), '50');
  await until(() => gate.ours && !gate.open, 'the end of all connections');
  assert.equal(gate.cut, 0);
});

test('a name that is forgotten: its catalog still comes, then the word that nobody can be asked, and it can be used again', async (t) => {
  const collector = await startCollector(t), silent = await startGate(t, postgres.url);
  silent.silent = true;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import pg from 'pg'; import { forgetReader, readWithPg } from './dist/preload/reader.js';
    const use = (db, url = process.env.DATABASE_URL) => readWithPg(db, new pg.Client(url));
    use('a'); forgetReader('a');
    use('b'); forgetReader('b'); use('b');
    use('silent, forgotten', process.env.SILENT); forgetReader('silent, forgotten');
    use('silent', process.env.SILENT);
    process.once('message', () => { use('a'); });
    setInterval(() => {}, 1_000);`],
  { stdio: ['ignore', 'inherit', 'pipe', 'ipc'], env: { ...process.env, BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token, DATABASE_URL: postgres.url, SILENT: silent.url } });
  t.after(() => stopTree(child));
  const told = (name) => collector.events.filter(({ db }) => db === name).map((event) => event.t);
  await until(() => told('a').length === 2 && told('b').length === 2, 'both names');
  assert.deepEqual([told('a'), told('b')], [['catalog', 'gone'], ['catalog', 'catalog']]);
  assert.deepEqual(await collector.ask({ do: 'read', db: 'b', cell }), { value: '50' });
  child.send('again');
  await until(() => told('a').length === 3, 'the catalog again');
  assert.deepEqual([told('a'), await collector.ask({ do: 'read', db: 'a', cell })], [['catalog', 'gone', 'catalog'], { value: '50' }]);

  // The one that nobody has forgotten began later and is asked a second time. The other one is not.
  await until(() => silent.opened === 3, 'the second time');
  assert.deepEqual([told('silent, forgotten'), told('silent')], [['gone'], []]);
  await until(() => silent.opened === 4, 'the third time', allowed(30_000));
});
