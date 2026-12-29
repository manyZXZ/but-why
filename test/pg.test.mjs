import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { build } from 'esbuild';
import { hooksRunInThread } from '../dist/preload/loader.js';
import { txWord } from '../dist/preload/pg.js';
import { runScript, startApp, until } from './support/app.mjs';
import { startPostgres } from './support/postgres.mjs';

const fixture = 'test/fixtures/pg-app.mjs';
let db;
let env;
let app;

before(async () => {
  db = await startPostgres();
  env = { DATABASE_URL: db.url };
  for (const table of ['things', 'notes']) await db.sql(`create table ${table} (id int primary key, name text)`);
  app = await startApp([process.execPath, fixture], { env });
});
after(async () => {
  await app?.stop();
  await db?.stop();
});

/** Opens a path and waits for all that the tool sends about it: `sql` and `tx` events in their order. */
async function visit(address, from = app) {
  const answer = await from.get(address);
  assert.equal(answer.status, 200, answer.body);
  const isMine = (type) => (event) => event.t === type && event.id === answer.requestId;
  await until(() => from.events.some(isMine('response')), `the end of ${address}`);
  const events = from.events.slice(from.events.findIndex(isMine('request')), from.events.findIndex(isMine('response')));
  const sql = events.filter((event) => event.t === 'sql' && event.requestId === answer.requestId);
  return { ...answer, sql, tx: events.filter((event) => event.t === 'tx') };
}
const states = (events) => events.map(({ state }) => state);

test('the app sees the same with and without the tool', async () => {
  const run = async (options) => {
    await db.sql('truncate things');
    return runScript('pg-behaviour.mjs', { env, ...options });
  };
  const events = [];
  const watched = await run({ watch: true, events });
  const plain = await run({});
  assert.deepEqual(watched, plain);
  assert.equal(plain.unhandled.length, 3);
  assert.equal(plain['the same key again'].code, '23505');
  assert.match(plain['the same key again'].stack, /pg-behaviour\.mjs/);
  assert.deepEqual(events.filter(({ text }) => /^insert into "?things/.test(text)).map(({ rowCount, error }) => rowCount ?? error?.code ?? 'several').join(' '),
    `${'1 '.repeat(14)}several 23505 23505 23505 08P01 1 1 1 1`, 'each insert once; the query object is left alone');
});

test('the end of a transaction is reported correctly', async () => {
  const visits = [await visit('/commit'), await visit('/rollback'), await visit('/failed-commit')];
  assert.deepEqual(visits.flatMap(({ tx }) => states(tx)), ['commit', 'rollback', 'rollback']);
  assert.equal(JSON.parse(visits[2].body), 'ROLLBACK', 'what Postgres makes of a COMMIT after an error');
  for (const { sql, tx } of visits) assert.deepEqual(sql.map((event) => event.tx), [tx[0].tx]);
  assert.equal(new Set(visits.map(({ tx }) => tx[0].tx)).size, 3);
  assert.deepEqual(visits[2].sql[0].error, { code: '42703', message: 'column "nope" does not exist' });
});

test('savepoints keep the transaction open, their names are as Postgres sees them', async () => {
  const { tx } = await visit('/savepoints');
  assert.deepEqual(tx.map(({ state, savepoint }) => [state, savepoint]), [['savepoint', 'My "Point'], ['savepoint', 'mixed'], ['rollback-to', 'My "Point'],
    ['savepoint', 'mixed'], ['rollback-to', 'mixed'], ['release', 'mixed'], ['commit', null]]);
  assert.equal(new Set(tx.map((event) => event.tx)).size, 1);
});

test('COMMIT AND CHAIN starts the next transaction', async () => {
  const { sql, tx } = await visit('/chain');
  assert.deepEqual(states(tx), ['commit', 'commit']);
  assert.deepEqual(sql.map((event) => event.tx), tx.map((event) => event.tx));
  assert.notEqual(tx[0].tx, tx[1].tx);
});

test('a lost connection takes its transaction back', async () => {
  const { sql, tx } = await visit('/lost');
  assert.deepEqual(states(tx), ['rollback']);
  assert.equal(sql.find(({ text }) => text.startsWith('start')).tx, tx[0].tx);
});

test('several statements in one text: no count, the last result, and the transaction in between', async () => {
  const { sql, tx } = await visit('/several');
  assert.deepEqual(states(tx), ['commit']);
  assert.equal(sql.length, 1);
  assert.deepEqual([sql[0].tx, sql[0].rowCount, sql[0].rows, sql[0].fields.map(({ name }) => name)], [tx[0].tx, null, [[2, 3]], ['b', 'c']]);
});

test('words of a transaction', () => {
  const words = { 'start transaction isolation level serializable': 'begin', ' -- why\n COMMIT;': 'commit', End: 'commit', 'abort work': 'rollback', 'ROLLBACK': 'rollback',
    'release a': 'release', 'commit prepared \'x\'': undefined, 'rollback prepared \'x\'': undefined, 'select 1': undefined, 'begins': undefined, 'update t set a = \'commit\'': undefined };
  for (const [text, state] of Object.entries(words)) assert.equal(txWord(text)?.state, state, text);
  const names = { 'savepoint A': 'a', 'release a': 'a', 'RELEASE SAVEPOINT "My ""Point";': 'My "Point', 'rollback to savepoint B': 'b', 'rollback work to b;': 'b', 'commit': null };
  for (const [text, name] of Object.entries(names)) assert.equal(txWord(text).savepoint, name, text);
});

test('a connection with a search path of its own: known as well as Postgres knows it', async () => {
  const { sql } = await visit('/search-path');
  const start = '"$user", public';
  const asked = sql.flatMap(({ text, fields, rows, ownPath }) => (fields[0]?.name === 'path' ? [{ text, path: rows[0][0], own: ownPath === true }] : []));
  assert.ok(asked.length > 90);
  assert.ok(asked.filter(({ path }) => path !== start).length > 35);
  assert.deepEqual(asked.filter(({ path, own }) => own !== (path !== start)), []);

  const other = await visit('/path-of-its-own');
  assert.deepEqual(other.sql.filter(({ fields }) => fields.length).map(({ rows, ownPath }) => [rows[0][0], ownPath]), [['a', true], ['a', true]], 'set where it connects');
});

test('10,000 rows: 200 are kept', async () => {
  const { body, sql: [e] } = await visit('/many');
  assert.equal(body, '10000');
  assert.equal(e.rows.length, 200);
  assert.equal(e.truncated, true);
  assert.equal(e.rowCount, 10_000);
});

test('a 5,000 character text is omitted, the row is not cut', async () => {
  const { body, sql: [e] } = await visit('/long');
  assert.equal(body, '5000');
  assert.deepEqual(e.rows[0][1], { omitted: true });
  assert.deepEqual([e.rows[0][0], e.rows[0][2]], [1, 'y'.repeat(2_000)]);
  assert.equal(e.truncated, false);
});

test('secrets in lists, JSON and bytes are told beside the rows, all other values that are left out are not', async () => {
  await db.sql(`create table safes (id int primary key, recovery_codes text[], backup_codes jsonb, api_keys varchar(20)[], config json, token_hash bytea, tags text[], token_age interval);
      insert into safes values (1, '{K7P2-1111,"Q9X4 2222"}', '["B1-SECRET"]', '{key-one-1}', '{"host":"mail.x","password":"horse-1"}', '\\xab01', '{red,blue}', '1 day')`);
  const { sql: [wrote, read], body } = await visit('/secrets');
  assert.ok(body.includes('Q9X4 2222'));
  assert.deepEqual([wrote.params, wrote.secrets, wrote.moreSecrets], [[2, { omitted: true }, '["WRIT-2222"]', { omitted: true }], ['WRIT-1111', 'WRIT-2222'], undefined]);
  assert.deepEqual(read.rows[0], [1, ...Array(7).fill({ omitted: true })]);
  assert.deepEqual([read.secrets, read.moreSecrets], [['K7P2-1111', 'Q9X4 2222', 'B1-SECRET', 'key-one-1', 'horse-1', 'ab01', 'qwE', 'WRIT-1111', 'WRIT-2222'], undefined]);
});

test('at always grows inside a process, also within one millisecond', async () => {
  const { sql } = await visit('/at-once');
  assert.equal(sql.length, 50);
  const times = app.events.flatMap(({ at }) => at ?? []);
  assert.ok(times.every((at, i) => i === 0 || at > times[i - 1]), 'the order of the events is the order of `at`');
  assert.ok(new Set(sql.map(({ at }) => Math.floor(at))).size < 50, 'some of them ended in the same millisecond');
});

test('20 requests at once over one connection: every query keeps its line and its request, also inside a callback', async () => {
  const visits = await Promise.all(Array.from({ length: 20 }, (_, n) => (n % 2 ? visit(`/nested?id=n${n}`) : visit(`/promise?id=p${n}`))));
  const isListener = ({ text }) => text.startsWith('set application_name');
  for (const { id, body, sql } of visits) {
    assert.equal(JSON.parse(body), id);
    const names = id.startsWith('n') ? ['outer', 'inner'] : ['promise'];
    assert.deepEqual(sql.filter((event) => !isListener(event)).map(({ site, params }) => [site, params]), names.map((name) => [{ file: fixture, line: app.lineOf(name) }, [id]]));
  }
  // The pool's `connect` runs it between a query of the pool and the client's: it must not take that call.
  const own = app.events.filter((event) => event.t === 'sql' && isListener(event));
  assert.deepEqual(own.map(({ site }) => site), [{ file: fixture, line: app.lineOf('listener') }]);
});

for (const by of ['pg', 'drizzle']) test(`a connection that ${by} opened for one request does not give that request to later queries`, async () => {
  const opener = await visit(`/open?id=${by}`);
  const siteOf = (name) => ({ file: fixture, line: app.lineOf(name) });
  const listener = opener.sql.find(({ text }) => text.startsWith('set application_name'));
  assert.deepEqual([listener?.site, listener?.via], [siteOf('opened'), null], 'what a listener of the pool sends has its own line');
  await visit(`/events?id=${by}`);
  const find = (name) => app.events.filter(({ t, text }) => t === 'sql' && text.includes(name)).slice(-1).map(({ requestId, site, via }) => [requestId, site, via]);
  assert.deepEqual(find('after_end'), [[null, siteOf('after the end'), null]]);
  assert.deepEqual(find('when_told'), [[null, siteOf('when told'), null]]);
});

test('a client that sends a statement of its own first: each answer goes to its own text', async () => {
  const { body, sql } = await visit('/tenant');
  assert.equal(JSON.parse(body), '23505');
  const own = ["select set_config('app.tenant', '1', false) as name", 1, null];
  const insert = "insert into notes values (10, 'ten') returning name";
  assert.deepEqual(sql.map(({ text, rowCount, error }) => [text, rowCount, error?.code ?? null]), [own, [insert, 1, null], own, [insert, null, '23505']]);
  for (const { site } of sql) assert.deepEqual(site, { file: fixture, line: app.lineOf('insert') });
});

test('every kind of value', async () => {
  const omitted = { omitted: true };
  const local = (iso) => {
    const date = new Date(iso);
    const pad = (n) => String(n).padStart(2, '0');
    const offset = -date.getTimezoneOffset();
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:00.000`
      + `${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  };
  const moment = local('2026-12-27T09:00:00Z');
  const { sql: [read] } = await visit('/types');
  assert.deepEqual(read.rows, [[1, '2.50', '9007199254740993', true, null, 'NaN', moment, omitted, omitted, omitted, omitted]]);
  assert.equal(read.truncated, false);
  const { sql: [given] } = await visit('/params');
  assert.deepEqual(given.params, [moment, '1152921504606846976', omitted, omitted, omitted, null, '2.50', omitted, 'Infinity']);
});

for (const [TZ, offset, moment] of [['Europe/Istanbul', '+03:00', '23:30'], ['America/New_York', '-04:00', '23:30'], ['UTC', '+00:00', '23:30']]) test(`dates in ${TZ}: the text is what the column holds, however the app reads and sends them`, async () => {
  const events = [];
  const { held, calls, same } = await runScript('pg-dates.mjs', { watch: true, env: { ...env, TZ, PGOPTIONS: `-c TimeZone=${TZ}` }, events });
  const rowOf = (how) => events.find(({ text }) => text?.endsWith(`-- ${how}`)).rows[0];
  const own = (time, zone) => `2026-07-27T${time}:00.000${zone}`;
  assert.deepEqual(rowOf('as pg does'), [own('23:30', offset), own('00:00', offset), own(moment, offset)]);
  assert.deepEqual(same, { past: true, future: true });
  const far = events.filter(({ text }) => /-- far, (?:read|sent)$/.test(text)).map(({ params, rows }) => (params.length ? params : rows[0]));
  assert.equal(far.length, 2);
  for (const [past, future] of far) {
    assert.match(past, /^0044-03-15T12:00:00\.000[+-]\d\d:\d\d BC$/);
    assert.equal(future, `12026-07-27T12:00:00.000${offset}`);
  }
  for (const how of ['in UTC', 'in UTC again']) assert.deepEqual(rowOf(how), [own('23:30', '+00:00'), own('00:00', '+00:00'), own(moment, offset)]);
  assert.equal(calls, 2 + 2, 'the parser of the app is asked once');
  assert.deepEqual(rowOf('types of the query').slice(0, 2), [own('23:30', '+00:00'), '2026-07-27']);
  assert.deepEqual(rowOf('strict'), [own('23:30', offset), own('00:00', '+00:00'), own(moment, offset)], 'a parser that throws on another text');

  assert.deepEqual(rowOf('plain'), [own('23:30', offset), own('00:00', '+00:00'), own(moment, offset)]);

  const sent = events.filter(({ text }) => text?.endsWith('-- sent')).map(({ params: [date] }) => date);
  assert.equal(held.length, 2);
  assert.equal(held[0].at === held[1].at, TZ === 'UTC');
  assert.deepEqual(sent.map((date) => ({ at: date.slice(0, 19).replace('T', ' '), day: date.slice(0, 10) })), held);
});

test('two columns with one name: an object keeps the last, a row in order keeps both', async () => {
  const { sql: [object] } = await visit('/same-names');
  assert.deepEqual([object.fields.map(({ name }) => name), object.rows], [['name', 'id'], [['a', 2]]]);
  const { sql: [inOrder] } = await visit('/same-names-in-order');
  assert.deepEqual([inOrder.fields.map(({ name }) => name), inOrder.rows], [['id', 'name', 'id'], [[1, 'a', 2]]]);
});

test('a claimed query goes to its owner, a hidden one only shows in the transaction', async () => {
  const events = [];
  const { asked, pools } = await runScript('pg-claims.mjs', { watch: true, env, events });
  assert.deepEqual(asked.map(([text, values]) => [text, values]), [['begin', []], ['select 1 as hidden', []], ['select $1::int as claimed', [5]], ['commit', []], ['select 2 as own', []],
    ['select $1::int as claimed', [6]], ['select 3 as hidden', []], ['select $1::int as plain', [7]]]);
  assert.ok(asked.every(([, , line]) => typeof line === 'number'), 'the frames begin where the app calls `pg`');
  const [claimed, commit, own, signed, plain, ...more] = events.filter(({ t }) => t === 'sql' || t === 'tx');
  assert.deepEqual([claimed.requestId, claimed.site, claimed.db, claimed.params], ['theirs', { file: 'their.ts', line: 7 }, 'their database', [5]]);
  assert.deepEqual([commit.t, commit.state, commit.tx], ['tx', 'commit', claimed.tx]);
  assert.deepEqual([own.text, own.requestId, own.tx, own.site.file, more], ['select 2 as own', null, null, 'test/fixtures/pg-claims.mjs', []]);
  assert.deepEqual([signed.text, signed.requestId, signed.site, signed.params], ['select $1::int as claimed /* signed */', 'theirs', { file: 'their.ts', line: 7 }, [60]]);
  assert.deepEqual([plain.text, plain.params, plain.rows], ['select $1::int as plain', [70], [[70]]]);
  assert.match(own.db, /^postgres@127\.0\.0\.1:\d+\/postgres$/);
  assert.deepEqual(pools, [null, own.db, own.db], 'the database of a pool is known after its first connection');
});

// The module runs in the moment it is loaded. On older Node versions its text can then still be on its way from the other
// thread, and a map in a file of its own is read when the text arrives. So there only an inline map is sure to be that of the code.
for (const HOW of ['import', 'require']) for (const sourcemap of ['inline', 'linked']) test(`a compiled ES module, by ${HOW}, its map ${sourcemap}: the line of its source`, async () => {
  const CHANGE = hooksRunInThread(process.versions.node) || sourcemap === 'inline' ? 'after it was loaded' : '';
  const source = `interface Answer { n: number }

declare const app: { change(): void; pool: { query(text: string): Promise<{ rows: Answer[] }> } };
app.change();
export const asked = app.pool.query('select 1 as n'); // query
`;
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bw-compiled-')));
  try {
    const [src, DIST] = ['src', 'dist'].map((name) => path.join(folder, name));
    await mkdir(src);
    await writeFile(path.join(src, 'leaf.ts'), source);
    await writeFile(path.join(src, 'entry.ts'), "export { asked } from './leaf.mjs';");
    await build({ entryPoints: ['leaf', 'entry'].map((name) => path.join(src, `${name}.ts`)), outdir: DIST, outExtension: { '.js': '.mjs' },
      format: 'esm', target: 'node22', sourcemap, logLevel: 'error' });
    const events = [];
    assert.deepEqual(await runScript('compiled.cjs', { watch: true, events, env: { ...env, HOW, DIST, CHANGE, BUT_WHY_ROOT: folder } }), [{ n: 1 }]);
    const line = source.split('\n').findIndex((text) => text.endsWith('// query')) + 1;
    assert.deepEqual(events.filter(({ t }) => t === 'sql').map(({ site }) => site), [{ file: 'src/leaf.ts', line }]);
  } finally {
    await rm(folder, { recursive: true, maxRetries: 10 });
  }
});

test('a failing hook leaves the app running', async () => {
  const broken = await startApp([process.execPath, fixture], { env });
  try {
    const response = await broken.get('/failing-value');
    assert.equal(response.status, 200, response.body);
    assert.equal(JSON.parse(response.body), 'fine');
    assert.equal((await broken.get('/commit')).status, 200);
    const offLines = broken.output.join('').split('\n').filter((line) => line.startsWith('but-why:'));
    assert.equal(offLines.length, 1);
    assert.match(offLines[0], /not for you/);
  } finally {
    await broken.stop();
  }
});
