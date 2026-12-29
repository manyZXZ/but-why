import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { installSets, makeFixture } from '../../scripts/fixture.mjs';
import { startApp, startReceiver, until, watchedEnv } from '../support/app.mjs';
import { startPostgres } from '../support/postgres.mjs';

const range = (length) => Array.from({ length }, (_, i) => i);
const cleanUp = [];
let postgres;

before(() => installSets('next5', 'next6', 'next7'));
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
  const app = await startApp(['node', 'app.mjs'], { cwd: folder, env: { DATABASE_URL: url, FORCE_COLOR: '1' } });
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
  'a CHECK of the table fails, swallowed': ['rollback'],
  'raw SQL that fails, swallowed': ['rollback'],
  'P2025 swallowed': ['commit'],
  'P2018 swallowed': ['commit'],
  'a wrong field, swallowed': ['commit'],
  'too slow, then more work': ['rollback'],
  'too slow': ['rollback'],
  'a write after the end': ['commit'],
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
  // Prisma cannot commit the inner one. It has left it by then, so its rollback goes to the one around it.
  'inner one swallows P2002, outer one goes on': ['savepoint sp1', 'rollback'],
  'innermost one swallows P2002, the others go on': ['savepoint sp1', 'savepoint sp2', 'rollback-to sp1', 'commit'],
  'inner one too slow': ['savepoint sp1', 'rollback'],
  'three levels, the middle one throws': ['savepoint sp1', 'savepoint sp2', 'rollback-to sp1', 'commit'],
  'inner one next to other work': ['savepoint sp1', 'commit'],
};
const rawIn7 = ['raw, commit', 'raw, the app throws', 'raw in an array', 'raw in an array that fails later',
  'raw, inner one throws, outer one goes on', 'raw, savepoint by hand'];

/** What the tool says about the calls of mistakes.cjs: Prisma's own sentence, without the call and its values. */
function reasons(v) {
  const check = 'new row for relation "users" violates check constraint "users_coin_balance_check"';
  const raw = (code, message) => `Raw query failed. Code: \`${code}\`. Message: \`${message}\``;
  return {
    'a unique constraint': `Unique constraint failed on the ${v < 7 ? 'fields: (`id`)' : 'constraint: `users_pkey`'}`,
    'a missing value': 'Argument `email` is missing.',
    'a foreign key': `Foreign key constraint violated${v < 6 ? ': `orders_user_id_fkey (index)`' : ' on the constraint: `orders_user_id_fkey`'}`,
    'a wrong type': 'Argument `coins`: Invalid value provided. Expected Int or IntFieldUpdateOperationsInput, provided String.',
    'a create with many fields': 'Unknown argument `nofield`.',
    'a plain field in include': 'Invalid scalar field `name` for include statement on model User. '
      + 'Note that include statements only accept relation fields.',
    'a CHECK of the table': v < 7 ? check : `Database error. Code: \`23514\`. Message: \`${check}\``,
    ...(v < 7 ? {
      'raw SQL, a wrong table': raw('42P01', 'relation "nothing" does not exist'),
      'raw SQL, a CHECK of the table': raw('23514', `ERROR: ${check}`),
      'raw SQL, a missing value': raw('23502', 'Failing row contains (…).'),
      'raw SQL, a unique constraint': raw('23505', 'Key (email)=(…) already exists.'),
    } : {
      'raw SQL, a wrong table': 'relation "nothing" does not exist',
      'raw SQL, a CHECK of the table': check,
      'raw SQL, a missing value': 'null value in column "email" of relation "users" violates not-null constraint',
      'raw SQL, a unique constraint': 'duplicate key value violates unique constraint "users_email_key"',
    }),
  };
}

// Routes of the example that send one query, with their name at the end of its line.
const lines = ['returned', 'rawReturned', 'rawBatch', 'typed', 'unsafe', 'minimal', 'method', 'stored', 'extended', 'inTransaction', 'queued', 'early'];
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

  for (const name of lines) test(`${name}: right line`, async () => {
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
    assert.deepEqual([e.via, e.model, e.action, e.args], ['prisma', 'User', 'findUnique', { where: { id: 'u0' } }]);
    assert.deepEqual([e.truncated, e.error, e.tx], [false, null, null]);
    const write = await ask(app, '/write?id=u14');
    assert.deepEqual(write.objects[0].args.data, { price: '19.9', big: '5', createdAt: '2026-01-02T03:04:05.006Z', role: 'ADMIN',
      meta: omitted, tags: omitted, photo: omitted, bio: omitted, coins: { decrement: 30 } });
  });

  test('a field that is named like an argument of Prisma', async () => {
    const { objects: [order, user] } = await ask(app, '/fieldNamedData?id=u15');
    const omitted = { omitted: true };
    assert.deepEqual(order.args.data, { data: omitted, total: 3 });
    assert.deepEqual(user.args.data.orders, { createMany: { data: [{ id: 901, total: 1, data: omitted }] },
      update: { where: { id: 901 }, data: { data: omitted, total: 2 } } });
    assert.deepEqual(user.result, { orders: [{ data: omitted, total: '2' }] });
  });

  test('200 objects are kept, also when they are nested', async () => {
    const { objects: [many] } = await ask(app, '/many');
    assert.deepEqual([many.result.length, many.result.at(-1).id, many.truncated], [200, 200, true]);
    assert.deepEqual((await ask(app, '/noArguments')).objects.map((e) => e.args), [{}]);
    const { objects: [nested] } = await ask(app, '/nested');
    assert.deepEqual([nested.result.length, nested.result[0].orders.length, nested.result[1].orders.length, nested.truncated], [2, 150, 48, true]);
    const { objects: [ids] } = await ask(app, '/manyIds');
    assert.deepEqual([ids.args.where.id.in, ids.result.length, ids.truncated], [{ omitted: true }, 1, false]);
  });

  test('in an array, only the part that failed has the error', async () => {
    const { objects } = await runCase(app, db, 'array, one in the middle fails');
    assert.deepEqual(objects.map((e) => [e.action, e.error?.code]).sort(), [['create', 'P2002'], ['update', undefined], ['update', undefined]]);
  });

  test('an error carries its code and its line', async () => {
    const { objects } = await runCase(app, db, 'P2002 swallowed');
    const [{ error, site, result }] = objects.filter((e) => e.action === 'create');
    assert.deepEqual([error.code, result, site.file], ['P2002', null, 'app.mjs']);
  });

  for (const [name, reason] of Object.entries(reasons(v))) test(`the reason of an error, without the call: ${name}`, async () => {
    for (const format of ['pretty', 'minimal']) {                             // with colours and the code before the call, and without
      const { events } = await ask(app, `/mistake?${new URLSearchParams({ name, format })}`);
      assert.deepEqual(events.filter((e) => e.error).map((e) => e.error.message), [reason], format);
    }
  });

  test('odd values do not turn the tool off', async () => {
    assert.equal((await ask(app, '/invalidDate')).body, '"fine"');
    assert.match((await ask(app, '/rawObject?id=u1')).body, /"big":"5"/);
    assert.equal((await ask(app, '/find?id=u1')).objects.length, 1);
    assert.deepEqual(app.output.filter((text) => text.includes('but-why')), []);
  });

  test('all clients are announced as one, with the names their tables have in the database', async () => {
    const { version } = JSON.parse(readFileSync(path.join(folder, '../../node_modules/@prisma/client/package.json'), 'utf8'));
    const watching = app.events.filter((e) => e.t === 'watching' && e.name.startsWith('Prisma'));
    assert.deepEqual(watching, [{ t: 'watching', name: `Prisma ${version}`, known: true }]);
    const announced = app.events.filter((e) => e.t === 'models');
    assert.equal(announced.length, 1);
    assert.deepEqual(app.events.filter((e) => e.t === 'objects' && e.db !== announced[0].db), []);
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

describe('Prisma 7, raw SQL and the same database', () => {
  let folder;
  let db;
  let app;
  const model = (answer) => answer.objects.map((e) => e.args.where?.id);
  const params = (answer) => answer.sql.map((e) => e.params);

  before(async () => {
    folder = await example(7, 'next7');
    db = await database('p7_raw', folder);
    app = await start(folder, db.url);
  });

  test('the first operation is in an inner transaction, and the outer one throws', async () => {
    const { kept, seen, states: told } = await runCase(app, db, 'inner one ends, outer one throws');
    assert.deepEqual([kept, seen, told], [[], [], ['savepoint sp1', 'rollback']]);
  });

  for (const name of rawIn7) test(`$transaction, ${name}`, async () => {
    const { kept, seen, body } = await runCase(app, db, name);
    assert.deepEqual(seen, kept, body);
  });

  test('a model query sends no sql, a raw query sends one', async () => {
    const find = await ask(app, '/find?id=u1');
    assert.deepEqual([model(find), find.sql], [['u1'], []]);
    const raw = await ask(app, '/raw?id=u1');
    assert.deepEqual([raw.objects, params(raw)], [[], [['u1']]]);
    assert.deepEqual([raw.sql[0].via, raw.sql[0].rows, raw.sql[0].db], [null, [['u1', 50]], find.objects[0].db]);
    assert.ok(raw.sql[0].fields.every((field) => field.tableId > 0));
  });

  test('a model write and a raw write in one tick are each seen once, with their own request', async () => {
    const [raw, write] = await Promise.all([ask(app, '/oneTick?id=u1'), ask(app, '/oneTick?id=u2')]);
    assert.deepEqual([model(raw), params(raw)], [[], [['one tick', 'u1']]]);
    assert.deepEqual([model(write), params(write)], [['u2'], []]);
  });

  test('a pg query of the app inside an extension is seen, with its own line', async () => {
    const { sql, objects } = await ask(app, '/audited?id=u20');
    assert.deepEqual(sql.map((e) => [e.params, e.site]), [[['u20'], { file: 'app.mjs', line: app.lineOf('own') }]]);
    assert.notEqual(sql[0].db, objects[0].db);
    assert.equal(objects.length, 1);
  });

  test('the same raw SQL in six requests at once, three of them in $transaction', async () => {
    const hits = await Promise.all(range(6).map((n) => ask(app, `/same?id=u${n}&how=${n % 2 ? 'inside' : 'outside'}`)));
    hits.forEach((hit, n) => assert.deepEqual(params(hit), Array(n % 2 ? 2 : 1).fill([`u${n}`])));
  });

  test('the same raw SQL with the same parameter at once, alone and in an array', async () => {
    const hits = await Promise.all(range(6).map((n) => ask(app, `/same?id=u1&how=${n % 2 ? 'array' : 'outside'}`)));
    hits.forEach((hit, n) => assert.deepEqual(hit.sql.map((e) => e.tx !== null), [n % 2 === 1]));
  });

  for (const what of ['id', 'date']) test(`12 parallel arrays with the same raw SQL and a different ${what}`, async () => {
    const hits = await Promise.all(range(12).map((n) => ask(app, `/batches?id=${what === 'id' ? `u${n}` : n}&what=${what}`)));
    hits.forEach((hit, n) => {
      assert.equal(hit.objects.length, n % 2 ? 3 : 0);
      assert.equal(hit.sql.length, 1);
      const expected = what === 'id' ? `u${n}` : `2026-01-${String(n + 1).padStart(2, '0')} 04:05:06.789`;
      assert.deepEqual(hit.sql[0].params, [expected]);
    });
  });
});

test('Prisma 7 in Next.js, which packs the adapter into files of its own', async () => {
  const folder = await example('7-next', 'next7');
  const { url } = await database('p7_next', folder);
  const next = path.join(folder, '../../node_modules/next/dist/bin/next');
  const app = await startApp([process.execPath, next, 'dev'], { cwd: folder, env: { DATABASE_URL: url } });
  cleanUp.push(() => app.stop());
  const { sql, objects } = await ask(app, '/api/raw?id=u1');
  const route = 'app/api/raw/route.js';
  assert.deepEqual(sql.map((e) => [e.params, e.rows, e.site]), [[['u1'], [[50]], app.site(route, 'raw')]]);
  assert.deepEqual(objects.map((e) => [e.result, e.db, e.site]), [[{ id: 'u1', coins: 50 }, sql[0].db, app.site(route, 'model')]]);

  // A route that makes a client itself makes a new one after every edit.
  for (const n of range(4)) {
    await writeFile(path.join(folder, route), `
      import { PrismaPg } from '@prisma/adapter-pg';
      import { PrismaClient } from '../../../generated/prisma/index.js';
      const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
      export const GET = async () => Response.json([${n}, await prisma.user.findUnique({ where: { id: 'u1' } })]);`);
    await until(async () => (await app.get('/api/raw')).body === `[${n},{"id":"u1","coins":50}]`, `edit ${n}`);
  }
  assert.deepEqual(['models', 'catalog'].map((t) => app.events.filter((e) => e.t === t).length), [1, 1]);
});

// Prisma's own answer is the proof: the row it finds is in the schema that the tool names.
for (const v of [5, 6, 7]) test(`Prisma ${v}: the schema of the tables`, async () => {
  const folder = await example(v, `next${v}`);
  const db = await database(`p${v}_schemas`, folder);
  await db.sql('CREATE SCHEMA shop');
  await db.sql(`CREATE TABLE shop.orders AS SELECT 777 AS id, 1.5::numeric(10,2) AS total, NULL::jsonb AS data, 'u1' AS user_id`);
  await db.sql(`ALTER DATABASE p${v}_schemas SET search_path = shop`);
  const look = async (env) => {
    const { events } = await run(folder, 'one.mjs', { DATABASE_URL: db.url, ...env });
    return [events.find((e) => e.t === 'models').models.Order.schema, events.find((e) => e.t === 'objects').result.id === 777 ? 'shop' : 'public'];
  };
  assert.deepEqual(await look({}), ['public', 'public']);
  assert.deepEqual(await look(v === 7 ? { ADAPTER_SCHEMA: 'shop' } : { DATABASE_URL: `${db.url}?schema=shop` }), ['shop', 'shop']);
});

test('models that name their schema themselves', async () => {
  const folder = await example('5-schemas', 'next5');
  const { events } = await run(folder, 'one.mjs', { DATABASE_URL: postgres.url });
  const { models } = events.find((e) => e.t === 'models');
  assert.deepEqual([models.Order.schema, models.Item.schema], ['shop', 'public']);
});

test('SQLite and an adapter that is not known: said once, not watched, and the app goes on', async () => {
  for (const [name, set, env] of [['6-sqlite', 'next6', {}], [7, 'next7', { ADAPTER_NAME: '@prisma/adapter-neon', DATABASE_URL: postgres.url }]]) {
    const { events } = await run(await example(name, set), 'one.mjs', env);
    assert.deepEqual(events.filter((e) => e.t === 'watching' && e.name.startsWith('Prisma')).map((e) => e.known), [false]);
    assert.deepEqual(events.filter((e) => e.t === 'objects' || e.t === 'models'), []);
  }
});
