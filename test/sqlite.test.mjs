import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { runScript, startApp, until } from './support/app.mjs';

const fixture = 'test/fixtures/sqlite-app.mjs';
let folder;
let app;
let ways;

before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'but-why-sqlite-'));
  app = await startApp([process.execPath, fixture], { env: { DATABASE_FILE: path.join(folder, 'app.db') } });
  ways = await visit('/ways');
});
after(async () => {
  await app?.stop();
  await rm(folder, { recursive: true, force: true, maxRetries: 5 });
});

/** Opens a path and waits for all that the tool sends about it: `sql` and `tx` events in their order. */
async function visit(address) {
  const answer = await app.get(address);
  assert.equal(answer.status, 200, answer.body);
  const isMine = (type) => (event) => event.t === type && event.id === answer.requestId;
  await until(() => app.events.some(isMine('response')), `the end of ${address}`);
  const events = app.events.slice(app.events.findIndex(isMine('request')), app.events.findIndex(isMine('response')));
  const sql = events.filter((event) => event.t === 'sql' && event.requestId === answer.requestId);
  return { ...answer, body: JSON.parse(answer.body), sql, tx: events.filter((event) => event.t === 'tx') };
}
const states = (events) => events.map(({ state }) => state);

test('the app sees the same with and without the tool', async () => {
  const events = [], watched = await runScript('sqlite-behaviour.mjs', { watch: true, events }), plain = await runScript('sqlite-behaviour.mjs');
  // Inside of an error that a function of the app throws while SQL calls it, one line of the tool stands between lines of the app.
  for (const name of Object.keys(watched).filter((one) => one.includes('a function that'))) {
    const lines = watched[name].stack.split('\n');
    assert.equal(lines.filter((line) => line.endsWith('at the tool')).length, 1, name);
    watched[name].stack = lines.filter((line) => !line.endsWith('at the tool')).join('\n');
  }
  // The text that is added to Drizzle's own files moves what stands behind it in the same line.
  const withoutColumns = (seen) => JSON.parse(JSON.stringify(seen).replaceAll(/(query-promise\.js:\d+):\d+/g, '$1'));
  assert.deepEqual(withoutColumns(watched), withoutColumns(plain));
  assert.equal(plain['c.db: the same key'].code, 'SQLITE_CONSTRAINT_UNIQUE');
  assert.match(plain['c.db: the same key'].stack, /^[^\n]*\n\s+at [^\n]*sqlite-behaviour\.mjs/);
  assert.match(plain['c.db: busy'].message, /busy/);
  assert.deepEqual(plain['c.db: transaction inside'][0], true);
  assert.ok(events.filter(({ t }) => t === 'sql').length > 150);
  assert.ok(plain.logged.length > 2 && plain.logged.every((text) => !/pragma_|sqlite_master/.test(text)), 'the function that hears every statement hears none of the tool');
});

test('every way to run a statement: its line, parameters, columns and rows', () => {
  const { sql } = ways, at = (name) => sql.find(({ site }) => site?.line === app.lineOf(name));
  const main = (table, column) => ({ schema: 'main', table, column });
  const shown = ({ params, names, fields, rows, rowCount }) => ({ params, ...(names && { names }), fields: fields.map(({ name, from }) => (from ? [name, Object.values(from).join('.')] : name)), rows, rowCount });
  assert.ok(at('get').fields.every(({ tableId, columnId, codeName }) => tableId === 0 && columnId === 0 && codeName === null));
  assert.deepEqual(at('get').fields[0].from, main('notes', 'id'));
  assert.deepEqual(shown(at('get')), { params: [1], fields: [['id', 'main.notes.id'], ['name', 'main.notes.name'], ['n', 'main.notes.n']], rows: [[1, 'ways', 1]], rowCount: 1 });
  assert.deepEqual(shown(at('all')), { params: ['ways', 'x'], names: ['name', 'other'], fields: [['n', 'main.notes.n'], ['name', 'main.notes.name']], rows: [[1, 'ways']], rowCount: 1 });
  assert.deepEqual(shown(at('mixed')), { params: [1, 99, 1], names: ['', '', 'n'], fields: [['name', 'main.notes.name']], rows: [['ways']], rowCount: 1 });
  assert.deepEqual(shown(at('iterate')), { params: ['ways'], fields: [['id', 'main.notes.id']], rows: [[1]], rowCount: 1 });
  assert.deepEqual(shown(at('twice')), { params: [1], fields: [['id', 'main.notes.name']], rows: [['ways']], rowCount: 1 });
  assert.deepEqual(shown(at('pluck')), { params: [1], fields: [['name', 'main.notes.name']], rows: [['ways']], rowCount: 1 });
  assert.deepEqual(shown(at('raw')), { params: [1], fields: [['id', 'main.notes.id'], ['name', 'main.notes.name'], 'id'], rows: [[1, 'ways', 2]], rowCount: 1 });
  assert.deepEqual(shown(at('expand')), { params: [1], fields: [['id', 'main.notes.id'], 'id', ['id', 'main.parts.id']], rows: [[1, 1, null]], rowCount: 1 });
  assert.deepEqual(shown(at('view')), { params: [1], fields: [['title', 'main.notes.name']], rows: [['ways']], rowCount: 1 });
  assert.deepEqual(shown(at('values')), { params: [], fields: ['big', 'bytes', 'none', 'real'], rows: [['9007199254740993', { omitted: true }, null, 1.5]], rowCount: 1 });
  assert.deepEqual(shown(at('exec')), { params: [], fields: [], rows: [], rowCount: null });
  assert.deepEqual(shown(at('pragma')), { params: [], fields: ['user_version'], rows: [[0]], rowCount: 1 });
  assert.notEqual(at('memory').db, at('get').db);
  assert.ok(sql.every(({ dialect, via }) => dialect === 'sqlite' && via === null));
});

test('how many rows were written, and the number of a new one', async () => {
  const { sql } = await visit('/counts');
  assert.deepEqual(sql.map(({ text, rowCount, newId }) => [text.split(' ')[0], rowCount, newId === undefined ? 'no number' : typeof newId]), [
    ['insert', 1, 'string'], ['insert', 2, 'no number'], ['insert', 1, 'no number'], ['update', 2, 'no number'], ['update', 0, 'no number'],
    ['insert', null, 'no number'], ['update', 0, 'no number'], ['update', 2, 'no number'], ['delete', 2, 'no number'], ['insert', 1, 'string']]);
  assert.equal(sql[9].newId, String(Number(sql[5].rows[0][0]) + 1));
});

test('errors, also of a text that cannot be prepared, and of one whose first statement was saved', async () => {
  const { body, sql } = await visit('/errors');
  assert.deepEqual(body, ['SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_ERROR', 'SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_ERROR', 'Too few parameter values were provided']);
  assert.deepEqual(sql.map(({ error, rowCount }) => [error && (error.code ?? error.message), rowCount]), [['SQLITE_CONSTRAINT_UNIQUE', null], ['SQLITE_ERROR', null],
    [null, null], ['SQLITE_CONSTRAINT_UNIQUE', null], ['SQLITE_ERROR', null], ['Too few parameter values were provided', null]]);
  assert.equal(sql[0].error.message, 'UNIQUE constraint failed: notes.name');
  assert.deepEqual(sql[0].site, { file: fixture, line: app.lineOf('save') });
});

test('transactions of the library, one inside of another too', async () => {
  const { sql, tx } = await visit('/transactions');
  assert.deepEqual(states(tx), ['commit', 'commit', 'rollback', 'savepoint', 'rollback-to', 'release', 'savepoint', 'release', 'commit']);
  assert.equal(sql.length, 6, 'the words are not sent as queries');
  const all = [...new Set(tx.map((event) => event.tx))];
  assert.equal(all.length, 4);
  assert.deepEqual(sql.map((event) => all.indexOf(event.tx)), [0, 1, 2, 3, 3, 3]);
});

test('transactions by hand', async () => {
  const { sql, tx } = await visit('/by-hand');
  assert.deepEqual(tx.map(({ state, savepoint }) => [state, savepoint]), [['savepoint', 'my point'], ['release', 'my point'], ['commit', null], ['commit', null], ['rollback', null],
    ['savepoint', 'first'], ['release', 'first'], ['commit', null]]);
  assert.deepEqual(sql.map((event) => tx.findLastIndex((one) => one.tx === event.tx)), [2, 3, 7]);
});

test('a transaction that SQLite ends by itself, or not although it was asked to', async () => {
  const { body, sql, tx } = await visit('/taken-back');
  assert.deepEqual(body, ['SQLITE_CONSTRAINT_FOREIGNKEY', true, 'SQLITE_CONSTRAINT_UNIQUE', false]);
  assert.deepEqual(states(tx), ['rollback', 'rollback']);
  assert.deepEqual(sql.map((event) => tx.findIndex((one) => one.tx === event.tx)), [0, 0, 1, 1]);
  const closed = await visit('/closed');
  assert.deepEqual([states(closed.tx), closed.sql[0].tx], [['rollback'], closed.tx[0].tx]);
});

test('10,000 rows: 200 are kept, and long texts are left out', async () => {
  const { body, sql: [iterated, all] } = await visit('/many');
  assert.deepEqual(body, [10_000, 10_000]);
  assert.deepEqual([iterated.rows.length, iterated.rows[199], iterated.truncated, iterated.rowCount], [200, [200, 'x'], true, 10_000]);
  assert.deepEqual([all.rows.length, all.rows[0], all.truncated, all.rowCount], [200, [1, { omitted: true }], true, 10_000]);
});

test('secrets in bytes and long texts are told beside the rows, all other values that are left out are not', async () => {
  const { body, sql } = await visit('/secrets'), told = sql.filter(({ text }) => /^(?:update|select)/.test(text)).map(({ rows, params, secrets, moreSecrets }) => ({ rows, params, secrets, moreSecrets })), omitted = { omitted: true };
  assert.deepEqual(body, [1, 1]);
  assert.deepEqual(told, [{ rows: [], params: [omitted, omitted], secrets: ['ab02', 'qwI'], moreSecrets: true }, { rows: [[1, omitted, omitted]], params: [], secrets: ['ab02', 'qwI'], moreSecrets: undefined },
    { rows: [[1, omitted]], params: [], secrets: undefined, moreSecrets: true }]);
});

test('a database behind a proxy', async () => {
  const { sql } = await visit('/lazy');
  assert.deepEqual(sql.map(({ site, db }) => [site.line, db]), [[app.lineOf('lazy'), ways.sql[0].db]]);
});

test('a statement that has other columns since its table was changed', async () => {
  const { sql } = await visit('/changed');
  const { fields, rows } = sql.find(({ site }) => site.line === app.lineOf('more'));
  assert.deepEqual(fields.map(({ name }) => name), ['id', 'note_id', 'more']);
  assert.equal(rows[0][2], 'm');
});

test('20 requests at once: every query keeps its line and its request', async () => {
  const visits = await Promise.all(Array.from({ length: 20 }, (_, n) => visit(`/slow?id=${n}`)));
  for (const { id, body, sql } of visits) {
    assert.equal(body, `slow ${id}`);
    assert.deepEqual(sql.map(({ site, params }) => [site, params]), [['before', [1]], ['save', [`slow ${id}`, 1]], ['after', [`slow ${id}`]]].map(([name, params]) =>
      [{ file: fixture, line: app.lineOf(name) }, params]));
  }
});

test('the library is named with its version', () => {
  assert.ok(app.events.some(({ t, name, known }) => t === 'watching' && /^better-sqlite3 \d+\.\d+\.\d+/.test(name) && known));
});
