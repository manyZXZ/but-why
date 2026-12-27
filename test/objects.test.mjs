import test from 'node:test';
import assert from 'node:assert/strict';
import { isObjectWrite, objectCells, objectsAreKnown } from '../dist/collector/objects.js';
import { marked, triggered, typed } from './support/catalog.mjs';

const TABLES = {
  users: { id: 'text*', name: 'text', email: 'text', coin_balance: 'int4', role: 'enum' },
  orders: { id: 'int4*', user_id: 'text', total: 'numeric' },
  members: { team_id: 'text*', user_id: 'text*', level: 'int4' },
  notes: { id: 'int4*', body: 'text', read: 'bool', read_at: 'timestamptz', created_at: 'timestamp', updated_at: 'timestamp' },
};
const catalogOf = (tables, more = {}) => ({ db: 'local', identity: 'shop:5:1', name: 'shop', searchPath: ['public'], timeZone: null,
  columns: Object.entries(tables).flatMap(([name, columns], at) => Object.entries(columns).map(([column, type], index) => ({ tableId: 20_000 + at,
    schema: name.includes('.') ? name.split('.')[0] : 'public', table: name.split('.').at(-1), columnId: index + 1, column, ...typed(type) }))), ...more });
const catalog = catalogOf(TABLES);

/** Fields from a line like `id String, coins=coin_balance Int, orders [Order]`. */
const fieldsOf = (line, labels = {}) => line.split(', ').map((entry) => {
  const [names, type] = entry.split(' '), [name, column = name] = names.split('=');
  const kind = type.startsWith('[') ? 'object' : labels[type] ? 'enum' : 'scalar';
  return { name, column, kind, type: type.replace(/[[\]]/g, ''), labels: labels[type] ?? null };
});
const modelsOf = (prefix = {}) => ({
  User: { schema: null, table: 'users', fields: fieldsOf('id String, name String, email String, coins=coin_balance Int, role Role, orders [Order]',
    { Role: { MEMBER: 'member_role', ADMIN: 'admin_role' } }), ...prefix.User },
  Order: { schema: null, table: 'orders', fields: fieldsOf('id Int, userId=user_id String, total Decimal, user [User]') },
  Member: { schema: null, table: 'members', fields: fieldsOf('teamId=team_id String, userId=user_id String, level Int') },
  Note: { schema: null, table: 'notes', fields: fieldsOf('id Int, body String, read Boolean, readAt=read_at DateTime, createdAt=created_at DateTime, updatedAt=updated_at DateTime') },
});
const models = modelsOf();

function eventOf(operation, args, result, more = {}) {
  const [model, action] = operation.split('.');
  return { t: 'objects', via: 'prisma', db: 'local', tx: null, model: model || null, action, args, result, truncated: false, error: null,
    requestId: 'r1', site: { file: 'app/api/buy/route.ts', line: 31 }, at: 7, ...more };
}
const run = (operation, args, result, more = {}) => objectCells(eventOf(operation, args, result, more.event), more.models ?? models, more.catalog ?? catalog);
const missing = { event: { error: { code: 'P2025', message: 'Record to update not found.' } } };

const keyText = (key) => key && Object.values(key).join('+');
const nameOf = ({ table, key, column }) => `${table}.${keyText(key)}.${column}`;
const read = ({ reads }) => reads.map(({ cell, value }) => [nameOf(cell), value]);
const written = ({ writes }) => writes.map(({ cell, value, how }) => [nameOf(cell), value, how]);
const toTable = ({ tableWrites }) => tableWrites.map(({ table, columns, rows, zeroIsFine }) => [table?.table ?? null, columns, rows, zeroIsFine]);
const toRows = ({ tableWrites }) => tableWrites.map(({ table, columns, rows, key }) => [table?.table ?? null, columns, rows, key]);
const USER = Object.keys(TABLES.users), ORDER = Object.keys(TABLES.orders), MEMBER = Object.keys(TABLES.members);
const nothing = { reads: [], writes: [], tableWrites: [] };
const kinds = ({ tableWrites }) => tableWrites.map(({ table, how }) => [table?.table ?? null, how]);

test('findUnique by primary key: the names of the model, the column of the table', () => {
  assert.deepEqual(run('User.findUnique', { where: { id: 'u1' }, select: { coins: true } }, { coins: 50 }), { writes: [], tableWrites: [], reads: [{
    requestId: 'r1', site: { file: 'app/api/buy/route.ts', line: 31 }, at: 7, cell: { db: 'shop:5:1', schema: 'public', table: 'users', key: { id: 'u1' }, column: 'coin_balance' },
    codeName: 'coins', keyNames: { id: 'id' }, value: 50, stored: '50', fromWrite: false }] });
});
test('findUnique by another column: the row is not known', () => {
  const changes = run('User.findUnique', { where: { email: 'a@b.c' }, select: { coins: true } }, { coins: 50 });
  assert.deepEqual([read(changes), changes.reads[0].keyNames], [[['users.null.coin_balance', 50]], {}]);
});
test('the other reads follow the same rules; P2025 of a read is no write', () => {
  for (const action of ['findFirst', 'findUniqueOrThrow', 'findFirstOrThrow']) {
    assert.deepEqual(read(run(`User.${action}`, { where: { id: 'u1' }, select: { coins: true } }, { coins: 50 })), [['users.u1.coin_balance', 50]]);
    assert.deepEqual(run(`User.${action}`, { where: { id: 'u1' } }, null, missing), nothing);
  }
  assert.deepEqual(run('User.findUnique', { where: { id: 'u1' } }, null), nothing);
});
for (const [name, where, key] of [['equals', { id: { equals: 'u1' } }, 'u1'], ['in with one value', { id: { in: ['u1'] } }, 'u1'], ['AND', { AND: [{ coins: 5 }, { id: 'u1' }] }, 'u1'],
  ['in with two values', { id: { in: ['u1', 'u2'] } }, null], ['not', { id: { not: 'u1' } }, null], ['NOT', { NOT: { id: 'u1' } }, null], ['OR', { OR: [{ id: 'u1' }, { coins: 5 }] }, null],
  ['the key of a related row', { orders: { some: { id: 'u1' } } }, null], ['without case', { id: { equals: 'u1', mode: 'insensitive' } }, null],
  ['a list that was not kept', { id: { in: { omitted: true } } }, null]])
  test(`the key in where: ${name}`, () => assert.deepEqual(read(run('User.findMany', { where, select: { coins: true } }, [{ coins: 5 }])), [[`users.${key}.coin_balance`, 5]]));

const nestedRows = [{ id: 'u1', coins: 50, orders: [{ id: 7, total: '12.5' }, { id: 8, total: '3' }] }, { id: 'u2', coins: 20, orders: [] }];
const nestedReads = [['users.u1.id', 'u1'], ['users.u1.coin_balance', 50], ['orders.7.id', 7], ['orders.7.total', '12.5'], ['orders.8.id', 8], ['orders.8.total', '3'],
  ['users.u2.id', 'u2'], ['users.u2.coin_balance', 20]];
test('findMany with include: each nested row has its own key', () => {
  assert.deepEqual(read(run('User.findMany', { include: { orders: true } }, nestedRows)), nestedReads);
});
test('Drizzle: findMany with a relation', () => {
  const drizzle = { users: { ...models.User, fields: models.User.fields.map((one) => ({ ...one, type: one.name === 'orders' ? 'orders' : one.type, labels: null })) }, orders: models.Order };
  assert.deepEqual(read(run('users.findMany', {}, nestedRows, { event: { via: 'drizzle' }, models: drizzle })), nestedReads);
});
test('Drizzle: long numbers of nested rows are rounded in JSON, so they name no row', () => {
  const big = catalogOf({ users: { id: 'int8*' }, orders: { id: 'int8*', total: 'numeric', name: 'text' } });
  const both = { users: { schema: null, table: 'users', fields: fieldsOf('id bigint, orders [orders]') },
    orders: { schema: null, table: 'orders', fields: fieldsOf('id bigint, total numeric, name text') } };
  const rows = (id) => [{ id: '9007199254740993', orders: [{ id, total: '12345678901234568', name: 'Mug' }] }];
  const reads = (id) => read(run('users.findMany', {}, rows(id), { event: { via: 'drizzle' }, models: both, catalog: big }));
  assert.deepEqual(reads('9007199254740996'), [['users.9007199254740993.id', '9007199254740993'], ['orders.null.name', 'Mug']]);
  assert.deepEqual(reads('1234567890123456').slice(1), [['orders.1234567890123456.id', '1234567890123456'], ['orders.1234567890123456.name', 'Mug']]);
});

test('an enum: the name in the code and the name in the database', () => {
  const changes = run('User.findUnique', { where: { id: 'u1' } }, { role: 'MEMBER' });
  assert.deepEqual([changes.reads[0].value, changes.reads[0].stored], ['MEMBER', 'member_role']);
  const write = run('User.update', { where: { id: 'u1' }, data: { role: 'ADMIN' }, select: { id: true } }, { id: 'u1' });
  assert.deepEqual([write.writes[0].value, write.writes[0].stored], ['ADMIN', 'admin_role']);
});

test('update with a value', () => {
  const changes = run('User.update', { where: { id: 'u1' }, data: { coins: 20 } }, { id: 'u1', coins: 20 });
  assert.deepEqual(changes.writes, [{ requestId: 'r1', site: { file: 'app/api/buy/route.ts', line: 31 }, at: 7, ranAt: 7,
    cell: { db: 'shop:5:1', schema: 'public', table: 'users', key: { id: 'u1' }, column: 'coin_balance' }, value: 20, stored: '20', how: 'literal' }]);
  assert.deepEqual([read(changes), changes.reads.every((one) => one.fromWrite), changes.tableWrites], [[['users.u1.id', 'u1'], ['users.u1.coin_balance', 20]], true, []]);
});
test('update: what the database computed, what was set, what was skipped, what did not come back', () => {
  const update = (data, result) => written(run('User.update', { where: { id: 'u1' }, data }, result));
  assert.deepEqual(update({ coins: { decrement: 30 } }, { id: 'u1', coins: 20 }), [['users.u1.coin_balance', 20, 'computed']]);
  assert.deepEqual(update({ coins: { decrement: 30 } }, { id: 'u1' }), [['users.u1.coin_balance', undefined, 'computed']]);
  assert.deepEqual(update({ coins: { set: 20 } }, { id: 'u1' }), [['users.u1.coin_balance', 20, 'literal']]);
  assert.deepEqual(update({ coins: {}, name: undefined, email: 'x' }, { id: 'u1', coins: 5 }), [['users.u1.email', 'x', 'literal']]);
  assert.deepEqual(update({ name: { omitted: true } }, { id: 'u1' }), [['users.u1.name', undefined, 'literal']]);
  assert.deepEqual(update({}, { id: 'u1', coins: 5 }), []);
  assert.deepEqual(update({ id: 'u9', coins: 1 }, { coins: 1 }), [['users.u9.id', 'u9', 'literal'], ['users.u9.coin_balance', 1, 'literal']]);
});
test('update that adds a number or takes it away: how much', () => {
  const added = (coins, more) => run('User.update', { where: { id: 'u1' }, data: { coins } }, { id: 'u1' }, more).writes.map((write) => write.added);
  assert.deepEqual([{ increment: 5 }, { decrement: 30 }, { increment: '2.5' }, { multiply: 2 }, { increment: undefined }, { increment: null }, { set: 5 }, 5].map((coins) => added(coins)), [[5], [-30], [undefined], [undefined], [undefined], [undefined], [undefined], [undefined]]);
  assert.deepEqual(run('Order.update', { where: { id: 7 }, data: { total: { increment: '2.5' } } }, { id: 7 }).writes.map((write) => write.added), [2.5]);
  assert.deepEqual(added({ increment: 5 }, { catalog: triggered(catalog, 'users', 'update') }), [undefined], 'a trigger can make something else of it');
  assert.deepEqual(run('User.upsert', { where: { id: 'u1' }, create: { id: 'u1', coins: 1 }, update: { coins: { increment: 1 } } }, { id: 'u1' }).writes.map((write) => write.added), [undefined], 'the row may be new');
});
test('update of a row that is found by another column', () => {
  const known = run('User.update', { where: { email: 'a@b.c' }, data: { coins: 20 } }, { id: 'u1', coins: 20 });
  assert.deepEqual(written(known), [['users.u1.coin_balance', 20, 'literal']]);
  const unknown = run('User.update', { where: { email: 'a@b.c' }, data: { coins: 20 }, select: { coins: true } }, { coins: 20 });
  assert.deepEqual([unknown.writes, toTable(unknown)], [[], [['users', ['coin_balance'], 1, false]]]);
});
test('update that finds nothing', () => {
  const changes = run('User.update', { where: { id: 'u1' }, data: { coins: 20 } }, null, missing);
  assert.deepEqual([changes.writes, toTable(changes), changes.tableWrites[0].key], [[], [['users', ['coin_balance'], 0, false]], { id: 'u1' }]);
});
test('a write that fails otherwise gives nothing', () => {
  assert.deepEqual(run('User.create', { data: { id: 'u1' } }, null, { event: { error: { code: 'P2002', message: 'Unique constraint failed' } } }), nothing);
});

test('create: every column of the result is written, and those that did not come back too', () => {
  const changes = run('User.create', { data: { name: 'Ada' } }, { id: 'u1', name: 'Ada', coins: 0, role: 'MEMBER' });
  assert.deepEqual(written(changes), [['users.u1.id', 'u1', 'literal'], ['users.u1.name', 'Ada', 'literal'], ['users.u1.email', undefined, 'computed'],
    ['users.u1.coin_balance', 0, 'literal'], ['users.u1.role', 'MEMBER', 'literal']]);
  const short = run('User.create', { data: { id: 'u1', name: 'Ada' }, select: { coins: true } }, { coins: 0 });
  assert.deepEqual(written(short).slice(0, 2), [['users.u1.id', 'u1', 'literal'], ['users.u1.name', 'Ada', 'literal']]);
  const unknown = run('User.create', { data: { name: 'Ada' }, select: { name: true } }, { name: 'Ada' });
  assert.deepEqual([unknown.writes, toTable(unknown)], [[], [['users', USER, 1, false]]]);
});

test('upsert: only the columns in update are written for sure', () => {
  const changes = run('User.upsert', { where: { id: 'u1' }, update: { name: 'Ada' }, create: { id: 'u1', name: 'Ada', coins: 0 } }, { id: 'u1', name: 'Ada', coins: 20 });
  assert.deepEqual(written(changes), [['users.u1.name', 'Ada', 'literal']]);
  assert.deepEqual(toTable(changes), [['users', ['id', 'email', 'coin_balance', 'role'], null, true]]);
  assert.deepEqual(read(changes).at(-1), ['users.u1.coin_balance', 20]);
});
test('upsert that computes, and one whose result lacks the column', () => {
  const upsert = (update, create, result) => written(run('User.upsert', { where: { id: 'u1' }, update, create: { id: 'u1', ...create } }, result));
  assert.deepEqual(upsert({ coins: { increment: 1 } }, { coins: 1 }, { id: 'u1', coins: 8 }), [['users.u1.coin_balance', 8, 'computed']]);
  assert.deepEqual(upsert({ coins: 5 }, { coins: 0 }, { id: 'u1' }), [['users.u1.coin_balance', undefined, 'literal']]);
  assert.deepEqual(upsert({ coins: 5 }, { coins: 5 }, { id: 'u1' }), [['users.u1.coin_balance', 5, 'literal']]);
});
test('upsert with an empty update: perhaps nothing was written', () => {
  const changes = run('User.upsert', { where: { id: 'u1' }, update: {}, create: { id: 'u1', coins: 0 } }, { id: 'u1', coins: 20 });
  assert.deepEqual([changes.writes, toTable(changes)], [[], [['users', USER, null, true]]]);
});

test('a nested create in an upsert: only one of the two branches ran', () => {
  const changes = run('User.upsert', { where: { id: 'u1' }, update: { name: 'Ada' }, create: { id: 'u1', name: 'Ada', orders: { create: { total: 5 } } } }, { id: 'u1', name: 'Ada' });
  assert.deepEqual(toRows(changes).at(-1), ['orders', ORDER, null, null]);
  const deeper = { where: { id: 7 }, update: {}, create: { total: 5, user: { create: { id: 'u2' } } } };
  const inside = run('User.update', { where: { id: 'u1' }, data: { orders: { upsert: [deeper] } } }, { id: 'u1' });
  // Its foreign key is one of the columns of a row that is new.
  assert.deepEqual(toRows(inside).map(([table, columns]) => [table, columns]), [['orders', ORDER], ['users', USER]]);
  assert.deepEqual(kinds(inside), [['orders', 'change'], ['users', 'insert']]);
});
test('upsert: the key in where counts only if create gives the same one', () => {
  const upsert = (where, update, create, result) => run('User.upsert', { where, update, create }, result), name = 'Ada';
  // The database makes the id of the new row, or create gives another one: the row in where may not exist.
  for (const [where, create] of [[{ id: '' }, { email: 'a@b.c', name }], [{ id: 'u1' }, { id: 'u2', name }], [{ email: 'a@b.c' }, { id: 'u3', name }]]) {
    const changes = upsert(where, { name }, create, { name });
    assert.deepEqual([changes.writes, toRows(changes), read(changes)],
      [[], [['users', ['name'], 1, null], ['users', ['id', 'email', 'coin_balance', 'role'], null, null]], [['users.null.name', 'Ada']]]);
  }
  const moved = upsert({ id: 'u1' }, { id: 'u9' }, { id: 'u1' }, { name });
  assert.deepEqual([moved.writes, toRows(moved)], [[], [['users', null, 1, null]]]);
  assert.deepEqual(written(upsert({ id: '' }, { name }, { name }, { id: 'u7', name })), [['users.u7.name', 'Ada', 'literal']]);
});

for (const [operation, args, count, expected] of [
  ['User.createMany', { data: [{ id: 'u1' }] }, 3, ['users', USER, 3, false]], ['User.createMany', { data: [] }, 0, ['users', USER, 0, false]],
  ['User.createMany', { data: [{ id: 'u1' }], skipDuplicates: true }, 0, ['users', USER, 0, true]],
  ['User.updateMany', { where: { coins: { lt: 0 } }, data: { coins: 0 } }, 3, ['users', ['coin_balance'], 3, false]],
  ['User.updateMany', { where: { coins: { lt: 0 } }, data: { coins: 0 } }, 0, ['users', ['coin_balance'], 0, false]],
  ['Note.updateMany', { where: { read: false }, data: { read: true } }, 0, ['notes', ['read'], 0, true]],
  ['Note.updateMany', { where: { read: { not: true } }, data: { read: true } }, 0, ['notes', ['read'], 0, true]],
  ['Note.updateMany', { where: { NOT: { read: true } }, data: { read: { set: true } } }, 0, ['notes', ['read'], 0, true]],
  ['Note.updateMany', { where: { id: 1, readAt: null }, data: { readAt: '2026-12-27T09:00:00.000Z' } }, 0, ['notes', ['read_at'], 0, true]],
  ['Note.updateMany', { where: { read: true }, data: { read: true } }, 0, ['notes', ['read'], 0, false]],
  ['Note.updateMany', { where: { readAt: null }, data: { read: true } }, 0, ['notes', ['read'], 0, false]],
  ['Note.deleteMany', { where: { read: true } }, 0, ['notes', null, 0, true]], ['Note.deleteMany', {}, 5, ['notes', null, 5, true]],
  ['Note.deleteMany', { where: { id: 1 } }, 0, ['notes', null, 0, false]], ['Member.deleteMany', { where: { teamId: 't1' } }, 0, ['members', null, 0, true]],
  ['Member.deleteMany', { where: { teamId: 't1', userId: 'u1' } }, 0, ['members', null, 0, false]],
]) test(`${operation} ${JSON.stringify(args)}: ${count} rows`, () => {
  const changes = run(operation, args, { count });
  assert.deepEqual([changes.reads, changes.writes, toTable(changes)], [[], [], [expected]]);
});
test('updateMany and deleteMany with the whole key and one row are like update and delete', () => {
  assert.deepEqual(written(run('Order.updateMany', { where: { id: 7, userId: 'u1' }, data: { total: '9.90' } }, { count: 1 })), [['orders.7.total', '9.90', 'literal']]);
  assert.deepEqual(written(run('Order.deleteMany', { where: { id: 7, userId: 'u1' } }, { count: 1 })), ORDER.map((column) => [`orders.7.${column}`, undefined, 'deleted']));
});
test('delete', () => {
  const changes = run('Order.delete', { where: { id: 7 } }, { id: 7, userId: 'u1', total: '5' });
  assert.deepEqual(written(changes), ORDER.map((column) => [`orders.7.${column}`, undefined, 'deleted']));
  assert.deepEqual([changes.reads.length, changes.reads[0].fromWrite], [3, true]);
});
test('deleting what is not there: the key is given, so the store can see whether it was deleted before', () => {
  for (const changes of [run('Order.delete', { where: { id: 7 } }, null, missing), run('Order.deleteMany', { where: { id: 7 } }, { count: 0 })])
    assert.deepEqual([toTable(changes), changes.tableWrites[0].key], [[['orders', null, 0, false]], { id: '7' }]);
});
test('createManyAndReturn and updateManyAndReturn: each row that came back', () => {
  const made = run('Order.createManyAndReturn', { data: [{ total: 1 }, { total: 2 }] }, [{ id: 1, userId: null, total: '1' }, { id: 2, userId: null, total: '2' }]);
  assert.deepEqual([written(made).length, written(made)[5], made.tableWrites, made.reads.length], [6, ['orders.2.total', '2', 'literal'], [], 6]);
  const changed = run('Order.updateManyAndReturn', { where: { userId: 'u1' }, data: { total: { increment: 1 } } }, [{ id: 1, total: '2' }, { id: 2, total: '3' }]);
  assert.deepEqual([written(changed), changed.tableWrites], [[['orders.1.total', '2', 'computed'], ['orders.2.total', '3', 'computed']], []]);
  const without = run('Order.updateManyAndReturn', { where: { userId: 'u1' }, data: { total: 1 }, select: { total: true } }, [{ total: '1' }, { total: '1' }]);
  assert.deepEqual([without.writes, toTable(without)], [[], [['orders', ['total'], 2, false]]]);
  assert.deepEqual(toTable(run('Order.updateManyAndReturn', { where: { userId: 'u1' }, data: { total: 1 } }, [])), [['orders', ['total'], 0, false]]);
  const cut = run('Order.updateManyAndReturn', { data: { total: 1 } }, [{ id: 1, total: '1' }], { event: { truncated: true } });
  assert.deepEqual([written(cut).length, toTable(cut)], [1, [['orders', ['total'], null, false]]]);
});

test('a nested create that did not come back', () => {
  const changes = run('User.update', { where: { id: 'u1' }, data: { coins: 20, orders: { create: { total: 30 } } } }, { id: 'u1', coins: 20 });
  assert.deepEqual([written(changes), toTable(changes)], [[['users.u1.coin_balance', 20, 'literal']], [['orders', ORDER, 1, false], ['orders', ['user_id'], null, false]]]);
});
test('a nested create below a new row: what came back is new', () => {
  const data = { id: 'u1', orders: { create: [{ total: 30 }, { total: 5 }] } };
  const all = run('User.create', { data, include: { orders: true } }, { id: 'u1', orders: [{ id: 7, userId: 'u1', total: '30' }, { id: 8, userId: 'u1', total: '5' }] });
  assert.deepEqual([written(all).slice(USER.length).map(([name]) => name), all.tableWrites], [[7, 8].flatMap((id) => ORDER.map((column) => `orders.${id}.${column}`)), []]);
  const one = run('User.create', { data, include: { orders: { take: 1 } } }, { id: 'u1', orders: [{ id: 7, total: '30' }] });
  assert.deepEqual([written(one).length, toTable(one)], [USER.length + ORDER.length, [['orders', ORDER, 1, false]]]);
});
test('a nested create below a row that was there: what came back may be old', () => {
  const changes = run('User.update', { where: { id: 'u1' }, data: { orders: { create: { total: 30 } } }, include: { orders: true } },
    { id: 'u1', orders: [{ id: 1, total: '4' }, { id: 7, total: '30' }] });
  assert.deepEqual([changes.writes, toTable(changes)], [[], [['orders', ORDER, 1, false]]]);
});
test('other nested writes: which columns, not how many rows', () => {
  const nested = (orders) => toTable(run('User.update', { where: { id: 'u1' }, data: { orders } }, { id: 'u1' })).map(([table, columns, rows]) => [table, columns, rows]);
  assert.deepEqual(nested({ update: { where: { id: 7 }, data: { total: 5 } } }), [['orders', ['total'], null]]);
  assert.deepEqual(nested({ updateMany: [{ where: {}, data: { total: 5 } }] }), [['orders', ['total'], null]]);
  assert.deepEqual(nested({ upsert: [{ where: { id: 7 }, update: {}, create: {} }] }), [['orders', ORDER, null]]);
  assert.deepEqual(nested({ connectOrCreate: [{ where: { id: 7 }, create: {} }] }), [['orders', ORDER, null], ['orders', ORDER, null]]);
  assert.deepEqual(nested({ delete: { id: 7 } }), [['orders', null, null]]);
  assert.deepEqual(nested({ deleteMany: {} }), [['orders', null, null]]);
  assert.deepEqual(nested({ createMany: { data: [{ total: 1 }, { total: 2 }], skipDuplicates: true } }), [['orders', ORDER, null]]);
});
test('connect, disconnect and set change a foreign key: which column it is, only the row that came back tells', () => {
  const nested = (operation, args, result = {}, more) => toRows(run(operation, args, result, more)), row = (id, columns = ORDER) => ['orders', columns, null, id && { id }];
  const ofUser = (orders, more) => nested('User.update', { where: { id: 'u1' }, data: { orders } }, {}, more);
  const ofOrder = (user, result, more) => nested('Order.update', { where: { id: 7 }, data: { user } }, result, more);
  // An order has `user` and `userId`: the key is in this table, whichever side the write starts from.
  assert.deepEqual([ofUser({ connect: [{ id: 7 }, { id: 8 }] }), ofUser({ disconnect: [{ id: 7 }] })], [[row('7'), row('8')], [row('7')]]);
  // Of rows that nobody names only that key can change. `set` lets go of such rows.
  const unknown = row(null, ['user_id']);
  assert.deepEqual([ofUser({ connect: [{ total: 5 }] }), ofUser({ set: [{ id: 7 }] }), ofUser({ set: [] })], [[unknown], [row('7'), unknown], [unknown]]);
  assert.deepEqual(ofUser({ connect: Array.from({ length: 201 }, (_, id) => ({ id })) }), [unknown]);
  const back = (userId, more) => ({ id: 7, userId, total: '5', ...more }), key = [row('7', ['user_id'])], any = [row('7')];
  assert.deepEqual([ofOrder({ connect: { id: 'u1' } }, back('u1')), ofOrder({ connect: { id: 'u1' } }, { id: 7, userId: 'u1' }), ofOrder({ connect: { id: 'u1' } }, back('u2'))], [key, any, any]);
  assert.deepEqual([ofOrder({ connect: { email: 'a@b.c' } }, back('u1')), ofOrder({ disconnect: true }, back(null)), ofOrder({ disconnect: true })], [any, key, any]);
  assert.deepEqual([ofOrder({ create: { id: 'u9' } }, back('u9')), ofOrder({ create: { name: 'Ada' } }, back('u9'))], [[['users', USER, 1, null], ...key], [['users', USER, 1, null], ...any]]);
  assert.deepEqual(ofOrder({ connectOrCreate: { where: { id: 'u9' }, create: { id: 'u9' } } }, back('u9')), [['users', USER, null, null], ...key]);
  assert.deepEqual(ofOrder({ upsert: { create: { id: 'u9' }, update: {} } }, back('u9')), [['users', USER, null, null], ...any]);
  assert.deepEqual(ofOrder({ delete: true }, back(null)), [['users', null, null, null], ...key]);
  assert.deepEqual([
    ofOrder({ disconnect: false }, back('u1')), ofOrder({ delete: false }, back('u1')), ofOrder({ update: { name: 'Ada' } }, back('u1'))], [[], [], [['users', ['name'], null, null]]]);
  const created = run('Order.create', { data: { total: 5, user: { connect: { id: 'u1' } } } }, back('u1'));
  assert.deepEqual([written(created).map(([name]) => name), created.tableWrites], [ORDER.map((column) => `orders.7.${column}`), []]);
  const upsert = (result) => nested('Order.upsert', { where: { id: 7 }, create: { id: 7 }, update: { user: { connect: { id: 'u1' } } } }, result);
  assert.deepEqual([upsert(back('u1')), upsert({})], [[row('7'), ...key], [row('7'), ...any]]);

  // The key of the row itself is no candidate, though it is the same number.
  const Page = { schema: null, table: 'pages', fields: fieldsOf('id Int, authorId=author_id Int, views Int, author [Author]') };
  const Author = { schema: null, table: 'authors', fields: fieldsOf('id Int, pages [Page]') };
  const pages = { models: { Page, Author }, catalog: catalogOf({ pages: { id: 'int4*', author_id: 'int4', views: 'int4' }, authors: { id: 'int4*' } }) };
  assert.deepEqual(nested('Page.update', { where: { id: 1 }, data: { author: { connect: { id: 1 } } } }, { id: 1, authorId: 1, views: 0 }, pages), [['pages', ['author_id'], null, { id: '1' }]]);

  // `userId` belongs to another relation, and `user` hangs on `reviewerId`.
  const reviewed = { catalog: catalogOf({ users: TABLES.users, orders: { ...TABLES.orders, reviewer_id: 'text' } }),
    models: { User: models.User, Order: { ...models.Order, fields: fieldsOf('id Int, userId=user_id String, reviewerId=reviewer_id String, total Decimal, writer [User], user [User]') } } };
  const review = (result) => ofOrder({ connect: { id: 'u3' } }, result, reviewed), columns = [...ORDER, 'reviewer_id'];
  assert.deepEqual([review(back('u1', { reviewerId: 'u3' })), review(back('u3', { reviewerId: 'u3' })), review({ id: 7 })],
    [[row('7', ['reviewer_id'])], [row('7', ['user_id', 'reviewer_id'])], [row('7', columns)]]);

  // Under any other name it can be in both tables. A list means that it is not in the row around it.
  const other = { models: { ...models, Order: { ...models.Order, fields: fieldsOf('id Int, buyer=user_id String, total Decimal, user [User]') } } }, user = ['users', USER, null, { id: 'u1' }];
  assert.deepEqual([ofUser({ connect: { id: 7 } }, other), ofUser({ connect: [{ id: 7 }] }, other), ofUser({ set: [] }, other)], [[row('7'), user], [row('7')], [row(null)]]);
  assert.deepEqual([ofOrder({ connect: { id: 'u1' } }, {}, other), ofOrder({ connect: { id: 'u1' } }, { id: 7, buyer: 'u1', total: '5' }, other)], [[user, ...any], [user, ...key]]);
  // A model that belongs to itself, and one without a key of its own for the relation.
  const Node = { schema: null, table: 'nodes', fields: fieldsOf('id Int, parentId=parent_id Int, updatedAt=updated_at DateTime, parent [Node], children [Node], tags [Tag]') };
  const Tag = { schema: null, table: 'tags', fields: fieldsOf('id Int, nodes [Node]') };
  const tree = { models: { Node, Tag }, catalog: catalogOf({ nodes: { id: 'int4*', parent_id: 'int4', updated_at: 'timestamp' }, tags: { id: 'int4*' } }) };
  const ofNode = (data, result) => nested('Node.update', { where: { id: 1 }, data }, result, tree), all = ['id', 'parent_id', 'updated_at'];
  assert.deepEqual([ofNode({ parent: { connect: { id: 2 } } }), ofNode({ parent: { connect: { id: 2 } } }, { id: 1, parentId: 2, updatedAt: '1970-01-01T00:00:00.007Z' })],
    [[['nodes', all, null, { id: '1' }]], [['nodes', ['parent_id', 'updated_at'], null, { id: '1' }]]]);
  assert.deepEqual([ofNode({ children: { connect: [{ id: 3 }] } }), ofNode({ children: { set: [] } })], [[['nodes', all, null, { id: '3' }]], [['nodes', ['parent_id', 'updated_at'], null, null]]]);
  assert.deepEqual(ofNode({ tags: { connect: [{ id: 5 }] } }), [['tags', ['id'], null, { id: '5' }]]);
});

test('many to many: only the table that Prisma keeps between the two changes', () => {
  const Order = { ...models.Order, fields: [...models.Order.fields, ...fieldsOf('tags [Tag]')] }, Tag = { schema: null, table: 'tags', fields: fieldsOf('id Int, name String, orders [Order]') };
  const tables = { ...TABLES, tags: { id: 'int4*', name: 'text' } }, more = { models: { ...models, Order, Tag }, catalog: catalogOf({ ...tables, _OrderToTag: { A: 'int4*', B: 'int4*' } }) };
  const entries = (operation, data, options = more) =>
    run(operation, { where: { id: 7 }, data }, { id: 7 }, options).tableWrites.map(({ table, columns, key, how }) => [table.table, columns, key && key.id, how]);
  const ofOrder = (tags, options) => entries('Order.update', { tags }, options), link = ['_OrderToTag', ['A', 'B'], null, 'change'], tag = ['id', 'name'];
  for (const tags of [{ connect: [{ id: 1 }] }, { connect: { id: 1 } }, { disconnect: [{ id: 1 }] }, { set: [{ id: 1 }] }, { set: [] }]) assert.deepEqual(ofOrder(tags), [link], JSON.stringify(tags));
  assert.deepEqual([ofOrder({ create: { name: 'x' } }), ofOrder({ connectOrCreate: { where: { id: 1 }, create: {} } })], Array(2).fill([['tags', tag, null, 'insert'], link]));
  assert.deepEqual([ofOrder({ delete: [{ id: 1 }] }), ofOrder({ update: { where: { id: 1 }, data: { name: 'x' } } })], [[['tags', null, '1', 'delete'], link], [['tags', ['name'], '1', 'change']]]);
  assert.deepEqual([entries('Tag.update', { orders: { connect: [{ id: 7 }] } }), entries('Order.create', { id: 7, tags: { connect: { id: 1 } } })], [[link], [link]]);
  // Without that table the key can be in the tag. With a second relation between the two models nobody knows which of them the table belongs to.
  const own = ['tags', tag, '1', 'change'], main = { ...Order, fields: [...Order.fields, ...fieldsOf('main [Tag]')] };
  assert.deepEqual([
    ofOrder({ connect: [{ id: 1 }] }, { ...more, catalog: catalogOf(tables) }), ofOrder({ connect: [{ id: 1 }] }, { ...more, models: { ...more.models, Order: main } })], [[own], [own]]);
});
test('one to one: the child that was there loses its parent when another one takes its place', () => {
  const nested = (operation, data, result = { id: 'u1' }) => toRows(run(operation, { where: { id: 'u1' }, data }, result)), left = ['orders', ['user_id'], null, null];
  const connected = ['orders', ORDER, null, { id: '7' }], where = { id: 7 };
  assert.deepEqual(nested('User.update', { orders: { create: {} } }), [['orders', ORDER, 1, null], left]);
  assert.deepEqual(nested('User.update', { orders: { connect: where } }), [connected, left]);
  assert.deepEqual(nested('User.update', { orders: { connectOrCreate: { where, create: {} } } }), [['orders', ORDER, null, null], connected, left]);
  // A list, and a parent that is new: there is no such child.
  for (const [data, result] of [[{ orders: { create: [{}] } }], [{ orders: { createMany: { data: [{}] } } }], [{ orders: { create: {} } }, { id: 'u1', orders: [] }]])
    assert.deepEqual(nested('User.update', data, result), [['orders', ORDER, 1, null]]);
  assert.deepEqual(nested('User.create', { id: 'u1', orders: { create: {} } }), [['orders', ORDER, 1, null]]);
  const upsert = (create, update) => toRows(run('User.upsert', { where: { id: 'u1' }, create: { id: 'u1', ...create }, update }, { id: 'u1' })).filter(([table]) => table === 'orders');
  assert.deepEqual([upsert({ orders: { create: {} } }, {}), upsert({}, { orders: { create: {} } })], [[['orders', ORDER, null, null]], [['orders', ORDER, null, null], left]]);
});
test('what a write may have done to the rows of its table: only added, only taken away, or anything', () => {
  const data = { name: 'Ada' }, where = { email: 'a@b.c' }, old = { catalog: catalogOf({ orders: TABLES.orders }) };
  for (const [action, args, result, how, more] of [
    ['create', { data }, data, 'insert'], ['createMany', { data: [data] }, { count: 1 }, 'insert'], ['createMany', { data: [data], skipDuplicates: true }, { count: 0 }, 'insert'],
    ['createManyAndReturn', { data: [data] }, [data], 'insert'], ['createManyAndReturn', { data: [data] }, null, 'insert'],
    ['update', { where, data }, data, 'change'], ['update', { where, data }, null, 'change', missing],
    ['updateMany', { data }, { count: 2 }, 'change'], ['updateManyAndReturn', { data }, [data], 'change'],
    ['delete', { where }, data, 'delete'], ['deleteMany', {}, { count: 2 }, 'delete'], ['delete', { where }, null, 'delete', missing], ['archive', {}, data, 'change'],
  ]) {
    assert.deepEqual(kinds(run(`User.${action}`, args, result, more)), [['users', how]], action);
    if (!more && action !== 'archive') assert.deepEqual(kinds(run(`User.${action}`, args, result, old)), [[null, how]], `${action}, the table is not known`);
  }
  assert.deepEqual(kinds(run('User.upsert', { where, create: data, update: data }, data)), [['users', 'change'], ['users', 'change']]);
  assert.deepEqual(kinds(run('User.upsert', { where, create: data, update: data }, data, old)), [[null, 'change']]);
  assert.deepEqual(kinds(run('Note.update', { where: { id: 1 }, data: { body: 'x' } }, { id: 1 })), [['notes', 'change']]);
  assert.deepEqual(kinds(run('.executeRaw', ['INSERT …'], 2)), [[null, 'change']]);
  // Of a chained write the arguments are not here, and in them other rows can be changed too. Only a delete has nothing inside.
  for (const [action, how] of [['create', 'change'], ['update', 'change'], ['upsert', 'change'], ['delete', 'delete']])
    assert.deepEqual(kinds(run(`User.${action}`, {}, { id: 'u1' })), [[null, how]], action);
});
test('what a nested write may have done to the rows of its table', () => {
  const ofUser = (orders) => kinds(run('User.update', { where: { id: 'u1' }, data: { orders } }, { id: 'u1' }));
  const ofOrder = (user) => kinds(run('Order.update', { where: { id: 7 }, data: { user } }, { id: 7 }));
  for (const orders of [{ create: [{}] }, { createMany: { data: [{}] } }, { createMany: { data: [{}], skipDuplicates: true } }]) assert.deepEqual(ofUser(orders), [['orders', 'insert']]);
  for (const orders of [{ delete: [{ id: 7 }] }, { deleteMany: {} }]) assert.deepEqual(ofUser(orders), [['orders', 'delete']]);
  for (const orders of [{ update: { where: { id: 7 }, data: { total: 5 } } }, { updateMany: { where: {}, data: { total: 5 } } }, { upsert: { where: { id: 7 }, create: {}, update: {} } },
    { connect: [{ id: 7 }] }, { disconnect: { id: 7 } }, { set: [] }]) assert.deepEqual(ofUser(orders), [['orders', 'change']]);
  assert.deepEqual(ofUser({ create: {} }), [['orders', 'insert'], ['orders', 'change']]);
  assert.deepEqual(ofUser({ connectOrCreate: [{ where: { id: 7 }, create: {} }] }), [['orders', 'insert'], ['orders', 'change']]);
  // The key is in the order: no user that was there changes.
  for (const user of [{ create: {} }, { connectOrCreate: { where: { id: 'u1' }, create: {} } }]) assert.deepEqual(ofOrder(user), [['users', 'insert'], ['orders', 'change']]);
  assert.deepEqual([ofOrder({ connect: { id: 'u1' } }), ofOrder({ delete: true })], [[['orders', 'change']], [['users', 'delete'], ['orders', 'change']]]);
});
test('a model behind a view: the table that is written is not known, nor what a trigger does instead', () => {
  const Active = { schema: null, table: 'active_users', fields: fieldsOf('id String, name String') };
  const more = { catalog: marked(catalogOf({ ...TABLES, active_users: { id: 'text', name: 'text' } }), 'active_users', 'view'), models: { ...models, Active } };
  const where = { id: 'u1' }, data = { name: 'Ada' };
  const operations = [['create', { data }, data], ['update', { where, data }, data], ['updateMany', { data }, { count: 2 }], ['delete', { where }, data], ['deleteMany', {}, { count: 2 }]];
  for (const [action, args, result] of operations) {
    const changes = run(`Active.${action}`, args, result, more);
    assert.deepEqual([changes.writes, changes.tableWrites.map(({ table, columns, key, how }) => [table, columns, key, how])], [[], [[null, null, null, 'change']]], action);
  }
});

test('reads without cells, raw writes, actions that are not known', () => {
  for (const [operation, result] of [['User.aggregate', { _sum: { coins: 5 } }], ['User.count', 5], ['User.groupBy', [{ name: 'Ada', _count: 2 }]], ['.queryRaw', [{ coins: 5 }]]])
    assert.deepEqual(run(operation, {}, result), nothing, operation);
  assert.deepEqual(toTable(run('.executeRaw', ['UPDATE …'], 2)), [[null, null, 2, true]]);
  assert.deepEqual(toTable(run('User.archive', { where: { id: 'u1' } }, { id: 'u1' })), [['users', null, null, true]]);
});
test('a chained read gives the rows of the other model', () => {
  assert.deepEqual(read(run('User.findUnique', {}, { id: 'u1', coins: 50 })), [['users.u1.id', 'u1'], ['users.u1.coin_balance', 50]]);
});
test('a chained write: prisma.order.update(…).user() writes orders, not users', () => {
  for (const action of ['create', 'update', 'upsert', 'delete']) {
    const changes = run(`User.${action}`, {}, { id: 'u1', coins: 50 });
    assert.deepEqual([changes.writes, toTable(changes), changes.reads.length], [[], [[null, null, null, true]], 2], action);
  }
  assert.deepEqual(toTable(run('User.update', {}, null, missing)), [[null, null, 0, false]]);
});

test('a key of two columns, under its own name and in the result', () => {
  assert.deepEqual(written(run('Member.update', { where: { teamId_userId: { teamId: 't1', userId: 'u1' } }, data: { level: 2 } }, { level: 2 })), [['members.t1+u1.level', 2, 'literal']]);
  assert.deepEqual(read(run('Member.findMany', { where: { teamId: 't1' }, select: { userId: true, level: true } }, [{ userId: 'u1', level: 2 }])),
    [['members.t1+u1.user_id', 'u1'], ['members.t1+u1.level', 2]]);
  assert.deepEqual(toTable(run('Member.updateMany', { where: { teamId: 't1' }, data: { level: 2 } }, { count: 1 })), [['members', ['level'], 1, false]]);
  assert.deepEqual(run('Member.findMany', {}, [{ teamId: 't1', userId: 'u1' }]).reads[0].keyNames, { team_id: 'teamId', user_id: 'userId' });
  assert.equal(written(run('Member.create', { data: { teamId: 't1', userId: 'u1', level: 1 } }, {})).length, MEMBER.length);
});
test('one of the times may be an @updatedAt field, and the models do not say which: no cell is claimed', () => {
  const back = { id: 1, body: 'x' }, where = { id: 1 }, times = ['read_at', 'created_at', 'updated_at'];
  const changes = run('Note.update', { where, data: { body: 'x' } }, back);
  assert.deepEqual([written(changes), toRows(changes)], [[['notes.1.body', 'x', 'literal']], [['notes', times, null, { id: '1' }]]]);
  assert.deepEqual(toRows(run('Note.update', { where, data: { updatedAt: '2026-12-27T09:00:00.000Z' } }, back)), [['notes', ['read_at', 'created_at'], null, { id: '1' }]]);
  assert.deepEqual(run('Note.update', { where, data: {} }, back).tableWrites, []);
  assert.deepEqual(toRows(run('Note.updateMany', { where: { read: false }, data: { read: true } }, { count: 3 })), [['notes', ['read'], 3, null], ['notes', times, null, null]]);
  assert.deepEqual(toRows(run('Note.updateMany', { where, data: { read: true } }, { count: 1 })), [['notes', times, null, { id: '1' }]]);
  assert.deepEqual(toRows(run('Note.updateManyAndReturn', { data: { read: true } }, [{ id: 1 }, { id: 2 }])), ['1', '2'].map((id) => ['notes', times, null, { id }]));
  assert.deepEqual(toRows(run('Note.upsert', { where, update: { body: 'x' }, create: { id: 1, body: 'x' } }, back)), [['notes', ['id', 'read', ...times], null, { id: '1' }]]);
  const User = { ...models.User, fields: [...models.User.fields, ...fieldsOf('notes [Note]')] };
  const nested = run('User.update', { where: { id: 'u1' }, data: { notes: { update: { where, data: { body: 'x' } } } } }, { id: 'u1' }, { models: { ...models, User } });
  assert.deepEqual(toRows(nested), [['notes', ['body', ...times], null, { id: '1' }]]);
});
test('a time that came back and is not of this moment was not set by this write', () => {
  const at = Date.parse('2026-12-27T09:00:00.250Z'), now = { event: { at } }, where = { id: 1 }, old = '2026-12-27T08:58:00.000Z';
  const times = (result, more = now) => run('Note.update', { where, data: { body: 'x' } }, { id: 1, ...result }, more).tableWrites.map(({ columns }) => columns);
  assert.deepEqual(times({ readAt: null, createdAt: old, updatedAt: '2026-12-27T09:00:00.100Z' }), [['updated_at']]);
  assert.deepEqual(times({ readAt: null, createdAt: old, updatedAt: old }), []);
  assert.deepEqual(times({ createdAt: old }), [['read_at', 'updated_at']]);
  // The row of an upsert may be new, and there a column without a value is null.
  const upsert = (create, result, more = now) =>
    toRows(run('Note.upsert', { where, update: { body: 'x' }, create: { id: 1, body: 'x', ...create } }, { id: 1, createdAt: old, updatedAt: old, ...result }, more));
  assert.deepEqual(upsert({ readAt: old }, { readAt: old }), [['notes', ['id', 'read', 'read_at'], null, { id: '1' }]]);
  assert.deepEqual(upsert({}, { readAt: null }), [['notes', ['id', 'read', 'read_at'], null, { id: '1' }]]);
  assert.deepEqual(upsert({}, { readAt: old }), [['notes', ['id', 'read'], null, { id: '1' }]]);
  // A trigger can set any moment, also an old one.
  const all = ['id', 'read', 'read_at', 'created_at', 'updated_at'], touched = (event) => ({ ...now, catalog: triggered(catalog, 'notes', event) });
  assert.deepEqual(['insert', 'update', 'delete'].map((event) => upsert({}, { readAt: old }, touched(event))[0][1]), [all, all, ['id', 'read']]);
  assert.deepEqual(['insert', 'update', 'delete'].map((event) => times({ readAt: null, createdAt: old, updatedAt: old }, touched(event))), [[], [all], []]);
  // An adapter writes and reads a `timestamptz` in the clock of the session: what Prisma set comes back as it was. A `date` is as old as its day.
  const zoned = { ...now, catalog: catalogOf({ notes: { ...TABLES.notes, read_at: 'timestamptz', updated_at: 'date' } }, { timeZone: 'Europe/Istanbul' }) };
  assert.deepEqual(times({ readAt: '2026-12-27T09:00:00.100Z', createdAt: old, updatedAt: '2026-12-27T00:00:00.000Z' }, zoned), [['read_at', 'updated_at']]);
  assert.deepEqual(times({ readAt: '2026-12-27T12:00:00.100Z', createdAt: old, updatedAt: '2026-12-25T00:00:00.000Z' }, zoned), []);
});
test('null in a column of JSON: SQL and JSON have one each, and Prisma gives both as null', () => {
  const more = { catalog: catalogOf({ settings: { id: 'int4*', data: 'jsonb' } }), models: { Setting: { schema: null, table: 'settings', fields: fieldsOf('id Int, data Json') } } };
  const changes = run('Setting.update', { where: { id: 1 }, data: { data: null } }, { id: 1, data: null }, more);
  assert.deepEqual([read(changes), changes.writes.map(({ value, stored }) => [value, stored])], [[['settings.1.id', 1]], [[null, undefined]]]);
});

const PRICES = { prices: { id: 'int4*', price: 'numeric(10,2)', rate: 'numeric(2,1)', at: 'timestamp(0)', total: 'numeric(10,2)=price', name: 'text' } };
const Price = { schema: null, table: 'prices', fields: fieldsOf('id Int, price Decimal, rate Decimal, at DateTime, total Decimal, name String') };
const prices = { catalog: catalogOf(PRICES), models: { Price } };
const cellsOf = ({ writes }) => writes.map(({ cell, stored, how }) => [cell.column, stored, how]);
test('the column rounds what it gets', () => {
  const data = { price: 59.970000000000006, rate: '4.25', at: '2026-12-27T09:00:00.500Z' };
  const held = [['price', '59.97', 'literal'], ['rate', '4.3', 'literal'], ['at', '2026-12-27 09:00:01.000', 'literal'], ['total', undefined, 'computed']];
  assert.deepEqual(cellsOf(run('Price.updateMany', { where: { id: 1 }, data }, { count: 1 }, prices)), held);
  assert.deepEqual(cellsOf(run('Price.update', { where: { id: 1 }, data, select: { id: true } }, { id: 1 }, prices)), held);
  assert.deepEqual(cellsOf(run('Price.create', { data: { id: 1, ...data }, select: { id: true } }, { id: 1 }, prices)).slice(1, 4), held.slice(0, 3));
});
test('a generated column changes only with a column it is computed from', () => {
  const update = (data, result) => run('Price.update', { where: { id: 1 }, data }, result, prices);
  assert.deepEqual(cellsOf(update({ price: 5 }, { id: 1, price: '5', total: '17.50' })), [['price', '5', 'literal'], ['total', '17.5', 'computed']]);
  assert.deepEqual(cellsOf(update({ name: 'x' }, { id: 1, price: '5', total: '17.50', name: 'x' })), [['name', 'x', 'literal']]);
  assert.deepEqual(update({}, { id: 1 }), { ...nothing, reads: update({}, { id: 1 }).reads });
  const many = (data, count) => toRows(run('Price.updateMany', { data }, { count }, prices));
  assert.deepEqual([many({ price: 5 }, 3), many({ price: 5 }, 0)], [[['prices', ['price', 'total'], 3, null], ['prices', ['at'], null, null]], [['prices', ['price', 'total'], 0, null]]]);
  assert.deepEqual([many({ name: 'x' }, 3), many({ name: 'x' }, 0)], [[['prices', ['name'], 3, null], ['prices', ['at'], null, null]], [['prices', ['name'], 0, null]]]);
  const upsert = run('Price.upsert', { where: { id: 1 }, update: { price: 5 }, create: { id: 1, price: 5 } }, { id: 1, price: '5', total: '17.50' }, prices);
  assert.deepEqual([cellsOf(upsert), toRows(upsert)], [[['price', '5', 'literal'], ['total', '17.5', 'computed']], [['prices', ['id', 'rate', 'at', 'name'], null, { id: '1' }]]]);
  const other = run('Price.upsert', { where: { id: 1 }, update: { name: 'x' }, create: { id: 1, name: 'x' } }, { id: 1 }, prices);
  assert.deepEqual([cellsOf(other), toRows(other)], [[['name', 'x', 'literal']], [['prices', ['id', 'price', 'rate', 'at', 'total'], null, { id: '1' }]]]);
});
test('a generated column whose source is only suspected is only suspected too', () => {
  const Visit = { schema: null, table: 'visits', fields: fieldsOf('id Int, seen DateTime, day String, note String') };
  const visits = { models: { Visit }, catalog: catalogOf({ visits: { id: 'int4*', seen: 'timestamp', day: 'text=seen', note: 'text' } }) }, old = { event: { at: Date.now() } };
  const update = (result, more = {}) => run('Visit.update', { where: { id: 1 }, data: { note: 'x' } }, { id: 1, ...result }, { ...visits, ...more });
  assert.deepEqual([cellsOf(update({})), toRows(update({}))], [[['note', 'x', 'literal']], [['visits', ['seen', 'day'], null, { id: '1' }]]]);
  assert.deepEqual(toRows(update({ seen: '2020-01-01T00:00:00.000Z' }, old)), []);
  assert.deepEqual(toRows(run('Visit.updateMany', { data: { note: 'x' } }, { count: 2 }, visits)), [['visits', ['note'], 2, null], ['visits', ['seen', 'day'], null, null]]);
  const User = { ...models.User, fields: [...models.User.fields, ...fieldsOf('visits [Visit]')] };
  const nested = run('User.update', { where: { id: 'u1' }, data: { visits: { update: { where: { id: 1 }, data: { note: 'x' } } } } }, { id: 'u1' },
    { models: { User, Visit }, catalog: catalogOf({ users: TABLES.users, visits: { id: 'int4*', seen: 'timestamp', day: 'text=seen', note: 'text' } }) });
  assert.deepEqual(toRows(nested), [['visits', ['note', 'seen', 'day'], null, { id: '1' }]]);
});
test('a trigger can change what is written: only the result tells', () => {
  const from = { ...prices, catalog: triggered(prices.catalog, 'prices', 'insert', 'update') }, where = { id: 1 }, data = { name: 'Ada' };
  const others = ['prices', ['id', 'price', 'rate', 'at', 'total'], null, { id: '1' }];
  const silent = run('Price.updateMany', { where, data }, { count: 1 }, from);
  assert.deepEqual([cellsOf(silent), toRows(silent)], [[['name', undefined, 'literal']], [others]]);
  const price = run('Price.updateMany', { where, data: { price: 5 } }, { count: 1 }, from);
  assert.deepEqual([cellsOf(price), toRows(price)], [[['price', undefined, 'literal'], ['total', undefined, 'computed']], [['prices', ['id', 'rate', 'at', 'name'], null, { id: '1' }]]]);
  const back = run('Price.update', { where, data }, { id: 1, name: 'ada' }, from);
  assert.deepEqual([cellsOf(back)[0], toRows(back)], [['name', 'ada', 'literal'], [others]]);
  assert.deepEqual(toRows(run('Price.updateMany', { data }, { count: 3 }, from))[0], ['prices', Object.keys(PRICES.prices), 3, null]);
  assert.deepEqual(toRows(run('Price.updateMany', { where, data }, { count: 0 }, from)), [['prices', ['name'], 0, { id: '1' }]]);
  assert.deepEqual(toRows(run('Price.update', { where, data }, null, { ...from, ...missing })), [['prices', ['name'], 0, { id: '1' }]]);
  assert.deepEqual(cellsOf(run('Price.create', { data: { id: 1, ...data } }, { id: 1 }, from)).at(-1), ['name', undefined, 'literal']);
});
test('a trigger can change a key that is a text: only where and the result name the row', () => {
  const Account = { schema: null, table: 'accounts', fields: fieldsOf('email String, coins Int') };
  const from = triggered(catalogOf({ accounts: { email: 'text*', coins: 'int4' } }), 'accounts', 'insert', 'update');
  const change = (action, args, result) => {
    const changes = run(`Account.${action}`, args, result, { catalog: from, models: { Account } });
    return [[...new Set(changes.writes.map(({ cell }) => cell.key.email))],
      changes.tableWrites.map(({ columns, rows, key }) => [columns, rows, key && key.email]), [...new Set(changes.reads.map(({ cell }) => cell.key && cell.key.email))]];
  };
  const where = { email: 'Cem@X.Y' }, data = { ...where, coins: 22 }, all = ['email', 'coins'], back = { email: 'cem@x.y', coins: 22 };
  assert.deepEqual([change('create', { data }, { coins: 22 }), change('create', { data }, back)], [[[], [[all, 1, null]], [null]], [['cem@x.y'], [], ['cem@x.y']]]);
  const upsert = { where, create: data, update: { coins: 22 } };
  assert.deepEqual([change('upsert', upsert, { coins: 22 }), change('upsert', upsert, back)],
    [[[], [[all, 1, null], [['email'], null, null]], [null]], [['cem@x.y'], [[['email'], null, 'cem@x.y']], ['cem@x.y']]]);
  assert.deepEqual(change('update', { where, data: { email: 'Eve@X.Y', coins: 22 } }, { coins: 22 }), [[], [[null, 1, null]], [null]]);
  assert.deepEqual(change('update', { where, data: { coins: 22 } }, { coins: 22 }), [['Cem@X.Y'], [[['email'], null, 'Cem@X.Y']], ['Cem@X.Y']]);
  assert.deepEqual(change('delete', { where }, { coins: 22 }), [['Cem@X.Y'], [], ['Cem@X.Y']]);
});
test('an update that gives the row another key: the one in where is no longer its key', () => {
  const Mail = { schema: null, table: 'mails', fields: fieldsOf('mail String, n Int') }, User = { ...models.User, fields: [...models.User.fields, ...fieldsOf('mails [Mail]')] };
  const more = { models: { ...models, User, Mail }, catalog: catalogOf({ ...TABLES, mails: { mail: 'int4*', n: 'int4' } }) }, where = { mail: 5 }, data = { mail: { increment: 1 } };
  const rows = (action, args, result, event) => toRows(run(`Mail.${action}`, args, result, { ...more, ...event }));
  assert.deepEqual([rows('update', { where, data }, {}), rows('updateMany', { where, data }, { count: 1 })], Array(2).fill([['mails', null, 1, null]]));
  assert.deepEqual([rows('update', { where, data }, null, missing), rows('updateMany', { where, data }, { count: 0 })], Array(2).fill([['mails', ['mail'], 0, { mail: '5' }]]));
  const nested = (changes) => toRows(run('User.update', { where: { id: 'u1' }, data: { mails: { update: { where, data: changes } } } }, { id: 'u1' }, more));
  assert.deepEqual([nested(data), nested({ n: 5 })], [[['mails', null, null, null]], [['mails', ['n'], null, { mail: '5' }]]]);
  // The same if the key is computed from what was set.
  const computed = { ...more, catalog: catalogOf({ ...TABLES, mails: { mail: 'int4*=n', n: 'int4' } }) };
  const update = (result) => run('Mail.update', { where, data: { n: 6 } }, result, computed);
  const said = (changes) => [changes.writes.map(({ cell }) => [cell.column, cell.key.mail]), toRows(changes), changes.reads.map(({ cell }) => cell.key)];
  assert.deepEqual([said(update({ n: 6 })), said(update({ n: 6, mail: 12 }))],
    [[[], [['mails', null, 1, null]], [null]], [[['n', '12'], ['mail', '12']], [], [{ mail: '12' }, { mail: '12' }]]]);
  assert.deepEqual(toRows(run('Mail.updateMany', { where, data: { n: 6 } }, { count: 1 }, computed)), [['mails', null, 1, null]]);
});
test('an update that gives rows another key: the old rows are gone, and it does not name them', () => {
  const data = { id: 'u9' }, back = { id: 'u9', name: 'Ada' }, byMail = { email: 'a@b.c' }, all = USER.filter((name) => name !== 'id');
  const change = (operation, args, result, more) => {
    const changes = run(operation, args, result, more);
    return [[...new Set(changes.writes.map(({ cell }) => keyText(cell.key)))], changes.tableWrites.map(({ table, how, columns, rows, key }) => [table.table, how, columns, rows, key])];
  };
  // Under its new key a row has brought along what `data` does not name.
  const any = (rows) => ['users', 'change', null, rows, null], gone = ['users', 'delete', null, null, null], beside = ['users', 'change', all, null, { id: 'u9' }];
  assert.deepEqual(change('User.update', { where: byMail, data }, back), [['u9'], [gone, beside]]);
  assert.deepEqual(change('User.updateMany', { where: byMail, data }, { count: 1 }), [['u9'], [gone, beside]]);
  assert.deepEqual(change('User.updateManyAndReturn', { where: byMail, data }, [back]), [['u9'], [gone, beside]]);
  assert.deepEqual(change('User.update', { where: byMail, data }, { name: 'Ada' }, { catalog: triggered(catalog, 'users', 'update') }), [[], [any(1)]]);
  assert.deepEqual(change('User.upsert', { where: byMail, update: data, create: back }, back), [['u9'], [gone, beside]]);
  assert.deepEqual(change('User.upsert', { where: byMail, update: data, create: { name: 'Ada' } }, { name: 'Ada' }), [[], [any(1)]]);
  // Without a row nothing is gone. About the old key of the one row in where nothing is said, that is a known limit.
  assert.deepEqual(change('User.updateMany', { where: byMail, data }, { count: 0 }), [[], [['users', 'change', ['id'], 0, null]]]);
  assert.deepEqual(change('User.update', { where: { id: 'u1' }, data }, back), [['u9'], []]);
  assert.deepEqual(change('User.upsert', { where: { id: 'u1' }, update: data, create: back }, back), [['u9'], [beside]]);
  // A part of the key is enough, but not if where names it as it was.
  const team = (teamId) => change('Member.updateMany', { where: { teamId: 't1' }, data: { teamId, level: 5 } }, { count: 2 });
  assert.deepEqual([team('t9'), team('t1')], [[[], [['members', 'change', null, 2, null]]], [[], [['members', 'change', ['team_id', 'level'], 2, null]]]]);
  const members = { models: { ...models, User: { ...models.User, fields: [...models.User.fields, ...fieldsOf('members [Member]')] } } };
  const nested = (teamId, where = { teamId: 't1' }) => change('User.update', { where: { id: 'u1' }, data: { members: { updateMany: { where, data: { teamId } } } } }, { id: 'u1' }, members);
  assert.deepEqual([nested('t9'), nested('t1')], [[[], [['members', 'change', null, null, null]]], [[], [['members', 'change', ['team_id'], null, null]]]]);
  assert.deepEqual(nested('t9', { userId: 'u1' }), [[], [['members', 'delete', null, null, null], ['members', 'change', MEMBER, null, { team_id: 't9', user_id: 'u1' }]]]);
});
test('the whole object, saved by another column than its key: no other row is in doubt', () => {
  const Item = { schema: null, table: 'items', fields: fieldsOf('id Int, slug String, name String') }, User = { ...models.User, fields: [...models.User.fields, ...fieldsOf('items [Item]')] };
  const table = catalogOf({ ...TABLES, items: { id: 'int4*', slug: 'text', name: 'text' } }), where = { slug: 'mug' }, item = { id: 7, slug: 'mug', name: 'Mug' };
  const change = (operation, args, result, from) => {
    const changes = run(operation, args, result, { catalog: from, models: { ...models, Item, User } });
    return [changes.writes.map(({ cell, value }) => [keyText(cell.key), cell.column, value]), changes.tableWrites.map(({ how, columns, rows, key }) => [how, columns, rows, key])];
  };
  const saved = Object.entries(item).map(([column, value]) => ['7', column, value]), gone = ['delete', null, null, null];
  for (const from of [table, triggered(table, 'items', 'update')]) {
    for (const [action, args, result] of [['update', { data: item }, { name: 'Mug' }], ['updateMany', { data: item }, { count: 1 }], ['updateManyAndReturn', { data: item }, [item]],
      ['upsert', { create: item, update: item }, { name: 'Mug' }]]) assert.deepEqual(change(`Item.${action}`, { where, ...args }, result, from), [saved, [gone]], action);
    // Inside another write only the table is told. It names the row under the key that it has now.
    const nested = (data, by = where) => change('User.update', { where: { id: 'u1' }, data: { items: { update: { where: by, data } } } }, { id: 'u1' }, from);
    assert.deepEqual(nested(item), [[], [gone, ['change', ['id', 'slug', 'name'], null, { id: '7' }]]]);
    assert.deepEqual(nested(item, { id: 5 }), [[], [['delete', null, null, { id: '5' }], ['change', ['id', 'slug', 'name'], null, { id: '7' }]]]);
    assert.deepEqual(nested({ id: { increment: 1 } }), [[], [['change', null, null, null]]]);
  }
});
test('data names the key that where names, as with the whole object: it is the same row', () => {
  const where = { id: 'u1' }, data = { id: 'u1', name: 'Ada' }, others = USER.filter((name) => !['id', 'name'].includes(name)), key = { id: 'u1' };
  for (const [more, left] of [[{}, []], [{ catalog: triggered(catalog, 'users', 'update') }, [['users', others, null, key]]]]) {
    for (const [action, result] of [['update', { name: 'Ada' }], ['updateMany', { count: 1 }], ['updateManyAndReturn', [{ name: 'Ada' }]]]) {
      const changes = run(`User.${action}`, { where, data }, result, more);
      assert.deepEqual([written(changes), toRows(changes)], [[['users.u1.id', 'u1', 'literal'], ['users.u1.name', 'Ada', 'literal']], left], action);
    }
    assert.deepEqual(read(run('User.update', { where, data }, { name: 'Ada' }, more)), [['users.u1.name', 'Ada']]);
    assert.deepEqual(toRows(run('User.updateMany', { where, data }, { count: 0 }, more)), [['users', ['id', 'name'], 0, key]]);
  }
});
test('a trigger can keep a row that a delete wants to remove, and change it: 0 rows are normal', () => {
  const change = (where, more) => [run('User.delete', { where }, null, { ...missing, ...more }), run('User.deleteMany', { where }, { count: 0 }, more)]
    .map(({ tableWrites }) => tableWrites.map(({ columns, rows, zeroIsFine, key, how }) => [columns, rows, zeroIsFine, key, how]));
  const key = { id: 'u1' }, own = { catalog: triggered(catalog, 'users', 'delete') };
  assert.deepEqual([change(key, {}), change(key, own)],
    [Array(2).fill([[null, 0, false, key, 'delete']]), [[[null, 0, true, key, 'delete'], [USER, null, true, key, 'change']], [[null, 0, true, key, 'delete'], [USER, null, true, key, 'change']]]]);
  assert.deepEqual(change({ email: 'a@b.c' }, own), Array(2).fill([[null, 0, true, null, 'delete']]));
  // An update of that table still has to find its row.
  assert.deepEqual(run('User.update', { where: { id: 'u1' }, data: { coins: 5 } }, null, { ...missing, ...own }).tableWrites.map((write) => write.zeroIsFine), [false]);
});
test('a trigger says nothing about what it does not run before', () => {
  const where = { id: 'U1' }, back = { name: 'Ada' }, data = { ...where, ...back };
  const inserts = [['create', { data }, back], ['createMany', { data: [data] }, { count: 1 }], ['createManyAndReturn', { data: [data] }, [back]]];
  const updates = [['update', { where, data: back }, back], ['update', { where, data }, back], ['update', { where, data }, null, missing], ['updateMany', { where, data }, { count: 1 }],
    ['updateMany', { where, data }, { count: 0 }], ['updateMany', { data: back }, { count: 3 }]];
  const deletes = [['delete', { where }, back], ['delete', { where }, null, missing], ['deleteMany', { where }, { count: 0 }], ['deleteMany', { where: back }, { count: 0 }]];
  const upsert = ['upsert', { where, create: data, update: back }, { coins: 5 }];
  const others = { insert: [...updates, ...deletes], update: [...inserts, ...deletes], delete: [...inserts, ...updates, upsert] };
  for (const event of Object.keys(others)) for (const [action, args, result, more] of others[event]) {
    const from = { ...more, catalog: triggered(catalog, 'users', event) };
    assert.deepEqual(run(`User.${action}`, args, result, from), run(`User.${action}`, args, result, more), `${action} with a trigger before ${event}`);
  }
  // An upsert can end as either. Only the trigger before the insert can change the key in `create`.
  const known = (event) => run('User.upsert', upsert[1], upsert[2], { catalog: triggered(catalog, 'users', event) }).writes
    .map(({ cell, value, stored }) => [cell.key.id, cell.column, value, stored]);
  assert.deepEqual([known('insert'), known('update')], [[], [['U1', 'name', 'Ada', undefined]]]);
  const order = { where: { id: 7 }, create: { id: 7, userId: 'u1' }, update: { userId: 'u1' } };
  const stored = (...events) => run('Order.upsert', order, { total: '5' }, { catalog: triggered(catalog, 'orders', ...events) }).writes[0].stored;
  assert.deepEqual([stored(), stored('insert'), stored('update'), stored('delete')], ['u1', undefined, undefined, 'u1']);
});
test('a key that where writes in another form than the table', () => {
  const from = catalogOf({ mails: { mail: 'citext*', n: 'int4' }, macs: { mail: 'macaddr*', n: 'int4' }, slots: { mail: 'time*', n: 'int4' } });
  const keyOf = (table, mail, operation = 'update') => {
    const args = operation === 'update' ? { where: { mail }, data: { n: 5 } } : { data: { mail, n: 5 } };
    const Mail = { schema: null, table, fields: fieldsOf(`mail ${table === 'slots' ? 'DateTime' : 'String'}, n Int`) };
    return run(`Mail.${operation}`, args, {}, { catalog: from, models: { Mail } }).writes[0]?.cell.key ?? null;
  };
  assert.deepEqual([keyOf('mails', 'Ada@X.y'), keyOf('mails', 'Ada@X.y', 'create'), keyOf('macs', '08-00-2B-01-02-03')], [null, { mail: 'Ada@X.y' }, null]);
  assert.deepEqual(keyOf('slots', '1970-01-01T09:05:00.000Z'), { mail: '09:05:00' });
});

test('the stored form: numbers, texts and moments as Postgres holds them', () => {
  const stored = (result, more) => run('Note.findFirst', {}, result, more).reads.map((one) => one.stored);
  assert.deepEqual(stored({ id: 1, readAt: '2026-12-27T09:00:00.120Z', createdAt: '2026-12-27T09:00:00.000Z' }), ['1', '2026-12-27T09:00:00.120Z', '2026-12-27 09:00:00.000']);
  const update = (data, more) => run('Note.update', { where: { id: 1 }, data }, {}, more).writes[0].stored;
  assert.equal(update({ createdAt: '2026-12-27T12:00:00+03:00' }), '2026-12-27 09:00:00.000');
  assert.equal(update({ createdAt: 'soon' }), undefined);
  assert.equal(run('Order.update', { where: { id: 1 }, data: { total: '9.90' } }, {}).writes[0].stored, '9.9');
  assert.equal(run('Order.update', { where: { id: 1 }, data: { total: 59.970000000000006 } }, {}).writes[0].stored, undefined);
  assert.equal(run('Order.update', { where: { id: 1 }, data: { total: 59.970000000000006 } }, { id: 1, total: '59.97' }).writes[0].stored, '59.97');
});
test('Prisma through an adapter: rows, data and keys are read in the time zone of the session', () => {
  const zone = catalogOf({ ...TABLES, notes: { id: 'timestamptz*', read_at: 'timestamptz' } }, { timeZone: 'Europe/Istanbul' });
  const Note = { schema: null, table: 'notes', fields: fieldsOf('id DateTime, readAt=read_at DateTime') };
  const changes = run('Note.update', { where: { id: '2026-12-27T12:00:00.000Z' }, data: { readAt: '2026-12-27T09:00:00.123Z' } },
    { readAt: '2026-12-27T09:00:00.123Z' }, { catalog: zone, models: { Note } });
  assert.deepEqual([changes.writes[0].cell.key, changes.writes[0].stored, changes.reads[0].stored], [{ id: '2026-12-27T09:00:00.000Z' }, '2026-12-27T06:00:00.123Z', '2026-12-27T06:00:00.123Z']);
});
test('types that Prisma gives in a form of its own', () => {
  const from = catalogOf({ kinds: { id: 'int4*', at: 'time', price: 'money', zoned: 'timetz', day: 'date', code: 'bpchar' } });
  const Kind = { schema: null, table: 'kinds', fields: fieldsOf('id Int, at DateTime, price Decimal, zoned DateTime, day DateTime, code String') };
  const { reads } = run('Kind.findFirst', {},
    { id: 1, at: '1970-01-01T09:05:00.100Z', price: '12.5', zoned: '1970-01-01T09:05:00.000Z', day: '2026-12-27T00:00:00.000Z', code: 'TR   ' }, { catalog: from, models: { Kind } });
  assert.deepEqual(reads.map((one) => [one.cell.column, one.stored]), [['id', '1'], ['at', '09:05:00.1'], ['day', '2026-12-27'], ['code', 'TR']]);
});

test('the schema of a model, else the search path', () => {
  const two = catalogOf({ 'public.users': TABLES.users, 'shop.users': TABLES.users }, { searchPath: ['shop', 'public'] });
  const schemaOf = (schema) => run('User.findFirst', {}, { id: 'u1' }, { catalog: two, models: modelsOf({ User: { schema } }) }).reads[0].cell.schema;
  assert.deepEqual([schemaOf(null), schemaOf('public')], ['shop', 'public']);
});
test('Drizzle on a connection with its own search path: a model without a schema gives no cells, one with a schema does', () => {
  const from = catalogOf({ 'public.users': TABLES.users, 'public.orders': TABLES.orders, 'tenant_b.users': TABLES.users });
  const Order = { ...models.Order, schema: 'public' }, own = { catalog: from, models: { ...models, Order } };
  const cells = (operation, result, event) => run(operation, {}, result, { ...own, event }).reads.map(({ cell }) => `${cell.schema}.${nameOf(cell)}`);
  const users = [{ id: 'u1', coins: 777, orders: [{ id: 7, total: '12.5' }] }], orders = { id: 7, total: '12.5', user: { id: 'u1', coins: 777 } };
  const drizzle = { via: 'drizzle' }, moved = { ...drizzle, ownPath: true };
  const ofUser = ['public.users.u1.id', 'public.users.u1.coin_balance'], ofOrder = ['public.orders.7.id', 'public.orders.7.total'];
  assert.deepEqual([cells('User.findMany', users, drizzle), cells('User.findMany', users, moved)], [[...ofUser, ...ofOrder], ofOrder]);
  assert.deepEqual([cells('Order.findFirst', orders, drizzle), cells('Order.findFirst', orders, moved)], [[...ofOrder, ...ofUser], ofOrder]);
  // Prisma writes the schema into its SQL.
  assert.deepEqual(cells('User.findMany', users, { ownPath: true }), [...ofUser, ...ofOrder]);
  // A newer catalog says no more.
  assert.equal(objectsAreKnown(eventOf('User.findMany', {}, users, moved), own.models, from), true);
});
test('a table that the catalog does not have yet', () => {
  const old = catalogOf({ orders: TABLES.orders });
  assert.deepEqual(run('User.findFirst', { where: { id: 'u1' } }, { id: 'u1' }, { catalog: old }), nothing);
  const unknown = (action, args, result) => toTable(run(`User.${action}`, args, result, { catalog: old })).map(([table, columns, rows]) => [table, columns, rows]);
  const where = { id: 'u1' };
  assert.deepEqual(unknown('update', { where, data: { coins: 1 } }, { id: 'u1' }), [[null, null, 1]]);
  assert.deepEqual(unknown('create', { data: { coins: 1 } }, { id: 'u1' }), [[null, null, 1]]);
  assert.deepEqual(unknown('upsert', { where, update: { coins: 1 }, create: {} }, { id: 'u1' }), [[null, null, 1]]);
  assert.deepEqual(unknown('deleteMany', { where }, { count: 1 }), [[null, null, 1]]);
  assert.deepEqual(unknown('updateManyAndReturn', { data: { coins: 1 } }, [{ id: 'u1' }, { id: 'u2' }]), [[null, null, 2]]);
  assert.deepEqual(unknown('update', { where, data: { orders: { create: { total: 5 } } } }, { id: 'u1' }), [[null, null, 1], ['orders', ORDER, 1], ['orders', ['user_id'], null]]);
  const known = (operation, result, from) => objectsAreKnown(eventOf(operation, { where: { id: 1 }, data: {} }, result), models, from);
  assert.deepEqual([known('User.findFirst', { id: 'u1' }, old), known('Order.findFirst', { id: 1 }, old),
    known('Order.findFirst', { id: 1, user: { id: 'u1' } }, old), known('User.findFirst', nestedRows[0], catalog)], [false, true, false, true]);
  assert.equal(known('User.findFirst', { id: 'u1' }, catalogOf({ users: { id: 'text*' } })), false);
});
test('a field that is called `count` is no number of rows: only createMany, updateMany and deleteMany give one back', () => {
  const known = (name) => catalogOf({ counters: { id: 'int4*', [name]: 'int4', label: 'text' } }), none = () => catalogOf({});
  const view = (name) => marked(catalogOf({ counters: { id: 'int4', [name]: 'int4', label: 'text' } }), 'counters', 'view');
  const change = (name, action, value, from) => {
    const Counter = { schema: null, table: 'counters', fields: fieldsOf(`id Int, ${name} Int, label String`) };
    const where = { id: 1 }, data = { [name]: value }, back = { id: 1, ...data, label: 'Visits' };
    const args = { create: { data: back }, upsert: { where, create: back, update: data }, delete: { where } }[action] ?? { where, data };
    return run(`Counter.${action}`, args, action.endsWith('Many') ? { count: value } : action.endsWith('Return') ? [back] : back, { catalog: from(name), models: { Counter } });
  };
  const all = [['counters.1.id', 1], ['counters.1.count', 6], ['counters.1.label', 'Visits']], one = ['create', 'update', 'upsert', 'delete', 'createManyAndReturn', 'updateManyAndReturn'];
  for (const action of one) assert.deepEqual(read(change('count', action, 6, known)), all, action);
  assert.deepEqual(one.map((action) => change('count', action, 0, none).tableWrites.map(({ rows }) => rows)), Array(6).fill([1]));
  // The name makes no difference.
  const plain = (changes, name) => JSON.parse(JSON.stringify(changes).replaceAll(`"${name}"`, '"n"'));
  for (const action of one) for (const value of [0, 6]) for (const from of [known, view, none])
    assert.deepEqual(plain(change('count', action, value, from), 'count'), plain(change('total', action, value, from), 'total'), `${action} ${value}`);
  for (const action of ['createMany', 'updateMany', 'deleteMany']) for (const value of [0, 3]) for (const from of [known, view, none]) {
    const { reads, writes, tableWrites } = change('count', action, value, from);
    assert.deepEqual([reads, writes, tableWrites.map(({ rows }) => rows)], [[], [], [value]], `${action} ${value}`);
  }
});
test('a nested update of a model with a field that is called `data`: the values themselves, or `where` and `data` around them', () => {
  const Event = { schema: null, table: 'events', fields: fieldsOf('id Int, data Json, kind String, orderId=order_id Int, order [Order]') };
  const Order = { ...models.Order, fields: [...models.Order.fields, ...fieldsOf('events [Event]')] }, EVENT = ['id', 'data', 'kind', 'order_id'];
  const more = { models: { ...models, Event, Order }, catalog: catalogOf({ ...TABLES, events: { id: 'int4*', data: 'jsonb', kind: 'text', order_id: 'int4' } }) }, json = { omitted: true };
  const ofEvent = (update) => toRows(run('Order.update', { where: { id: 7 }, data: { events: { update } } }, { id: 7 }, more)).filter(([table]) => table === 'events');
  assert.deepEqual([ofEvent({ data: json, kind: 'paid' }), ofEvent({ kind: 'paid' })], [[['events', ['data', 'kind'], null, null]], [['events', ['kind'], null, null]]]);
  assert.deepEqual([ofEvent({ where: { id: 5 }, data: { data: json } }), ofEvent([{ where: { id: 5 }, data: { kind: 'paid' } }])],
    [[['events', ['data'], null, { id: '5' }]], [['events', ['kind'], null, { id: '5' }]]]);
  // Prisma takes both meanings of this one, and nobody says which it was.
  assert.deepEqual(ofEvent({ data: json }), [['events', EVENT, null, null]]);
});
test('a column named like a property that every object has', () => {
  const Team = { schema: null, table: 'teams', fields: fieldsOf('id Int, constructor String, name String') };
  const more = { catalog: catalogOf({ teams: { id: 'int4*', constructor: 'text', name: 'text' } }), models: { Team } };
  assert.deepEqual(written(run('Team.update', { where: { id: 1 }, data: { name: 'x' } }, { id: 1, name: 'x' }, more)), [['teams.1.name', 'x', 'literal']]);
});
test('isObjectWrite', () => {
  for (const action of ['create', 'createManyAndReturn', 'update', 'upsert', 'deleteMany', 'executeRaw']) assert.equal(isObjectWrite({ action }), true, action);
  for (const action of ['findUnique', 'count', 'queryRaw']) assert.equal(isObjectWrite({ action }), false, action);
});
