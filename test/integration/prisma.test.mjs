import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { makeFixture } from '../../scripts/fixture.mjs';
import { startApp, startReceiver, until, watchedEnv } from '../support/app.mjs';
import { startPostgres } from '../support/postgres.mjs';

const range = (length) => Array.from({ length }, (_, i) => i);
const cleanUp = [];
let postgres;

before(async () => { postgres = await startPostgres(); });
after(async () => {
  for (const step of cleanUp.reverse()) await step();
  await postgres.stop();
});

/** A database of its own, with the tables of an example. */
async function database(name, folder) {
  await postgres.sql(`CREATE DATABASE ${name}`);
  const url = Object.assign(new URL(postgres.url), { pathname: name }).href;
  const client = new pg.Client(url);
  await client.connect();
  cleanUp.push(() => client.end());
  await client.query(readFileSync(path.join(folder, 'schema.sql'), 'utf8'));
  return { url, sql: async (text, params) => (await client.query(text, params)).rows };
}

async function example(name, set) {
  const folder = await makeFixture(`prisma/${name}`, set);
  cleanUp.push(() => rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return folder;
}

async function start(folder, url) {
  const app = await startApp(['node', 'app.mjs'], { cwd: folder, env: { DATABASE_URL: url } });
  cleanUp.push(() => app.stop());
  return app;
}

/** Runs a script of an example. */
async function run(folder, file, env, watch = true) {
  const receiver = watch ? await startReceiver() : null;
  try {
    const { stdout } = await promisify(execFile)('node', [file], { cwd: folder, maxBuffer: 1 << 26,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', ...(receiver ? watchedEnv(receiver, folder) : {}), ...env } });
    return { stdout, events: receiver?.events ?? [] };
  } finally {
    await receiver?.stop();
  }
}

/** Asks the app and waits until the tool has told everything about this request. */
async function ask(app, address) {
  const hit = await app.get(address);
  await until(() => app.events.some((e) => e.t === 'response' && e.id === hit.requestId), `the end of ${address}`);
  const events = app.events.filter((e) => e.requestId === hit.requestId);
  const transactions = new Set(events.map((e) => e.tx).filter(Boolean));
  return { ...hit, events, objects: events.filter((e) => e.t === 'objects'), sql: events.filter((e) => e.t === 'sql'),
    all: app.events.filter((e) => events.includes(e) || (e.t === 'tx' && transactions.has(e.tx))) };
}

/** The users whose name counts as saved: a write counts when its transaction is committed. */
function saved(events, name) {
  const done = new Set();
  const open = new Map();
  for (const e of events) {
    const writes = open.get(e.tx) ?? [];
    if (e.t === 'objects' || e.t === 'sql') {
      const [value, id] = e.t === 'sql' ? e.params : [e.args.data?.name, e.args.where?.id];
      if (value !== name || e.error) continue;
      if (e.tx) open.set(e.tx, [...writes, { id }]);
      else done.add(id);
    } else if (e.state === 'savepoint') open.set(e.tx, [...writes, { mark: e.savepoint }]);
    else if (e.state === 'rollback-to') open.set(e.tx, writes.slice(0, writes.findLastIndex(({ mark }) => mark === e.savepoint) + 1));
    else {
      if (e.state === 'commit') for (const { id } of writes) if (id) done.add(id);
      open.delete(e.tx);
    }
  }
  return [...done].sort();
}

// What the tool says about the model writes of each case in the example.
const states = {
  'commit': ['commit'],
  'the app throws': ['rollback'],
  'P2002 swallowed': ['rollback'],
  'raw SQL that fails, swallowed': ['rollback'],
  'P2025 swallowed': ['commit'],
  'P2018 swallowed': ['commit'],
  'a wrong field, swallowed': ['commit'],
  'too slow, then more work': ['rollback'],
  'too slow': ['rollback'],
  'savepoint by hand': ['savepoint My "point', 'rollback-to My "point', 'commit'],
  'savepoint by hand, never used': ['savepoint later', 'rollback'],
  'array': ['commit'],
  'array, last one fails': ['rollback'],
  'array, one in the middle fails': ['rollback'],
  'array, a missing row': ['rollback'],
  'array, a wrong field': ['rollback'],
  'array behind a slow extension': ['commit'],
  'two at once, one fails': ['commit', 'rollback'],
};
const statesIn7 = {
  'inner one ends, outer one throws': ['savepoint sp1', 'rollback'],
  'inner one throws, outer one goes on': ['savepoint sp1', 'rollback-to sp1', 'commit'],
  'three levels, the middle one throws': ['savepoint sp1', 'savepoint sp2', 'rollback-to sp1', 'commit'],
  'inner one next to other work': ['savepoint sp1', 'commit'],
};
const rawIn7 = ['raw, commit', 'raw, the app throws', 'raw in an array', 'raw in an array that fails later', 'raw, inner one throws, outer one goes on',
  'raw, savepoint by hand'];
let tags = 0;

async function runCase(app, db, name) {
  const tag = `case ${++tags}`;
  const answer = await ask(app, `/case?${new URLSearchParams({ name, tag })}`);
  const kept = (await db.sql('SELECT id FROM users WHERE name = $1 ORDER BY id', [tag])).map(({ id }) => id);
  const models = new Set(answer.objects.map((e) => e.tx));
  return { ...answer, kept, seen: saved(answer.all, tag),
    states: answer.all.filter((e) => e.t === 'tx' && models.has(e.tx)).map((e) => (e.savepoint ? `${e.state} ${e.savepoint}` : e.state)) };
}

for (const v of [5, 6, 7]) describe(`Prisma ${v}`, () => {
  let folder;
  let db;
  let app;

  before(async () => {
    folder = await example(v, `next${v}`);
    db = await database(`p${v}`, folder);
    app = await start(folder, db.url);
  });

  test('20 parallel findUnique calls belong to their own requests', async () => {
    const hits = await Promise.all(range(20).map((n) => ask(app, `/find?id=u${n}`)));
    for (const { id, objects } of hits) assert.deepEqual(objects.map((e) => e.args.where.id), [id]);
  });

  for (const name of ['returned', 'rawReturned', 'rawBatch', 'minimal', 'method', 'stored', 'extended', 'inTransaction', 'queued', 'early'])
    test(`${name}: right line`, async () => {
      const { events, status, body } = await ask(app, `/${name}?id=u1`);
      assert.equal(status, 200, body);
      const [e, ...more] = events.filter((e) => name !== 'rawBatch' || !e.model);
      assert.deepEqual(e?.site, { file: 'app.mjs', line: app.lineOf(name) });
      assert.deepEqual(more, []);
    });

  for (const [name, expected] of Object.entries({ ...states, ...(v === 7 ? statesIn7 : {}) })) test(`$transaction, ${name}`, async () => {
    const { kept, seen, states: told, body } = await runCase(app, db, name);
    assert.deepEqual(seen, kept, body);
    assert.deepEqual(told.sort(), [...expected].sort());
  });

  test('a soft delete extension is seen as the update it sends', async () => {
    const { objects } = await ask(app, '/softDelete?id=u10');
    assert.deepEqual(objects.map((e) => [e.action, e.args.where.id, e.result.name]), [['update', 'u10', 'deleted']]);
  });

  if (v === 5) test('$use that turns a delete into an update is seen as the update', async () => {
    const { objects } = await ask(app, '/middleware?id=u11');
    assert.deepEqual(objects.map((e) => [e.action, e.args.data.name, e.result.name]), [['update', 'deleted', 'deleted']]);
  });

  test('the values are those of the database, not those of the extensions', async () => {
    const read = await ask(app, '/units?id=u12');
    assert.deepEqual(read.objects.map((e) => e.result), [{ id: 'u12', coins: 50 }]);
    assert.deepEqual(JSON.parse(read.body), { id: 'u12', coins: 0.5 });
    const write = await ask(app, '/cents?id=u13');
    assert.deepEqual(write.objects.map((e) => [e.args.data, e.result.coins]), [[{ coins: 200 }, 200]]);
  });

  test('order.findUnique().user() carries the model of the rows', async () => {
    const one = await ask(app, '/chained');
    assert.deepEqual(one.objects.map((e) => [e.model, e.args, e.result.id]), [['User', {}, 'u1']]);
    const list = await ask(app, '/chainedList?id=u1');
    assert.deepEqual(list.objects.map((e) => [e.model, e.args, e.result]), [['Order', { select: { id: true } }, [{ id: 1 }, { id: 3 }]]]);
  });

  test('values arrive as plain data', async () => {
    const { objects: [e] } = await ask(app, '/find?id=u0');
    const omitted = { omitted: true };
    assert.deepEqual(e.result, { id: 'u0', email: 'u0@example.test', name: null, coins: 50, price: '12.5', big: '9007199254740993', role: 'MEMBER',
      createdAt: '2026-12-27T09:00:00.123Z', bio: omitted, meta: omitted, photo: omitted, tags: omitted });
    assert.deepEqual([e.via, e.model, e.action, e.args, e.truncated, e.error, e.tx], ['prisma', 'User', 'findUnique', { where: { id: 'u0' } }, false, null, null]);
    const write = await ask(app, '/write?id=u14');
    assert.deepEqual(write.objects[0].args.data, { price: '19.9', big: '5', createdAt: '2026-01-02T03:04:05.006Z', role: 'ADMIN',
      meta: omitted, tags: omitted, photo: omitted, bio: omitted, coins: { decrement: 30 } });
  });

  test('200 objects are kept, also when they are nested', async () => {
    const { objects: [many] } = await ask(app, '/many');
    assert.deepEqual([many.result.length, many.result.at(-1).id, many.truncated], [200, 200, true]);
    const { objects: [nested] } = await ask(app, '/nested');
    assert.deepEqual([nested.result.length, nested.result[0].orders.length, nested.result[1].orders.length, nested.truncated], [2, 150, 48, true]);
    const { objects: [ids] } = await ask(app, '/manyIds');
    assert.deepEqual([ids.args.where.id.in, ids.result.length, ids.truncated], [{ omitted: true }, 1, false]);
  });

  test('in an array, only the part that failed has the error', async () => {
    const { objects } = await runCase(app, db, 'array, one in the middle fails');
    assert.deepEqual(objects.map((e) => [e.action, e.error?.code]).sort(), [['create', 'P2002'], ['update', undefined], ['update', undefined]]);
  });

  test('an error carries its code and its text', async () => {
    const { objects } = await runCase(app, db, 'P2002 swallowed');
    const [{ error, site, result }] = objects.filter((e) => e.action === 'create');
    assert.equal(error.code, 'P2002');
    assert.match(error.message.split('\n').at(-1), /^Unique constraint failed/);
    assert.equal(result, null);
    assert.equal(site.file, 'app.mjs');
  });

  test('a date that is none does not turn the tool off', async () => {
    assert.equal((await ask(app, '/invalidDate')).body, '"fine"');
    assert.equal((await ask(app, '/find?id=u1')).objects.length, 1);
    assert.deepEqual(app.output.filter((text) => text.includes('but-why')), []);
  });

  test('every client is announced once, with the names its tables have in the database', async () => {
    const { version } = JSON.parse(readFileSync(path.join(folder, '../../node_modules/@prisma/client/package.json'), 'utf8'));
    assert.deepEqual(app.events.filter((e) => e.t === 'watching' && e.name.startsWith('Prisma')), [{ t: 'watching', name: `Prisma ${version}`, known: true }]);
    const announced = app.events.filter((e) => e.t === 'models');
    assert.equal(new Set(announced.map((e) => e.db)).size, announced.length);
    assert.deepEqual(app.events.filter((e) => e.t === 'objects' && !announced.some(({ db }) => db === e.db)), []);
    const { User, Order } = announced[0].models;
    assert.deepEqual([User.schema, User.table, Order.schema, Order.table], ['public', 'users', 'public', 'orders']);
    const field = (name) => User.fields.find((f) => f.name === name);
    assert.deepEqual(field('coins'), { name: 'coins', column: 'coin_balance', kind: 'scalar', type: 'Int', labels: null });
    assert.deepEqual(field('role'), { name: 'role', column: 'role', kind: 'enum', type: 'Role', labels: { ADMIN: 'ADMIN', MEMBER: 'member_role' } });
    assert.equal(field('orders').kind, 'object');
  });

  test('the app sees the same with and without the tool', async () => {
    const env = { DATABASE_URL: db.url };
    const plain = JSON.parse((await run(folder, 'same.mjs', env, false)).stdout);
    const watched = await run(folder, 'same.mjs', env);
    assert.deepEqual(JSON.parse(watched.stdout), plain);
    assert.ok(watched.events.filter((e) => e.t === 'objects').length > 50);
  });
});
