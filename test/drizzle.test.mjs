import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { HistoryStore } from '../dist/collector/store.js';
import { runScript, startApp, until, watchedEnv } from './support/app.mjs';
import { startPostgres } from './support/postgres.mjs';

const file = 'test/fixtures/drizzle-app.mjs';
const range = (n) => [...Array(n).keys()];

let postgres, app;

before(async () => {
  postgres = await startPostgres();
  await postgres.sql(`
    create type role as enum ('member', 'admin');
    create table users (user_id text primary key, name text, coin_balance integer not null, role role not null default 'member',
      joined_at timestamptz, settings jsonb, bio text, pause interval);
    create schema shop;
    create table shop.orders (id integer primary key, user_id text not null, total numeric(10, 2) not null, placed_at timestamp);
    create table notes (id text primary key, body text);
    create schema tenant_b;
    create table tenant_b.notes (like notes including all);
    insert into tenant_b.notes values ('b1', 'of tenant b');
    insert into users select 'u' || n, 'Name ' || n, 100 + n, 'admin', '2026-12-27 12:00:00+03', '{"theme": "dark"}', null, '1 day'
      from generate_series(0, 24) n;
    insert into shop.orders select n, 'u' || n % 25, 10.50, '2026-12-27 09:00:00' from generate_series(0, 249) n;`);
  app = await startApp([process.execPath, file], { env: { DATABASE_URL: postgres.url } });
});

after(async () => {
  await app?.stop();
  await postgres?.stop();
});

/** Opens a route and returns what the tool sent for it. */
async function visit(route, id = 'u3') {
  const { requestId, status, body } = await app.get(`/${route}?id=${id}`);
  await until(() => app.events.some((e) => e.t === 'response' && e.id === requestId), `the events of /${route}`);
  const events = app.events.filter((e) => e.requestId === requestId);
  const sql = events.filter((e) => e.t === 'sql');
  return { status, answer: JSON.parse(body), requestId, sql, objects: events.filter((e) => e.t === 'objects'),
    tx: app.events.filter((e) => e.t === 'tx' && sql.some(({ tx }) => tx === e.tx)) };
}

const namesOf = ({ sql }) => sql[0].fields.map((field) => field.codeName);

for (const name of ['awaited', 'returned', 'executed', 'selected', 'shared', 'prepared', 'raw', 'recovered', 'proxied', 'later']) {
  test(`${name}: 20 parallel requests keep their line and request`, async () => {
    const hits = await Promise.all(range(20).map((n) => app.get(`/${name}?id=u${n}`)));
    for (const { id, requestId, status } of hits) {
      assert.equal(status, 200);
      await until(() => app.events.some((e) => e.t === 'response' && e.id === requestId), 'the answer');
      const [e, ...others] = app.events.filter((e) => e.t === 'sql' && e.requestId === requestId);
      assert.deepEqual(others, []);
      if (name !== 'shared') assert.ok(e.params.includes(id));
      assert.equal(e.via, 'drizzle');
      assert.deepEqual(e.site, { file, line: app.lineOf(name) });
    }
  });
}

test('a class for all tables: its queries belong to the lines that called it, every other one to its own', async () => {
  const routes = ['findUser', 'findNote', 'firstUser', 'firstNote', 'awaited', 'returned', 'executed', 'selected', 'raw', 'signed', 'relational', 'wrapped'], ids = {};
  for (const route of routes) ids[route] = (await visit(route)).requestId;
  const store = new HistoryStore();
  await store.add(app.events, 'run');
  await store.settled();
  for (const route of routes) {
    const site = { file, line: app.lineOf(route) };
    assert.deepEqual(store.request(ids[route]).queries, [site], route);
    for (const read of store.reads([ids[route]])) assert.deepEqual(read.site, site, route);
  }
});

test('a shared query that a job runs after the answer belongs to no request', async () => {
  await visit('leave', 'u6');
  await visit('work');
  const sent = app.events.filter((e) => e.t === 'sql' && e.site?.line === app.lineOf('left'));
  assert.deepEqual(sent.map((e) => [e.requestId, e.via, e.params.at(-1)]), [[null, 'drizzle', 'u6']]);
});

test('the names of the code come with the columns', async () => {
  assert.deepEqual(namesOf(await visit('executed')), ['customer']);
  assert.deepEqual(namesOf(await visit('prepared')), ['who', 'balance']);
  assert.deepEqual(namesOf(await visit('nested')), ['customer', 'number', 'total', 'twice']);
  assert.deepEqual(namesOf(await visit('returning')), ['now', 'who']);
  assert.deepEqual(namesOf(await visit('joined')),
    ['id', 'userId', 'total', 'placedAt', 'id', 'name', 'coins', 'role', 'joinedAt', 'settings', 'bio', 'pause']);
  assert.deepEqual(namesOf(await visit('first')), ['coins', 'twice']);
  assert.deepEqual(namesOf(await visit('raw')), [null]);
});

test('a client class of the app that signs each query: the text as it was sent, and the names', async () => {
  const signed = await visit('signed');
  const [{ text, params, via, site }, ...others] = signed.sql;
  assert.deepEqual(others, []);
  assert.match(text, /^select .* \/\* own \*\/$/);
  assert.deepEqual([params, via, site, namesOf(signed)], [['u3'], 'drizzle', { file, line: app.lineOf('signed') }, ['who', 'balance']]);
});

test('a relational query: its rows, the rows inside them, and the tables they belong to', async () => {
  const { sql, objects, requestId, answer } = await visit('relational', 'u4');
  const [{ at, stack, ...event }] = objects;
  assert.ok(at > sql[0].at);
  const order = { userId: 'u4', total: '10.5', placedAt: '2026-12-27T09:00:00.000Z', customer: { coins: answer[0].coins } };
  assert.deepEqual(event, {
    t: 'objects', via: 'drizzle', db: sql[0].db, tx: null, model: 'users', action: 'findMany', args: {}, truncated: false, error: null,
    requestId, site: { file, line: app.lineOf('relational') },
    result: [{ id: 'u4', name: 'Name 4', coins: answer[0].coins, role: 'admin', joinedAt: '2026-12-27T09:00:00.000Z', settings: { omitted: true },
      bio: answer[0].bio, pause: { omitted: true }, orders: answer[0].orders.map(({ id }) => ({ id, ...order })) }],
  });
  assert.equal(objects.length, 1);
  assert.equal(stack[0].line, app.lineOf('relational'));
  assert.equal(event.result[0].orders.length, 10);

  const column = (name, column, type, kind = 'scalar') => ({ name, column, kind, type, labels: null });
  const relation = (name, type) => ({ name, column: name, kind: 'object', type, labels: null });
  const [models, ...others] = app.events.filter((e) => e.t === 'models');
  assert.deepEqual(others, []);
  assert.ok(app.events.indexOf(models) < app.events.findIndex((e) => e.t === 'objects'));
  assert.deepEqual(models, { t: 'models', db: sql[0].db, models: {
    users: { schema: null, table: 'users', fields: [column('id', 'user_id', 'text'), column('name', 'name', 'text'), column('coins', 'coin_balance', 'integer'),
      column('role', 'role', 'role', 'enum'), column('joinedAt', 'joined_at', 'timestamp with time zone'), column('settings', 'settings', 'jsonb'),
      column('bio', 'bio', 'text'), column('pause', 'pause', 'interval'), relation('orders', 'orders')] },
    orders: { schema: 'shop', table: 'orders', fields: [column('id', 'id', 'integer'), column('userId', 'user_id', 'text'),
      column('total', 'total', 'numeric(10, 2)'), column('placedAt', 'placed_at', 'timestamp'), relation('customer', 'users')] },
    notes: { schema: null, table: 'notes', fields: [column('id', 'id', 'text'), column('body', 'body', 'text')] },
  } });
});

test('findFirst: one row, or none', async () => {
  const [{ action, result }] = (await visit('first')).objects;
  assert.deepEqual([action, Object.keys(result)], ['findFirst', ['coins', 'twice']]);
  const [nobody] = (await visit('nobody')).objects;
  assert.deepEqual([nobody.action, nobody.result], ['findFirst', null]);
});

test('a relational query in a transaction names the same database', async () => {
  const { sql, objects: [{ db, model, result }] } = await visit('inTransaction', 'u7');
  assert.deepEqual([db, model, result.userId], [sql[0].db, 'orders', 'u7']);
});

test('a relational query on a connection with a search path of its own says so', async () => {
  const { answer, sql, objects } = await visit('tenant');
  assert.deepEqual(answer, [{ id: 'b1', body: 'of tenant b' }]);
  assert.deepEqual([sql.at(-1).ownPath, objects.map(({ model, result, ownPath }) => [model, result, ownPath])], [true, [['notes', answer, true]]]);
  assert.ok((await visit('relational')).objects.every((event) => !('ownPath' in event)), 'the transaction is over');

  const both = (await visit('tenants')).objects;
  assert.equal(both.length, 2);
  for (const { result, ownPath } of both) assert.equal(ownPath, result.some(({ body }) => body === 'of tenant b') || undefined);
  assert.equal(both.filter(({ ownPath }) => ownPath).length, 1);
});

test('two inner transactions side by side: which savepoint is done, and which one the first goes back to', async () => {
  const { answer, sql, tx } = await visit('sideBySide');
  assert.deepEqual(answer, [{ id: 'side-3' }], 'the row of the second one is gone too');
  assert.deepEqual(tx.map(({ state, savepoint }) => [state, savepoint]),
    [['savepoint', 'sp1'], ['savepoint', 'sp1'], ['release', 'sp1'], ['rollback-to', 'sp1'], ['commit', null]]);
  assert.equal(new Set([...tx, ...sql].map((event) => event.tx)).size, 1);
});

test('raw SQL works where the tool cannot: in a process with frozen built-in objects', async () => {
  const NODE_OPTIONS = `${watchedEnv({}, '').NODE_OPTIONS} --frozen-intrinsics`;
  assert.deepEqual(await runScript('frozen.mjs', { watch: true, env: { DATABASE_URL: postgres.url, NODE_OPTIONS } }), [{ n: 1 }]);
});

test('a client class of the app is used once for each connection', async () => {
  const { answer, sql, objects } = await visit('owned');
  assert.deepEqual([answer, objects[0].db], [{ id: 'u3', made: 1 }, sql[0].db]);
});

test('200 objects are kept, counted with the rows inside', async () => {
  const { answer, objects: [{ result, truncated }] } = await visit('everything');
  assert.equal(answer.length, 25);
  assert.equal(truncated, true);
  assert.equal(result.reduce((sum, user) => sum + 1 + user.orders.length, 0), 200);
});

test('a text of 5,000 characters is omitted, and JSON that is a text', async () => {
  await postgres.sql(`update users set bio = repeat('x', 5000), settings = '"dark"' where user_id = 'u24'`);
  const { objects: [{ result, truncated }] } = await visit('relational', 'u24');
  assert.deepEqual([result[0].bio, result[0].settings, truncated], [{ omitted: true }, { omitted: true }, false]);
});

test('a secret in the JSON of a relational query is told beside its rows', async () => {
  await postgres.sql(`update users set settings = '{"theme": "dark", "smtp": {"password": "horse-1"}}' where user_id = 'u23'`);
  const { sql, objects: [event] } = await visit('relational', 'u23');
  assert.deepEqual([event.result[0].settings, event.secrets, sql[0].secrets], [{ omitted: true }, ['horse-1'], ['horse-1']]);
  assert.ok(!JSON.stringify([event.result, sql[0].rows]).includes('horse-1'));
});

test('a second schema for the same database joins the first, and is sent once', async () => {
  const sent = () => app.events.filter((e) => e.t === 'models');
  const [first] = sent();
  await visit('other');
  await visit('other');
  await visit('first');
  const [, second, ...others] = sent();
  assert.deepEqual(others, []);
  const people = { schema: null, table: 'users', fields: [{ name: 'key', column: 'user_id', kind: 'scalar', type: 'text', labels: null }] };
  assert.deepEqual(second, { t: 'models', db: first.db, models: { ...first.models, people } });
});

test('a client of the app around `pg`: the query has its line and names, no objects are sent', async () => {
  const { answer, sql: [{ site, fields }], objects } = await visit('wrapped', 'u5');
  assert.deepEqual([answer.id, site.line, fields[0].codeName, objects], ['u5', app.lineOf('wrapped'), 'id', []]);
  assert.equal((await visit('nobody')).objects.length, 1);   // the tool goes on
});

test('a relational query that fails: the app gets its error, no objects are sent', async () => {
  const { status, answer, sql, objects } = await visit('broken');
  assert.deepEqual([status, answer.type, answer.cause.code], [500, 'DrizzleQueryError', '42703']);
  assert.deepEqual([sql.length, sql[0].error.code, objects], [1, '42703', []]);
});

test('the app sees the same with and without the tool', async () => {
  const watched = await visit('behaviour');
  const alone = await startApp([process.execPath, file], { env: { DATABASE_URL: postgres.url, NODE_OPTIONS: '', BUT_WHY_URL: '' } });
  try {
    const { status, body } = await alone.get('/behaviour');
    assert.equal(status, 200);
    assert.equal(alone.events.length, 0);
    // Of the line the tool adds to, only the column differs.
    const [withTool, withoutTool] = [JSON.stringify(watched.answer), body].map((text) => JSON.parse(text.replace(/(query-promise\.js:\d+):\d+/g, '$1')));
    for (const name of ['what a logger sees of raw SQL', 'raw SQL without a value']) {
      // Raw SQL runs inside the tool: its frames are in these stacks, and all the others are as without it.
      const [lines, alone] = [withTool, withoutTool].map((seen) => seen[name].error.stack.split('\n'));
      assert.deepEqual(lines.filter((line) => !/\/dist\/preload\/|at file:.*\/query-promise\.js/.test(line)), alone);
      withTool[name] = withoutTool[name];
    }
    assert.deepEqual(withTool, withoutTool);
  } finally {
    await alone.stop();
  }
  assert.deepEqual(watched.answer.insert, { value: 1, notes: 1 });
  assert.equal(watched.answer['tx.rollback()'].error.type, 'TransactionRollbackError');
  assert.equal(watched.answer.unhandled.length, 2);
});
