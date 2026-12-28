import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { HistoryStore } from '../dist/collector/store.js';
import { runScript, startApp, until } from './support/app.mjs';

const file = 'test/fixtures/drizzle-sqlite-app.mjs';
let app;

before(async () => { app = await startApp([process.execPath, file]); });
after(() => app?.stop());

async function visit(route, id = 'u3') {
  const { requestId, status, body } = await app.get(`/${route}?id=${id}`);
  assert.equal(status, 200, body);
  await until(() => app.events.some((event) => event.t === 'response' && event.id === requestId), `the events of /${route}`);
  const events = app.events.filter((event) => event.requestId === requestId), sql = events.filter(({ t }) => t === 'sql');
  return { requestId, answer: JSON.parse(body), sql, objects: events.filter(({ t }) => t === 'objects'), tx: app.events.filter(({ t, tx }) => t === 'tx' && sql.some((one) => one.tx === tx)) };
}

for (const name of ['awaited', 'returned', 'atOnce', 'all', 'shared', 'prepared', 'executed', 'updated', 'inserted', 'deleted', 'raw', 'rawGet', 'relational', 'relationalNow', 'forms']) {
  test(`${name}: 20 parallel requests keep their line and request`, async () => {
    const line = name === 'executed' ? 'prepared' : name, hits = await Promise.all(Array.from({ length: 20 }, (_, n) => visit(name, `u${n}`)));
    for (const [n, { sql }] of hits.entries()) {
      assert.equal(sql.length, 1);
      if (name !== 'shared') assert.ok(sql[0].params.some((value) => String(value).endsWith(`u${n}`)));
      assert.deepEqual(sql[0].site, { file, line: app.lineOf(line) });
      assert.equal(sql[0].via, name.startsWith('raw') ? null : 'drizzle');
    }
  });
}

test('the names of the code, and what it makes of a number', async () => {
  const shown = ({ sql: [{ fields }] }) => fields.map(({ codeName, name, as }) => [codeName, name, as]);
  assert.deepEqual(shown(await visit('awaited')), [['id', 'user_id', undefined], ['coins', 'coin_balance', undefined], ['isAdmin', 'is_admin', 'flag'], ['joinedAt', 'joined_at', 'seconds'],
    ['seenAt', 'seen_at', 'ms'], ['settings', 'settings', undefined], ['code', 'code', undefined], ['score', 'score', undefined]]);
  assert.deepEqual(shown(await visit('forms')), [['admin', 'is_admin', 'flag'], ['joined', 'joined_at', 'seconds'], ['seen', 'seen_at', 'ms'], ['other', 'code', undefined]]);
  assert.deepEqual(shown(await visit('inserted')).map(([name]) => name), ['id', 'userId', 'isPaid']);
  assert.deepEqual(shown(await visit('rawGet')), [[null, 'id', undefined]]);
});

test('relational queries come as objects too, with the tables they belong to', async () => {
  const { objects: [event], sql: [query], answer } = await visit('relational');
  assert.deepEqual([event.db, event.model, event.action, event.site], [query.db, 'users', 'findFirst', query.site]);
  assert.deepEqual(event.result, { ...answer, settings: { omitted: true }, code: { omitted: true } });
  const { models } = app.events.findLast(({ t }) => t === 'models');
  assert.deepEqual(models.users.fields.map(({ column, type }) => [column, type]), [['user_id', 'text'], ['coin_balance', 'integer'], ['is_admin', 'flag'], ['joined_at', 'seconds'], ['seen_at', 'ms'],
    ['settings', 'json'], ['code', 'json'], ['score', 'real'], ['orders', 'orders']]);
});

test('what was read, in the history: the value of the code beside what the database holds', async () => {
  const { requestId } = await visit('awaited', 'u5'), other = await visit('relational', 'u5'), store = new HistoryStore();
  await until(() => app.events.some(({ t }) => t === 'catalog'), 'the catalog');
  await store.add(app.events, 'run');
  await store.settled();
  for (const id of [requestId, other.requestId]) {
    const reads = store.reads([id]).filter(({ cell }) => cell.key?.user_id === 'u5'), of = (name) => reads.filter(({ codeName }) => codeName === name).map(({ value, stored }) => [value, stored]);
    assert.ok(of('isAdmin').length && of('isAdmin').every((one) => String(one) === 'true,1'), JSON.stringify(of('isAdmin')));
    for (const [value, stored] of of('joinedAt')) assert.deepEqual([value, stored], ['2026-12-27T09:00:00.000Z', '1798362000']);
    for (const [value, stored] of of('seenAt')) assert.deepEqual([value, stored], ['2026-12-27T09:00:00.007Z', '1798362000007']);
  }
});

test('a transaction, and one inside of it that is taken back', async () => {
  const { sql, tx, answer } = await visit('transaction', 'u7');
  assert.deepEqual(answer, { coins: 107 });
  assert.deepEqual(sql[0].site, { file, line: app.lineOf('inside') });
  assert.deepEqual([new Set(sql.map((one) => one.tx)).size, sql.length], [1, 3]);
  assert.deepEqual(tx.map(({ state }) => state), ['savepoint', 'rollback-to', 'commit']);
});

test('errors keep the line of their query, also when the statement could not be prepared', async () => {
  const { sql } = await visit('errors'), failures = sql.filter(({ error }) => error);
  const lineOf = (text) => failures.filter(({ error }) => error.message.includes(text)).map(({ site }) => site?.line);
  assert.equal(failures.length, 5);
  assert.equal(lineOf('UNIQUE')[1], app.lineOf('broken'));
  assert.equal(lineOf('no such column')[1], app.lineOf('unprepared'));
  assert.ok(sql.every(({ site }) => site?.file === file));
});

test('a query that could not be built says nothing about the next one', async () => {
  const { sql } = await visit('leftOver');
  assert.deepEqual(sql.map(({ site, via }) => [site.line, via]), [[app.lineOf('leftOver'), null]]);
});

test('the app sees the same with and without the tool', async () => {
  const [watched, plain] = [await runScript('drizzle-sqlite-app.mjs', { watch: true }), await runScript('drizzle-sqlite-app.mjs')];
  // The text that is added to Drizzle's own files moves what stands behind it in the same line.
  const withoutColumns = (seen) => JSON.parse(JSON.stringify(seen).replaceAll(/(query-promise\.js:\d+):\d+/g, '$1'));
  assert.deepEqual(withoutColumns(watched), withoutColumns(plain));
  assert.match(plain.errors[2].stack, /drizzle-sqlite-app\.mjs/);
});
