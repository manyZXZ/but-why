import test from 'node:test';
import assert from 'node:assert/strict';
import { sqlCells, storedText } from '../dist/collector/cells.js';

/** A catalog from lines like `users: id text*, coins int4`; `*` marks the primary key. */
function catalogOf(tables, more = {}) {
  const columns = Object.entries(tables).flatMap(([name, list], at) => list.split(', ').map((entry, index) => {
    const [schema, table] = name.includes('.') ? name.split('.') : ['public', name], [column, type] = entry.split(' ');
    return { tableId: 20_000 + at, schema, table, columnId: index + 1, column, type: type.replace('*', ''), primaryKey: type.endsWith('*') };
  }));
  return { db: 'local', identity: 'shop:5:1', name: 'shop', searchPath: ['public'], columns, timeZone: null, ...more };
}

const TABLES = {
  users: 'id text*, name text, email text, coins int4, active bool, manager_id text',
  orders: 'id int4*, user_id text, total numeric', items: 'id int4*, name text', logs: 'note text',
  members: 'team_id text*, user_id text*, role text', notes: 'id int4*, body text, read_at timestamptz, seen bool',
};
const catalog = catalogOf(TABLES);

/** The event of a query that worked. `columns`: 'users.coins as c, count' in result order, a name without a table is computed. */
function eventOf(text, params = [], { columns = '', rows = [], count = rows.length, from = catalog, ...more } = {}) {
  const fields = columns.split(', ').filter(Boolean).map((entry) => {
    const [source, name = source.split('.').at(-1)] = entry.split(' as ');
    const found = from.columns.find((one) => source === `${one.table}.${one.column}` || source === `${one.schema}.${one.table}.${one.column}`);
    return { name, codeName: null, tableId: found?.tableId ?? 0, columnId: found?.columnId ?? 0 };
  });
  return { t: 'sql', via: null, db: from.db, tx: null, text, params, fields, rows, truncated: false, rowCount: count, error: null,
    requestId: 'r1', site: { file: 'app/api/buy/route.ts', line: 31 }, at: 7, ...more };
}

const run = (text, params, options) => sqlCells(eventOf(text, params, options), options?.from ?? catalog);
const keyText = (key) => key && Object.values(key).join('+');
const written = ({ writes }) => writes.map(({ cell, value, how }) => [`${cell.table}.${keyText(cell.key)}.${cell.column}`, value, how]);
const read = ({ reads }) => reads.map(({ cell, value }) => [`${cell.table}.${keyText(cell.key)}.${cell.column}`, value]);
const toTable = ({ tableWrites }) => tableWrites.map(({ table, columns, rows, zeroIsFine }) => ({ table: table?.table ?? null, columns, rows, zeroIsFine }));
const only = (changes, ...columns) => written(changes).filter(([name]) => columns.some((column) => name.endsWith(`.${column}`)));

test('UPDATE by primary key', async () => {
  const changes = await run('update "users" set "coins" = $1 where "users"."id" = $2', [20, 'u1'], { count: 1 });
  assert.deepEqual(changes, { reads: [], tableWrites: [], writes: [{ requestId: 'r1', site: { file: 'app/api/buy/route.ts', line: 31 }, at: 7, ranAt: 7,
    cell: { db: 'shop:5:1', schema: 'public', table: 'users', key: { id: 'u1' }, column: 'coins' }, value: 20, stored: '20', how: 'literal' }] });
});

test('SELECT by primary key', async () => {
  const changes = await run('SELECT coins AS c FROM users WHERE id = $1', ['u1'], { columns: 'users.coins as c', rows: [[50]] });
  assert.deepEqual(changes, { writes: [], tableWrites: [], reads: [{ requestId: 'r1', site: { file: 'app/api/buy/route.ts', line: 31 }, at: 7,
    cell: { db: 'shop:5:1', schema: 'public', table: 'users', key: { id: 'u1' }, column: 'coins' }, codeName: 'c', keyNames: { id: 'id' },
    value: 50, stored: '50', fromWrite: false }] });
});

test('INSERT with the key in VALUES: also the columns it does not name are written', async () => {
  const changes = await run('INSERT INTO users (id, coins) VALUES ($1, $2)', ['u1', 0], { count: 1 });
  assert.deepEqual(written(changes), [['users.u1.id', 'u1', 'literal'], ['users.u1.name', undefined, 'computed'], ['users.u1.email', undefined, 'computed'],
    ['users.u1.coins', 0, 'literal'], ['users.u1.active', undefined, 'computed'], ['users.u1.manager_id', undefined, 'computed']]);
  assert.deepEqual(changes.tableWrites, []);
});

test('DELETE by primary key: every column of the table is deleted', async () => {
  const changes = await run('DELETE FROM items WHERE id = $1', [7], { count: 1 });
  assert.deepEqual(written(changes), [['items.7.id', undefined, 'deleted'], ['items.7.name', undefined, 'deleted']]);
  assert.deepEqual(changes.tableWrites, []);
});

test('a query that failed gives nothing', async () => {
  const error = { code: '23502', message: 'null value' };
  assert.deepEqual(await run('update users set coins = $1 where id = $2', [20, 'u1'], { count: null, error }), { reads: [], writes: [], tableWrites: [] });
});

const same = [
  ['numeric', '10.50', '10.5', 10.5, '010.5000'], ['numeric', '1e3', '1000', '1000.00', 1000], ['numeric', 1e-7, '0.0000001'], ['numeric', '-0.00', '0'],
  ['timestamp', '2026-12-27 09:00:00', '2026-12-27T09:00:00.000Z', '2026-12-27T09:00:00.000+03:00', '2026-12-27T09:00', '2026-12-27 09:00:00.0004'],
  ['timestamptz', '2026-12-27 12:00:00+03', '2026-12-27T09:00:00.000Z', '2026-12-27T12:00:00.000+03:00', '2026-12-27 04:00:00-05', '2026-12-27 14:30:00+05:30'],
  ['timestamptz', '1890-01-01 00:00:00+01:56:56', '1889-12-31T22:03:04.000Z'],
  ['date', '2026-12-27', '2026-12-27T00:00:00.000+03:00', '2026-12-27T00:00:00.000Z'],
  ['bpchar', 'TR   ', 'TR'], ['bool', 't', 'true', true, 'on', 1], ['bool', 'f', false, 'no', 0], ['float8', 1e21, '1e+21', '1000000000000000000000'],
  ['float4', 13 / 3, '4.3333335'], ['float4', 0.1, '0.1'], ['inet', '10.0.0.1', '10.0.0.1/32'], ['inet', '2001:DB8::1', '2001:db8::1/128'],
  ['uuid', 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '{a0eebc999c0b4ef8bb6d6bb9bd380a11}'],
  ['int4', 20, '20'], ['int8', '9007199254740993', '9007199254740993'], ['enum', 'member_role', 'member_role'], ['money', '$12.50', '$12.50'],
];
for (const [type, ...values] of same) test(`storedText, ${type}: ${values.join(' = ')}`, () => {
  const [first, ...rest] = values.map((value) => storedText(value, type));
  assert.equal(typeof first, 'string');
  for (const other of rest) assert.equal(other, first);
});

const different = [['int4', 20, 200], ['timestamptz', '2026-12-27T09:00:00.000Z', '2026-12-27T12:00:00.000Z'], ['int8', '9007199254740993', '9007199254740992'],
  ['text', '007', '7'], ['text', '1.0', '1.00'], ['text', 'TR   ', 'TR'], ['inet', '2001:db8::/32', '2001:db8::'], ['numeric', '0.1', '0.10000000000000000000000001']];
for (const [type, a, b] of different) test(`storedText, ${type}: ${a} is not ${b}`, () => assert.notEqual(storedText(a, type), storedText(b, type)));

const unknown = [['date', '0044-03-15 BC'], ['timestamp', '0044-03-15 00:00:00 BC'], ['timestamptz', '2026-12-27 09:00:00'], ['timestamptz', '27.12.2026'], ['timestamp', '2026-13-45 09:00:00'],
  ['timestamptz', '2026-12-27T09:00:00.000Z', 'Mars/Olympus'], ['numeric', ''], ['numeric', 'abc'], ['numeric', '1e999999999'], ['float8', ''], ['uuid', 'x'], ['bool', 'maybe'], ['int4', '12.7']];
for (const [type, value, zone] of unknown) test(`storedText, ${type}: '${value}'${zone ? ` in ${zone}` : ''} cannot be told`, () => assert.equal(storedText(value, type, zone), undefined));

test('storedText: null stays null in every type', () => {
  for (const type of ['text', 'int4', 'timestamptz', 'money']) assert.equal(storedText(null, type), null);
});
test('storedText: with a time zone the offset of a timestamptz means nothing', () => {
  assert.equal(storedText('2026-12-27T12:00:00.123+00:00', 'timestamptz', 'Europe/Istanbul'), '2026-12-27T09:00:00.123Z');
  assert.equal(storedText('2026-12-27T12:00:00.123Z', 'timestamptz', 'Europe/Istanbul'), '2026-12-27T09:00:00.123Z');
  assert.equal(storedText('2026-07-01 08:00:00', 'timestamptz', 'America/New_York'), '2026-07-01T12:00:00.000Z');
  assert.equal(storedText('2026-12-27T12:00:00.000Z', 'timestamp', 'Europe/Istanbul'), '2026-12-27 12:00:00.000');
});
