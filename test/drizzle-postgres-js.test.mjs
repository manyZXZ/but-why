import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { startApp, until } from './support/app.mjs';
import { startPostgres } from './support/postgres.mjs';

const file = 'test/fixtures/drizzle-postgres-js-app.mjs';
let server;

before(async () => { server = await startPostgres(); });
after(() => server?.stop());

for (const LIBRARY of ['postgres', 'postgres-3']) describe(LIBRARY, () => {
  let env, app;

  before(async () => {
    const name = `with_${LIBRARY.replace('-', '_')}`;
    await server.sql(`create database ${name}`);
    env = { DATABASE_URL: Object.assign(new URL(server.url), { pathname: name }).href, LIBRARY };
    const client = new pg.Client(env.DATABASE_URL);
    await client.connect();
    await client.query(`
      create table users (user_id text primary key, name text, coin_balance integer not null, joined_at timestamptz, seen_at timestamp, settings jsonb);
      create schema shop;
      create table shop.orders (id integer primary key, user_id text not null, total numeric(10, 2) not null);
      create table notes (id text primary key, body text);
      create schema tenant_b;
      create table tenant_b.notes (like notes including all);
      insert into tenant_b.notes values ('b1', 'of tenant b');
      insert into users select 'u' || n, 'Name ' || n, 100 + n, '2026-12-27 12:00:00+03', '2026-12-27 12:00:00', '{"theme": "dark"}' from generate_series(0, 24) n;
      insert into shop.orders select n, 'u' || n % 25, 10.50 from generate_series(0, 249) n`);
    await client.end();
    app = await startApp([process.execPath, file], { env });
  });
  after(() => app?.stop());

  /** Opens a route and returns what the tool sent for it. */
  async function visit(route, id = 'u3') {
    const { requestId, status, body } = await app.get(`/${encodeURIComponent(route)}?id=${id}`);
    await until(() => app.events.some((event) => event.t === 'response' && event.id === requestId), `the events of /${route}`);
    const events = app.events.filter((event) => event.requestId === requestId), sql = events.filter(({ t }) => t === 'sql');
    return { status, answer: JSON.parse(body), requestId, sql, objects: events.filter(({ t }) => t === 'objects'),
      tx: app.events.filter((event) => event.t === 'tx' && sql.some(({ tx }) => tx === event.tx)) };
  }
  const namesOf = ({ sql }) => sql[0].fields.map(({ codeName }) => codeName);

  test('20 parallel requests keep their line and request', async () => {
    for (const name of ['awaited', 'returned', 'executed', 'shared', 'prepared', 'raw', 'later']) {
      const hits = await Promise.all(Array.from({ length: 20 }, (_, n) => app.get(`/${name}?id=u${n}`)));
      for (const { id, requestId, status, body } of hits) {
        assert.equal(status, 200, body);
        await until(() => app.events.some((event) => event.t === 'response' && event.id === requestId), 'the answer');
        const [event, ...others] = app.events.filter(({ t, requestId: of }) => t === 'sql' && of === requestId);
        assert.deepEqual(others, []);
        if (name !== 'shared') assert.ok(event.params.includes(id));
        assert.deepEqual([event.via, event.site], ['drizzle', { file, line: app.lineOf(name) }], name);
      }
    }
  });

  test('a query beside it is not one of Drizzle', async () => {
    const { answer, sql } = await visit('side by side');
    assert.equal(answer, 'u3');
    assert.deepEqual(sql.map(({ via, site }) => [via, site.line]).sort(), [[null, app.lineOf('beside')], ['drizzle', app.lineOf('beside')]]);
  });

  test('the names of the code come with the columns', async () => {
    assert.deepEqual(namesOf(await visit('executed')), ['customer']);
    assert.deepEqual(namesOf(await visit('prepared')), ['who', 'balance']);
    const joined = await visit('joined');
    assert.deepEqual([namesOf(joined), joined.sql[0].site.line], [['customer', 'number', 'total', 'twice'], app.lineOf('joined')]);
    assert.deepEqual(namesOf(await visit('returning')), ['now', 'who']);
    assert.deepEqual(namesOf(await visit('first')), ['coins', 'twice']);
    assert.deepEqual(namesOf(await visit('raw')), [null]);
  });

  test('dates: what was sent is what the columns hold', async () => {
    const { answer: [held], sql: [update, select] } = await visit('dates');
    const [joined, seen] = update.params;
    assert.equal(Date.parse(joined), Date.parse(held.heldJoined));
    assert.equal(seen.slice(0, 19).replace('T', ' '), held.heldSeen);
    assert.equal(Date.parse(select.rows[0][0]), Date.parse(held.heldJoined));
    assert.equal(select.rows[0][1].slice(0, 19).replace('T', ' '), held.heldSeen);
  });

  test('a relational query: its rows, the rows inside them, and the tables they belong to', async () => {
    const { sql, objects: [{ at, stack, ...event }, ...others], requestId, answer } = await visit('relational', 'u4');
    assert.deepEqual(others, []);
    assert.ok(at > sql[0].at);
    const { coins, orders } = answer[0];
    assert.deepEqual(event, { t: 'objects', via: 'drizzle', db: sql[0].db, tx: null, model: 'users', action: 'findMany', args: {}, truncated: false, error: null,
      requestId, site: { file, line: app.lineOf('relational') },
      result: [{ id: 'u4', coins, orders: orders.map(({ id }) => ({ id, userId: 'u4', total: orders[0].total, customer: { coins } })) }] });
    assert.deepEqual([orders.length, stack[0].line], [10, app.lineOf('relational')]);
    const [{ db, models }] = app.events.filter(({ t }) => t === 'models');
    assert.deepEqual([db, models.orders.table, models.users.fields.find(({ name }) => name === 'coins').column], [sql[0].db, 'orders', 'coin_balance']);

    const [nobody] = (await visit('nobody')).objects;
    assert.deepEqual([nobody.action, nobody.result], ['findFirst', null]);
    const broken = await visit('broken');
    assert.deepEqual([broken.status, broken.sql.length, broken.sql[0].error.code, broken.objects], [500, 1, '42703', []]);
  });

  test('transactions: one database, a search path of their own, and savepoints', async () => {
    const inside = await visit('inTransaction', 'u7');
    assert.deepEqual([inside.objects[0].db, inside.objects[0].result.userId, inside.tx.map(({ state }) => state)], [inside.sql[0].db, 'u7', ['commit']]);
    assert.equal(inside.objects[0].tx, inside.tx[0].tx);
    const { answer, sql, objects } = await visit('tenant');
    assert.deepEqual(answer, [{ id: 'b1', body: 'of tenant b' }]);
    assert.deepEqual([sql.at(-1).ownPath, objects.map(({ model, result, ownPath }) => [model, result, ownPath])], [true, [['notes', answer, true]]]);
    assert.ok((await visit('relational')).objects.every((event) => !('ownPath' in event)), 'the transaction is over');
    const nested = await visit('nested');
    assert.deepEqual([nested.answer, nested.tx.map(({ state }) => state), new Set([...nested.sql, ...nested.tx].map(({ tx }) => tx)).size], [[{ id: 'kept' }], ['savepoint', 'rollback-to', 'commit'], 1]);
  });

  test('the app sees the same with and without the tool', async () => {
    const watched = await visit('behaviour');
    const alone = await startApp([process.execPath, file], { env: { ...env, NODE_OPTIONS: '', BUT_WHY_URL: '' } });
    try {
      const { status, body } = await alone.get('/behaviour');
      assert.equal(status, 200);
      assert.equal(alone.events.length, 0);
      // Of the lines the tool adds to, only the column differs.
      // Before Node 24 an `AsyncLocalStorage` adds a line of Node to the stack of what the network calls.
      const trampoline = Number(process.versions.node.split('.')[0]) < 24 ? /\\n +at \w+\.callbackTrampoline \(node:internal\/async_hooks:\d+:\d+\)/g : /(?!)/g;
      const [withTool, withoutTool] = [JSON.stringify(watched.answer), body].map((text) =>
        JSON.parse(text.replace(trampoline, '').replace(/((?:query-promise|postgres[\w-]*\/src\/index)\.js:\d+):\d+/g, '$1')));
      assert.deepEqual(withTool, withoutTool);
    } finally {
      await alone.stop();
    }
    assert.deepEqual(watched.answer.insert, { value: 1, notes: 1 });
    assert.equal(watched.answer['tx.rollback()'].error.type, 'TransactionRollbackError');
    assert.equal(watched.answer.unhandled.length, 2);
    assert.deepEqual(app.output, []);
  });
});
