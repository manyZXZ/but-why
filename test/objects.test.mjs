import test from 'node:test';
import assert from 'node:assert/strict';
import { isObjectWrite, objectCells, objectsAreKnown } from '../dist/collector/objects.js';

const TABLES = {
  users: { id: 'text*', name: 'text', email: 'text', coin_balance: 'int4', role: 'enum' },
  orders: { id: 'int4*', user_id: 'text', total: 'numeric' },
  members: { team_id: 'text*', user_id: 'text*', level: 'int4' },
  notes: { id: 'int4*', body: 'text', read: 'bool', read_at: 'timestamptz', created_at: 'timestamp', updated_at: 'timestamp' },
};
const catalogOf = (tables, more = {}) => ({ db: 'local', identity: 'shop:5:1', name: 'shop', searchPath: ['public'], timeZone: null,
  columns: Object.entries(tables).flatMap(([name, columns], at) => Object.entries(columns).map(([column, type], index) => ({ tableId: 20_000 + at,
    schema: name.includes('.') ? name.split('.')[0] : 'public', table: name.split('.').at(-1), columnId: index + 1, column, type: type.replace('*', ''), primaryKey: type.endsWith('*') }))), ...more });
const catalog = catalogOf(TABLES);

/** Fields from a line like `id String, coins=coin_balance Int, orders [Order]`. */
const fieldsOf = (line, labels = {}) => line.split(', ').map((entry) => {
  const [names, type] = entry.split(' '), [name, column = name] = names.split('=');
  const kind = type.startsWith('[') ? 'object' : labels[type] ? 'enum' : 'scalar';
  return { name, column, kind, type: type.replace(/[[\]]/g, ''), labels: labels[type] ?? null };
});
const modelsOf = (prefix = {}) => ({
  User: { schema: null, table: 'users', fields: fieldsOf('id String, name String, email String, coins=coin_balance Int, role Role, orders [Order]', { Role: { MEMBER: 'member_role', ADMIN: 'admin_role' } }), ...prefix.User },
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
const USER = Object.keys(TABLES.users), ORDER = Object.keys(TABLES.orders), MEMBER = Object.keys(TABLES.members);
const nothing = { reads: [], writes: [], tableWrites: [] };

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
  ['the key of a related row', { orders: { some: { id: 'u1' } } }, null], ['without case', { id: { equals: 'u1', mode: 'insensitive' } }, null], ['a list that was not kept', { id: { in: { omitted: true } } }, null]])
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
  const both = { users: { schema: null, table: 'users', fields: fieldsOf('id bigint, orders [orders]') }, orders: { schema: null, table: 'orders', fields: fieldsOf('id bigint, total numeric, name text') } };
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
  assert.deepEqual(toTable(changes).at(-1), ['orders', ORDER, null, true]);
});

for (const [operation, args, count, expected] of [
  ['User.createMany', { data: [{ id: 'u1' }] }, 3, ['users', USER, 3, false]], ['User.createMany', { data: [] }, 0, ['users', USER, 0, false]],
  ['User.createMany', { data: [{ id: 'u1' }], skipDuplicates: true }, 0, ['users', USER, 0, true]],
  ['User.updateMany', { where: { coins: { lt: 0 } }, data: { coins: 0 } }, 3, ['users', ['coin_balance'], 3, false]],
  ['User.updateMany', { where: { coins: { lt: 0 } }, data: { coins: 0 } }, 0, ['users', ['coin_balance'], 0, false]],
  ['Note.updateMany', { where: { read: false }, data: { read: true } }, 0, ['notes', ['read', 'updated_at'], 0, true]],
  ['Note.updateMany', { where: { read: { not: true } }, data: { read: true } }, 0, ['notes', ['read', 'updated_at'], 0, true]],
  ['Note.updateMany', { where: { NOT: { read: true } }, data: { read: { set: true } } }, 0, ['notes', ['read', 'updated_at'], 0, true]],
  ['Note.updateMany', { where: { id: 1, readAt: null }, data: { readAt: '2026-12-27T09:00:00.000Z' } }, 0, ['notes', ['read_at', 'updated_at'], 0, true]],
  ['Note.updateMany', { where: { read: true }, data: { read: true } }, 0, ['notes', ['read', 'updated_at'], 0, false]],
  ['Note.updateMany', { where: { readAt: null }, data: { read: true } }, 0, ['notes', ['read', 'updated_at'], 0, false]],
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
  assert.deepEqual([written(changes), toTable(changes)], [[['users.u1.coin_balance', 20, 'literal']], [['orders', ORDER, 1, false]]]);
});
test('a nested create below a new row: what came back is new', () => {
  const data = { id: 'u1', orders: { create: [{ total: 30 }, { total: 5 }] } };
  const all = run('User.create', { data, include: { orders: true } }, { id: 'u1', orders: [{ id: 7, userId: 'u1', total: '30' }, { id: 8, userId: 'u1', total: '5' }] });
  assert.deepEqual([written(all).slice(USER.length).map(([name]) => name), all.tableWrites], [[7, 8].flatMap((id) => ORDER.map((column) => `orders.${id}.${column}`)), []]);
  const one = run('User.create', { data, include: { orders: { take: 1 } } }, { id: 'u1', orders: [{ id: 7, total: '30' }] });
  assert.deepEqual([written(one).length, toTable(one)], [USER.length + ORDER.length, [['orders', ORDER, 1, false]]]);
});
test('a nested create below a row that was there: what came back may be old', () => {
  const changes = run('User.update', { where: { id: 'u1' }, data: { orders: { create: { total: 30 } } }, include: { orders: true } }, { id: 'u1', orders: [{ id: 1, total: '4' }, { id: 7, total: '30' }] });
  assert.deepEqual([changes.writes, toTable(changes)], [[], [['orders', ORDER, 1, false]]]);
});
test('other nested writes: which columns, not how many rows', () => {
  const nested = (orders) => toTable(run('User.update', { where: { id: 'u1' }, data: { orders } }, { id: 'u1' })).map(([table, columns, rows]) => [table, columns, rows]);
  assert.deepEqual(nested({ update: { where: { id: 7 }, data: { total: 5 } } }), [['orders', ['total'], null]]);
  assert.deepEqual(nested({ updateMany: [{ where: {}, data: { total: 5 } }] }), [['orders', ['total'], null]]);
  assert.deepEqual(nested({ upsert: { where: { id: 7 }, update: {}, create: {} } }), [['orders', ORDER, null]]);
  assert.deepEqual(nested({ deleteMany: {} }), [['orders', null, null]]);
  assert.deepEqual(nested({ createMany: { data: [{ total: 1 }, { total: 2 }], skipDuplicates: true } }), [['orders', ORDER, null]]);
});
test('connect only changes a foreign key: the write is seen, no column is blamed', () => {
  assert.deepEqual(toTable(run('User.update', { where: { id: 'u1' }, data: { orders: { connect: { id: 7 } } } }, { id: 'u1' })), [['users', [], null, false]]);
  const created = run('Order.create', { data: { total: 5, user: { connect: { id: 'u1' } } } }, { id: 7, userId: 'u1', total: '5' });
  assert.deepEqual([written(created).map(([name]) => name), created.tableWrites], [ORDER.map((column) => `orders.7.${column}`), []]);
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
  assert.deepEqual(read(run('Member.findMany', { where: { teamId: 't1' }, select: { userId: true, level: true } }, [{ userId: 'u1', level: 2 }])), [['members.t1+u1.user_id', 'u1'], ['members.t1+u1.level', 2]]);
  assert.deepEqual(toTable(run('Member.updateMany', { where: { teamId: 't1' }, data: { level: 2 } }, { count: 1 })), [['members', ['level'], 1, false]]);
  assert.deepEqual(run('Member.findMany', {}, [{ teamId: 't1', userId: 'u1' }]).reads[0].keyNames, { team_id: 'teamId', user_id: 'userId' });
  assert.equal(written(run('Member.create', { data: { teamId: 't1', userId: 'u1', level: 1 } }, {})).length, MEMBER.length);
});
test('Prisma sets @updatedAt itself', () => {
  const changes = run('Note.update', { where: { id: 1 }, data: { body: 'x' } }, { id: 1, body: 'x', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-12-27T09:00:00.000Z' });
  assert.deepEqual(written(changes), [['notes.1.body', 'x', 'literal'], ['notes.1.updated_at', '2026-12-27T09:00:00.000Z', 'computed']]);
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
  const changes = run('Note.update', { where: { id: '2026-12-27T12:00:00.000Z' }, data: { readAt: '2026-12-27T09:00:00.123Z' } }, { readAt: '2026-12-27T09:00:00.123Z' }, { catalog: zone, models: { Note } });
  assert.deepEqual([changes.writes[0].cell.key, changes.writes[0].stored, changes.reads[0].stored], [{ id: '2026-12-27T09:00:00.000Z' }, '2026-12-27T06:00:00.123Z', '2026-12-27T06:00:00.123Z']);
});
test('types that Prisma gives in a form of its own', () => {
  const from = catalogOf({ kinds: { id: 'int4*', at: 'time', price: 'money', zoned: 'timetz', day: 'date', code: 'bpchar' } });
  const Kind = { schema: null, table: 'kinds', fields: fieldsOf('id Int, at DateTime, price Decimal, zoned DateTime, day DateTime, code String') };
  const { reads } = run('Kind.findFirst', {}, { id: 1, at: '1970-01-01T09:05:00.100Z', price: '12.5', zoned: '1970-01-01T09:05:00.000Z', day: '2026-12-27T00:00:00.000Z', code: 'TR   ' }, { catalog: from, models: { Kind } });
  assert.deepEqual(reads.map((one) => [one.cell.column, one.stored]), [['id', '1'], ['at', '09:05:00.1'], ['day', '2026-12-27'], ['code', 'TR']]);
});

test('the schema of a model, else the search path', () => {
  const two = catalogOf({ 'public.users': TABLES.users, 'shop.users': TABLES.users }, { searchPath: ['shop', 'public'] });
  const schemaOf = (schema) => run('User.findFirst', {}, { id: 'u1' }, { catalog: two, models: modelsOf({ User: { schema } }) }).reads[0].cell.schema;
  assert.deepEqual([schemaOf(null), schemaOf('public')], ['shop', 'public']);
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
  assert.deepEqual(unknown('update', { where, data: { orders: { create: { total: 5 } } } }, { id: 'u1' }), [[null, null, 1], ['orders', ORDER, 1]]);
  const known = (operation, result, from) => objectsAreKnown(eventOf(operation, { where: { id: 1 }, data: {} }, result), models, from);
  assert.deepEqual([known('User.findFirst', { id: 'u1' }, old), known('Order.findFirst', { id: 1 }, old), known('Order.findFirst', { id: 1, user: { id: 'u1' } }, old), known('User.findFirst', nestedRows[0], catalog)], [false, true, false, true]);
  assert.equal(known('User.findFirst', { id: 'u1' }, catalogOf({ users: { id: 'text*' } })), false);
});
test('a column named like a property that every object has', () => {
  const Team = { schema: null, table: 'teams', fields: fieldsOf('id Int, constructor String, name String') }, more = { catalog: catalogOf({ teams: { id: 'int4*', constructor: 'text', name: 'text' } }), models: { Team } };
  assert.deepEqual(written(run('Team.update', { where: { id: 1 }, data: { name: 'x' } }, { id: 1, name: 'x' }, more)), [['teams.1.name', 'x', 'literal']]);
});
test('isObjectWrite', () => {
  for (const action of ['create', 'createManyAndReturn', 'update', 'upsert', 'deleteMany', 'executeRaw']) assert.equal(isObjectWrite({ action }), true, action);
  for (const action of ['findUnique', 'count', 'queryRaw']) assert.equal(isObjectWrite({ action }), false, action);
});
