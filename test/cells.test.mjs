import test from 'node:test';
import assert from 'node:assert/strict';
import { isSqlWrite, sqlCells, sqlIsKnown } from '../dist/collector/cells.js';
import { storedText } from '../dist/collector/stored.js';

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
  ['float8', 0.1 + 0.2, '0.30000000000000004', '0.3'], ['float8', '41.580000000000005', '41.58000000000001'], ['float8', '1234567890123456.5', '1234567890123456'],
  ['float4', 13 / 3, '4.3333335', '4.333333'], ['float4', 0.1, '0.1'], ['float4', '65504.125', '65504.12'], ['float4', '65504.375', '65504.38'], ['float4', '1.6777216e+07', 16777220], ['inet', '10.0.0.1', '10.0.0.1/32'], ['inet', '2001:DB8::1', '2001:db8::1/128'],
  ['uuid', 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '{a0eebc999c0b4ef8bb6d6bb9bd380a11}'],
  ['int4', 20, '20'], ['int8', '9007199254740993', '9007199254740993'], ['enum', 'member_role', 'member_role'], ['money', '$12.50', '$12.50'],
  ['time', '09:05:00', '09:05:00.000', '09:05:00.0004', '1970-01-01T09:05:00.000Z'], ['time', '09:05:00.12', '09:05:00.120456', '1970-01-01T09:05:00.120Z'],
];
for (const [type, ...values] of same) test(`storedText, ${type}: ${values.join(' = ')}`, () => {
  const [first, ...rest] = values.map((value) => storedText(value, type));
  assert.equal(typeof first, 'string');
  for (const other of rest) assert.equal(other, first);
});

const different = [['int4', 20, 200], ['timestamptz', '2026-12-27T09:00:00.000Z', '2026-12-27T12:00:00.000Z'], ['int8', '9007199254740993', '9007199254740992'],
  ['text', '007', '7'], ['text', '1.0', '1.00'], ['text', 'TR   ', 'TR'], ['inet', '2001:db8::/32', '2001:db8::'], ['numeric', '0.1', '0.10000000000000000000000001'], ['float8', '0.1', '0.1000000000000001'], ['float4', '4.33333', '4.33334']];
for (const [type, a, b] of different) test(`storedText, ${type}: ${a} is not ${b}`, () => assert.notEqual(storedText(a, type), storedText(b, type)));

const unknown = [['date', '0044-03-15 BC'], ['timestamp', '0044-03-15 00:00:00 BC'], ['timestamptz', '2026-12-27 09:00:00'], ['timestamptz', '27.12.2026'], ['timestamp', '2026-13-45 09:00:00'],
  ['timestamptz', '2026-12-27T09:00:00.000Z', 'Mars/Olympus'], ['numeric', ''], ['numeric', 'abc'], ['numeric', '1e999999999'], ['float8', ''], ['uuid', 'x'], ['bool', 'maybe'], ['int4', '12.7'], ['jsonb', '"a"']];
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

// Where the key of an UPDATE comes from
for (const [name, sql, params] of [
  ['constants 0 and false, the value first', "UPDATE users SET coins = 0, active = false WHERE 'u1' = id", []],
  ['a cast in WHERE', 'UPDATE users SET coins = 0, active = $1 WHERE id = $2::text', [false, 'u1']],
  ['one value in IN', 'UPDATE users SET coins = 0, active = $1 WHERE id IN ($2)', [false, 'u1']],
  ['casts in SET', 'UPDATE users SET coins = 0::int, active = $1::boolean WHERE id = $2', [false, 'u1']],
  ['an alias', 'UPDATE users AS u SET coins = 0, active = $1 WHERE u.id = $2 AND u.active', [false, 'u1']],
  ['a schema in front', 'UPDATE public.users SET coins = 0, active = $1 WHERE "public"."users"."id" = $2', [false, 'u1']],
  ['SET (a, b) = (…)', 'UPDATE users SET (coins, active) = (0, $1) WHERE id = $2', [false, 'u1']],
  ['a condition on another table in a subquery', 'UPDATE users SET coins = 0, active = $1 WHERE id = $2 AND id IN (SELECT user_id FROM orders WHERE total > 5)', [false, 'u1']],
]) test(`UPDATE, ${name}`, async () => {
  const changes = await run(sql, params, { count: 1 });
  assert.deepEqual(written(changes), [['users.u1.coins', 0, 'literal'], ['users.u1.active', false, 'literal']]);
  assert.deepEqual(changes.writes.map((write) => write.stored), ['0', 'false']);
  assert.deepEqual(changes.tableWrites, []);
});

for (const [name, where, params] of [['OR', 'id = $1 OR coins < 0', ['u1']], ['NOT', 'NOT id = $1', ['u1']], ['<>', 'id <> $1', ['u1']], ['NOT IN', 'id NOT IN ($1)', ['u1']],
  ['two values in IN', 'id IN ($1, $2)', ['u1', 'u2']], ['a function', 'id = lower($1)', ['u1']], ['null', 'id = $1', [null]], ['a value that was not kept', 'id = $1', [{ omitted: true }]],
  ['another column', 'email = $1', ['a@b.c']]]) test(`UPDATE, ${name} in WHERE does not name the row`, async () => {
  const changes = await run(`UPDATE users SET coins = 5 WHERE ${where}`, params, { count: 1 });
  assert.deepEqual(changes.writes, []);
  assert.deepEqual(toTable(changes), [{ table: 'users', columns: ['coins'], rows: 1, zeroIsFine: false }]);
  assert.equal(changes.tableWrites[0].key, null);
});

test('an equality counts only for the table in front of it', async () => {
  const other = await run('UPDATE users SET coins = 5 FROM orders WHERE orders.id = $1 AND users.id = orders.user_id', [7], { count: 1 });
  assert.deepEqual([other.writes, toTable(other)], [[], [{ table: 'users', columns: ['coins'], rows: 1, zeroIsFine: false }]]);
  const unnamed = await run('UPDATE users SET coins = 5 FROM orders o WHERE id = $1', ['u1'], { count: 1 });
  assert.deepEqual(unnamed.writes, []);
  const own = await run('UPDATE users u SET coins = 5 FROM orders o WHERE o.user_id = u.id AND u.id = $1', ['u1'], { count: 1 });
  assert.deepEqual(written(own), [['users.u1.coins', 5, 'literal']]);
});

test('UPDATE that computes: the value is not known', async () => {
  for (const value of ['coins - 30', 'DEFAULT', 'abs($2)', '(SELECT max(total) FROM orders)', 'CASE WHEN active THEN 1 ELSE 2 END', 'manager_id::int', '$2 + 1'])
    assert.deepEqual(written(await run(`UPDATE users SET coins = ${value} WHERE id = $1`, ['u1', 5], { count: 1 })), [['users.u1.coins', undefined, 'computed']], value);
});
test('UPDATE that computes, with RETURNING: the value that came back, which is a read too', async () => {
  const changes = await run('UPDATE users SET coins = coins - 30 WHERE id = $1 RETURNING coins', ['u1'], { columns: 'users.coins', rows: [[20]] });
  assert.deepEqual(written(changes), [['users.u1.coins', 20, 'computed']]);
  assert.equal(changes.writes[0].stored, '20');
  assert.deepEqual(read(changes), [['users.u1.coins', 20]]);
  assert.equal(changes.reads[0].fromWrite, true);
});
test('now() with RETURNING', async () => {
  const changes = await run('UPDATE notes SET read_at = now() WHERE id = $1 RETURNING *', [1],
    { columns: 'notes.id, notes.body, notes.read_at, notes.seen', rows: [[1, 'hi', '2026-12-27T12:00:00.123+03:00', null]] });
  assert.deepEqual(changes.writes.map(({ stored, how }) => [stored, how]), [['2026-12-27T09:00:00.123Z', 'computed']]);
  assert.deepEqual(read(changes).map(([name]) => name), ['notes.1.id', 'notes.1.body', 'notes.1.read_at', 'notes.1.seen']);
});
test('Postgres 18: old.coins is a read, not the value that was written', async () => {
  const some = await run('UPDATE users SET coins = coins - 30 WHERE id = $1 RETURNING old.coins, new.coins AS after', ['u1'], { columns: 'users.coins, users.coins as after', rows: [[50, 20]] });
  assert.deepEqual(written(some), [['users.u1.coins', 20, 'computed']]);
  const all = await run('UPDATE users SET coins = coins - 30 WHERE id = $1 RETURNING WITH (OLD AS o) o.*', ['u1'], { columns: 'users.id, users.coins', rows: [['u1', 50]] });
  assert.deepEqual(written(all), [['users.u1.coins', undefined, 'computed']]);
});
test('COALESCE($n, column): null writes nothing, a value is a literal', async () => {
  const sql = 'UPDATE users SET coins = COALESCE($2, coins) WHERE id = $1';
  assert.deepEqual(await run(sql, ['u1', null], { count: 1 }), { reads: [], writes: [], tableWrites: [] });
  assert.deepEqual(written(await run(sql, ['u1', 5], { count: 1 })), [['users.u1.coins', 5, 'literal']]);
  const mixed = await run('UPDATE users u SET name = COALESCE($1::text, u.name), coins = COALESCE($2, u.coins) WHERE id = $3', ['Ada', null, 'u1'], { count: 1 });
  assert.deepEqual(written(mixed), [['users.u1.name', 'Ada', 'literal']]);
  const other = await run('UPDATE users SET coins = COALESCE($2, 100) WHERE id = $1', ['u1', null], { count: 1 });
  assert.deepEqual(written(other), [['users.u1.coins', undefined, 'computed']]);
});
test('UPDATE of rows it does not name', async () => {
  const changes = await run('UPDATE users SET coins = 0 WHERE coins < 0', [], { count: 3 });
  assert.deepEqual([changes.writes, toTable(changes)], [[], [{ table: 'users', columns: ['coins'], rows: 3, zeroIsFine: false }]]);
});
test('UPDATE of several rows, RETURNING names them; those that were not kept stay a write to the table', async () => {
  const changes = await run('UPDATE users SET coins = $1 WHERE active RETURNING id', [5], { columns: 'users.id', rows: [['u1'], ['u2']], count: 300 });
  assert.deepEqual(written(changes), [['users.u1.coins', 5, 'literal'], ['users.u2.coins', 5, 'literal']]);
  assert.deepEqual(toTable(changes), [{ table: 'users', columns: ['coins'], rows: 298, zeroIsFine: false }]);
});
test('UPDATE of the key itself: the row is known by its new key', async () => {
  assert.deepEqual(written(await run('UPDATE users SET id = $1, coins = 5 WHERE id = $2', ['u9', 'u1'], { count: 1 })), [['users.u9.id', 'u9', 'literal'], ['users.u9.coins', 5, 'literal']]);
  assert.deepEqual(written(await run('UPDATE users SET id = lower(id) WHERE id = $1', ['U1'], { count: 1 })), []);
});
test('UPDATE of 0 rows', async () => {
  const changes = await run('UPDATE users SET coins = $1 WHERE id = $2', [20, 'u1'], { count: 0 });
  assert.deepEqual([changes.writes, toTable(changes)], [[], [{ table: 'users', columns: ['coins'], rows: 0, zeroIsFine: false }]]);
  assert.deepEqual(changes.tableWrites[0].key, { id: 'u1' });
});

for (const [fine, sql, params = []] of [
  [true, 'UPDATE notes SET read_at = now() WHERE read_at IS NULL'], [true, 'UPDATE notes SET read_at = $1 WHERE id = $2 AND read_at IS NULL', ['2026-12-27', 1]],
  [true, 'UPDATE notes SET seen = true WHERE NOT seen'], [true, 'UPDATE notes SET seen = $1 WHERE seen = $2', [true, false]], [true, 'UPDATE notes SET seen = true WHERE seen IS NOT TRUE'],
  [true, 'UPDATE notes SET seen = false WHERE seen'], [true, 'UPDATE notes n SET read_at = NULL WHERE n.read_at IS NOT NULL'], [true, "UPDATE notes SET body = 'done' WHERE body <> 'done'"],
  [true, 'UPDATE notes SET body = $1 WHERE body IS DISTINCT FROM $1', ['done']], [true, 'UPDATE notes SET read_at = now() WHERE id = 1 AND (read_at IS NULL OR read_at < $1)', ['2026-01-01']],
  [false, 'UPDATE notes SET seen = true WHERE seen'], [false, 'UPDATE notes SET seen = true WHERE read_at IS NULL'], [false, "UPDATE notes SET body = 'done' WHERE body = 'open'"],
  [false, 'UPDATE notes SET read_at = now() WHERE NOT (read_at IS NULL)'], [false, 'UPDATE notes SET body = $1 WHERE body <> $2', ['done', 'open']],
  [true, 'DELETE FROM notes WHERE read_at < $1', ['2026-01-01']], [true, 'DELETE FROM notes'], [true, 'DELETE FROM members WHERE team_id = $1', ['t1']], [true, 'DELETE FROM logs WHERE note = $1', ['x']],
  [false, 'DELETE FROM notes WHERE id = $1', [1]], [false, 'DELETE FROM notes WHERE id = $1', [null]], [false, 'DELETE FROM notes WHERE id = $1 AND body = $2', [1, 'x']],
  [true, 'INSERT INTO users (id) VALUES ($1) ON CONFLICT DO NOTHING', ['u1']], [true, 'INSERT INTO users (id, coins) VALUES ($1, 1) ON CONFLICT (id) DO UPDATE SET coins = 1 WHERE users.coins > 5', ['u1']],
  [true, 'INSERT INTO members SELECT $1, $2, $3 WHERE NOT EXISTS (SELECT 1 FROM members WHERE team_id = $1)', ['t1', 'u1', 'x']], [false, 'INSERT INTO members SELECT $1, id, $2 FROM users', ['t1', 'x']],
]) test(`0 rows are ${fine ? '' : 'not '}normal: ${sql} [${params}]`, async () => {
  const changes = await run(sql, params, { count: 0 });
  assert.deepEqual([changes.writes, changes.tableWrites.length, changes.tableWrites[0].rows, changes.tableWrites[0].zeroIsFine], [[], 1, 0, fine]);
});
test('0 rows: the key that WHERE gives', async () => {
  const key = async (sql, params) => (await run(sql, params, { count: 0 })).tableWrites[0].key;
  assert.deepEqual(await key('DELETE FROM notes WHERE id = $1', [1]), { id: '1' });
  assert.deepEqual(await key('DELETE FROM notes WHERE id = $1 AND body = $2', [1, 'x']), { id: '1' });
  assert.deepEqual(await key('DELETE FROM members WHERE user_id = $2 AND team_id = $1', ['t1', 'u1']), { team_id: 't1', user_id: 'u1' });
  assert.equal(await key('DELETE FROM members WHERE user_id = $1', ['u1']), null);
  assert.equal(await key('DELETE FROM notes WHERE id = $1', [null]), null);
});

test('a table name in two schemas: the search path decides, a schema in the text wins', async () => {
  const from = catalogOf({ 'public.users': 'id text*, coins int4', 'shop.users': 'id text*, coins int4' }, { searchPath: ['shop', 'public'] });
  const schemaOf = async (table) => (await run(`UPDATE ${table} SET coins = 1 WHERE id = 'u1'`, [], { count: 1, from })).writes[0].cell.schema;
  assert.deepEqual([await schemaOf('users'), await schemaOf('public.users'), await schemaOf('shop.users')], ['shop', 'public', 'shop']);
});
test('a table the catalog does not know: only a write to an unknown table', async () => {
  for (const [table, from] of [['drafts', catalog], ['other.users', catalog], ['users', catalogOf(TABLES, { searchPath: ['app'] })]]) {
    const changes = await run(`UPDATE ${table} SET coins = 1 WHERE id = 'u1'`, [], { count: 1, from });
    assert.deepEqual([changes.writes, toTable(changes)], [[], [{ table: null, columns: ['coins'], rows: 1, zeroIsFine: false }]]);
  }
});

test('INSERT: the key comes from RETURNING', async () => {
  const changes = await run('INSERT INTO items (name) VALUES ($1) RETURNING id', ['Mug'], { columns: 'items.id', rows: [[7]] });
  assert.deepEqual(written(changes), [['items.7.id', 7, 'computed'], ['items.7.name', 'Mug', 'literal']]);
  assert.deepEqual([read(changes), changes.reads[0].fromWrite, changes.tableWrites], [[['items.7.id', 7]], true, []]);
});
test('INSERT without a known key', async () => {
  const changes = await run('INSERT INTO items (name) VALUES ($1)', ['Mug'], { count: 1 });
  assert.deepEqual([changes.writes, toTable(changes)], [[], [{ table: 'items', columns: ['id', 'name'], rows: 1, zeroIsFine: false }]]);
});
test('INSERT of several rows, without column names, with DEFAULT', async () => {
  const several = await run('INSERT INTO items (name, id) VALUES ($1, $2), ($3, $4)', ['Mug', 1, 'Cup', 2], { count: 2 });
  assert.deepEqual(only(several, 'name'), [['items.1.name', 'Mug', 'literal'], ['items.2.name', 'Cup', 'literal']]);
  const unnamed = await run('INSERT INTO items VALUES ($1, $2)', [3, 'Hat'], { count: 1 });
  assert.deepEqual(written(unnamed), [['items.3.id', 3, 'literal'], ['items.3.name', 'Hat', 'literal']]);
  const defaults = await run('INSERT INTO items (id, name) VALUES (DEFAULT, $1), (DEFAULT, $2) RETURNING *', ['Mug', 'Cup'], { columns: 'items.id, items.name', rows: [[4, 'Mug'], [5, 'Cup']] });
  assert.deepEqual(written(defaults), [['items.4.id', 4, 'computed'], ['items.4.name', 'Mug', 'literal'], ['items.5.id', 5, 'computed'], ['items.5.name', 'Cup', 'literal']]);
  const nothing = await run('INSERT INTO items DEFAULT VALUES RETURNING id', [], { columns: 'items.id', rows: [[6]] });
  assert.deepEqual(written(nothing), [['items.6.id', 6, 'computed'], ['items.6.name', undefined, 'computed']]);
});
test('INSERT … SELECT: only what came back is known', async () => {
  const back = await run('INSERT INTO items (name) SELECT name FROM users RETURNING id', [], { columns: 'items.id', rows: [[1], [2]] });
  assert.deepEqual(only(back, 'name'), [['items.1.name', undefined, 'computed'], ['items.2.name', undefined, 'computed']]);
  const silent = await run('INSERT INTO items (name) SELECT name FROM users', [], { count: 2 });
  assert.deepEqual([silent.writes, toTable(silent)], [[], [{ table: 'items', columns: ['id', 'name'], rows: 2, zeroIsFine: false }]]);
});
test('INSERT of 5,000 rows: 200 are taken apart, the rest is one write to the table', async () => {
  const params = Array.from({ length: 5000 }, (_, i) => i), changes = await run(`INSERT INTO items (id) VALUES ${params.map((i) => `($${i + 1})`)}`, params, { count: 5000 });
  assert.deepEqual([only(changes, 'id').length, changes.tableWrites.map((write) => write.rows)], [200, [4800]]);
});

const others = (changes) => changes.tableWrites.filter((write) => write.rows === null).map((write) => write.columns);
test('ON CONFLICT on the primary key', async () => {
  const changes = await run('INSERT INTO users (id, coins) VALUES ($1,$2) ON CONFLICT (id) DO UPDATE SET coins = excluded.coins', ['u1', 20], { count: 1 });
  assert.deepEqual(written(changes), [['users.u1.coins', 20, 'literal']]);
  assert.deepEqual(others(changes), [['id', 'name', 'email', 'active', 'manager_id']]);
});
test('ON CONFLICT on another column: the row in the table may have another key', async () => {
  const sql = 'INSERT INTO users (id, email, coins) VALUES ($1, $2, $3) ON CONFLICT (email) DO UPDATE SET coins = excluded.coins';
  const silent = await run(sql, ['u1', 'a@b.c', 20], { count: 1 });
  assert.deepEqual([silent.writes, silent.tableWrites[0].columns, silent.tableWrites[0].rows], [[], ['coins'], 1]);
  const back = await run(`${sql} RETURNING id`, ['u1', 'a@b.c', 20], { columns: 'users.id', rows: [['u7']] });
  assert.deepEqual(written(back), [['users.u7.coins', 20, 'literal']]);
});
test('ON CONFLICT: what SET does not name is not written for sure', async () => {
  const changes = await run('INSERT INTO users (id, name, coins) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET name = excluded.name', ['u1', 'Ada', 0], { count: 1 });
  assert.deepEqual(written(changes), [['users.u1.name', 'Ada', 'literal']]);
  assert.ok(others(changes)[0].includes('coins') && !others(changes)[0].includes('name'));
});
test('ON CONFLICT: a value counts only if it is there in both cases', async () => {
  const set = async (value, ...more) => only(await run(`INSERT INTO users (id, coins) VALUES ($1, $2) ON CONFLICT ON CONSTRAINT users_pkey DO UPDATE SET coins = ${value}`, ['u1', 0, ...more], { count: 1 }), 'coins');
  assert.deepEqual(await set('$3', 0), [['users.u1.coins', 0, 'literal']]);
  assert.deepEqual(await set('$3', 20), [['users.u1.coins', undefined, 'literal']]);
  assert.deepEqual(await set('users.coins + 1'), [['users.u1.coins', undefined, 'computed']]);
});
test('ON CONFLICT: COALESCE(excluded.name, users.name) with null writes nothing for sure', async () => {
  const sql = 'INSERT INTO users (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = COALESCE(excluded.name, users.name)';
  const kept = await run(sql, ['u1', null], { count: 1 });
  assert.deepEqual([kept.writes, others(kept)[0].includes('name')], [[], true]);
  assert.deepEqual(written(await run(sql, ['u1', 'Ada'], { count: 1 })), [['users.u1.name', 'Ada', 'literal']]);
});
test('ON CONFLICT DO NOTHING: a row that went in is new', async () => {
  const sql = 'INSERT INTO members VALUES ($1, $2, $3) ON CONFLICT DO NOTHING';
  assert.deepEqual(only(await run(sql, ['t1', 'u1', 'admin'], { count: 1 }), 'role'), [['members.t1+u1.role', 'admin', 'literal']]);
  assert.deepEqual(toTable(await run(sql, ['t1', 'u1', 'admin'], { count: 0 })).map(({ rows, zeroIsFine }) => [rows, zeroIsFine]), [[0, true]]);
  const some = await run('INSERT INTO items (id, name) VALUES (1, $1), (2, $2) ON CONFLICT DO NOTHING', ['Mug', 'Cup'], { count: 1 });
  assert.deepEqual([some.writes, some.tableWrites[0].rows], [[], 1]);
});

test('DELETE … RETURNING of several rows', async () => {
  const changes = await run('DELETE FROM items WHERE name = $1 RETURNING *', ['Mug'], { columns: 'items.id, items.name', rows: [[1, 'Mug'], [2, 'Mug']] });
  assert.deepEqual(only(changes, 'name'), [['items.1.name', undefined, 'deleted'], ['items.2.name', undefined, 'deleted']]);
  assert.deepEqual([changes.reads.length, changes.reads.every((one) => one.fromWrite), changes.tableWrites], [4, true, []]);
});
test('DELETE of rows it does not name', async () => {
  const changes = await run('DELETE FROM items WHERE name = $1', ['Mug'], { count: 2 });
  assert.deepEqual([changes.writes, toTable(changes)], [[], [{ table: 'items', columns: null, rows: 2, zeroIsFine: true }]]);
});

test('SELECT: the names the code uses', async () => {
  const changes = await run('SELECT id AS "userId", coins FROM users', [], { columns: 'users.id as userId, users.coins', rows: [['u1', 50], ['u2', 20]] });
  assert.deepEqual(read(changes), [['users.u1.id', 'u1'], ['users.u1.coins', 50], ['users.u2.id', 'u2'], ['users.u2.coins', 20]]);
  assert.deepEqual(changes.reads[1].keyNames, { id: 'userId' });
  const event = eventOf('select "id", "name" from "users"', [], { columns: 'users.id, users.name', rows: [['u1', 'Ada']] });
  Object.assign(event.fields[0], { codeName: 'customerId' });
  Object.assign(event.fields[1], { codeName: 'customer' });
  const drizzle = await sqlCells(event, catalog);
  assert.deepEqual([drizzle.reads[1].codeName, drizzle.reads[1].keyNames], ['customer', { id: 'customerId' }]);
});
test('SELECT with a join: only the table WHERE names gets its key', async () => {
  const changes = await run('SELECT u.name, o.total FROM orders o JOIN users u ON u.id = o.user_id WHERE u.id = $1', ['u1'], { columns: 'users.name, orders.total', rows: [['Ada', '12.50']] });
  assert.deepEqual(read(changes), [['users.u1.name', 'Ada'], ['orders.null.total', '12.50']]);
  assert.deepEqual(changes.reads[1].keyNames, {});
});
test('SELECT: an outer join without a match has no key', async () => {
  const changes = await run('SELECT u.id, o.id AS "orderId", o.total FROM users u LEFT JOIN orders o ON o.user_id = u.id', [], { columns: 'users.id, orders.id as orderId, orders.total', rows: [['u1', null, null]] });
  assert.deepEqual(read(changes), [['users.u1.id', 'u1'], ['orders.null.id', null], ['orders.null.total', null]]);
});
for (const [name, sql] of [['a self-join', 'SELECT u.id, m.name FROM users u JOIN users m ON m.id = u.manager_id'],
  ['a join with a subquery on the same table', 'SELECT u.id, m.name FROM users u, (SELECT * FROM users) m WHERE u.id = $1'],
  ['one name of WITH used twice', 'WITH x AS (SELECT * FROM users) SELECT a.id, b.name FROM x a JOIN x b ON b.id = a.manager_id'],
  ['WITH next to the table itself', 'WITH x AS (SELECT * FROM users) SELECT x.id, u.name FROM x, users u']]) test(`SELECT, ${name}: no key`, async () => {
  assert.deepEqual(read(await run(sql, ['u1'], { columns: 'users.id, users.name', rows: [['u1', 'Ada']] })), [['users.null.id', 'u1'], ['users.null.name', 'Ada']]);
});
for (const [name, sql] of [['a subquery in FROM', 'SELECT * FROM (SELECT id, name FROM users) s WHERE s.id = $1'], ['WITH', 'WITH x AS (SELECT * FROM users) SELECT id, name FROM x'],
  ['the same table in a condition', 'SELECT id, name FROM users WHERE id IN (SELECT manager_id FROM users)'],
  ['a name of WITH that is also a table', 'WITH users AS (SELECT * FROM users) SELECT id, name FROM users']]) test(`SELECT, ${name}: the key in the result counts`, async () => {
  assert.deepEqual(read(await run(sql, ['u1'], { columns: 'users.id, users.name', rows: [['u1', 'Ada']] })), [['users.u1.id', 'u1'], ['users.u1.name', 'Ada']]);
});
test('SELECT: WHERE on a name of WITH says nothing about the table', async () => {
  const changes = await run('WITH users AS (SELECT manager_id AS id, name FROM users) SELECT name FROM users WHERE id = $1', ['u1'], { columns: 'users.name', rows: [['Ada']] });
  assert.deepEqual(read(changes), [['users.null.name', 'Ada']]);
});
test('SELECT of a computed column, of a table without a key, of a value that was not kept', async () => {
  assert.deepEqual((await run('SELECT sum(coins) FROM users', [], { columns: 'sum', rows: [[70]] })).reads, []);
  assert.deepEqual(read(await run('SELECT note FROM logs', [], { columns: 'logs.note', rows: [['hi']] })), [['logs.null.note', 'hi']]);
  assert.deepEqual(read(await run('SELECT id, body FROM notes', [], { columns: 'notes.id, notes.body', rows: [[1, { omitted: true }]] })), [['notes.1.id', 1]]);
});

test('a key of two columns', async () => {
  assert.deepEqual(written(await run('UPDATE members SET role = $1 WHERE team_id = $2 AND user_id = $3', ['admin', 't1', 'u1'], { count: 1 })), [['members.t1+u1.role', 'admin', 'literal']]);
  const half = await run('UPDATE members SET role = $1 WHERE team_id = $2', ['admin', 't1'], { count: 1 });
  assert.deepEqual([half.writes, toTable(half)], [[], [{ table: 'members', columns: ['role'], rows: 1, zeroIsFine: false }]]);
  const both = await run('UPDATE members SET role = $1 WHERE team_id = $2 RETURNING user_id', ['admin', 't1'], { columns: 'members.user_id', rows: [['u1'], ['u2']] });
  assert.deepEqual(written(both), [['members.t1+u1.role', 'admin', 'literal'], ['members.t1+u2.role', 'admin', 'literal']]);
});

test('writes in WITH and in several statements: seen, not counted', async () => {
  const inWith = await run('WITH x AS (UPDATE users SET coins = 5 WHERE id = $1 RETURNING id, coins) SELECT * FROM x', ['u1'], { columns: 'users.id, users.coins', rows: [['u1', 5]] });
  assert.deepEqual([inWith.writes, toTable(inWith)], [[], [{ table: 'users', columns: ['coins'], rows: null, zeroIsFine: false }]]);
  assert.deepEqual(inWith.reads.map(({ cell, fromWrite }) => [cell.key, cell.column, fromWrite]), [[{ id: 'u1' }, 'id', true], [{ id: 'u1' }, 'coins', true]]);
  const nothing = await run('WITH x AS (UPDATE users SET coins = 5) SELECT coins FROM users WHERE id = $1', ['none'], { columns: 'users.coins', rows: [], count: 0 });
  assert.deepEqual([nothing.writes, nothing.reads, nothing.tableWrites.map((write) => write.rows)], [[], [], [null]]);
  const two = await run("UPDATE users SET coins = 6 WHERE id = 'u1'; DELETE FROM items WHERE id = 7", [], { count: null });
  assert.deepEqual([two.writes, two.tableWrites.map(({ table, rows, key }) => [table.table, rows, key])], [[], [['users', null, { id: 'u1' }], ['items', null, { id: '7' }]]]);
});
test('a write that takes its rows from WITH is counted itself', async () => {
  const changes = await run('WITH gone AS (DELETE FROM items RETURNING name) INSERT INTO logs SELECT name FROM gone', [], { count: 3 });
  assert.deepEqual(toTable(changes).map(({ table, rows }) => [table, rows]), [['items', null], ['logs', 3]]);
});
test('other writes: only that they happened', async () => {
  for (const [sql, table, rows] of [['MERGE INTO users u USING orders o ON u.id = o.user_id WHEN MATCHED THEN UPDATE SET coins = 1', 'users', 2], ['TRUNCATE items', 'items', null],
    ['CALL pay($1)', null, null], ['DO $$ BEGIN UPDATE users SET coins = 1; END $$', null, null]])
    assert.deepEqual(toTable(await run(sql, [1], { count: rows })), [{ table, columns: null, rows, zeroIsFine: true }], sql);
  for (const sql of ['BEGIN', 'SET search_path = shop', 'CREATE TABLE x (id int)', "NOTIFY x", 'LOCK users', 'EXPLAIN UPDATE users SET coins = 1'])
    assert.deepEqual(await run(sql, [], { count: null }), { reads: [], writes: [], tableWrites: [] }, sql);
});
test('syntax the parser does not know: a write is still seen, a read has no key', async () => {
  const write = await run('UPDATE users FOR PORTION OF x SET coins = 1 WHERE id = 1 GRIBBLE', [], { count: 1 });
  assert.deepEqual([write.writes, toTable(write)], [[], [{ table: null, columns: null, rows: 1, zeroIsFine: true }]]);
  assert.deepEqual(read(await run('SELECT id FROM users GRIBBLE BY ALL x y', [], { columns: 'users.id', rows: [['u1']] })), [['users.null.id', 'u1']]);
});

test('a parameter that was not kept does not move the others', async () => {
  const changes = await run('UPDATE users SET name = $1, coins = $2 WHERE id = $3', [{ omitted: true }, 20, 'u1'], { count: 1 });
  assert.deepEqual(changes.writes.map(({ value, stored, how }) => [value, stored, how]), [[undefined, undefined, 'literal'], [20, '20', 'literal']]);
});
test('what Postgres rewrites in its own way: the value is kept, the stored form is not claimed', async () => {
  const from = catalogOf({ t: 'id int4*, price money, at time, mac macaddr, made timestamp, day date, sum numeric' });
  const stored = async (set, ...params) => (await run(`UPDATE t SET ${set} WHERE id = 1`, params, { count: 1, from })).writes.map((write) => [write.value, write.stored]);
  assert.deepEqual(await stored('price = $1, at = $2, mac = $3', '12.5', '9:05', '08-00-2b-01-02-03'), [['12.5', undefined], ['9:05', undefined], ['08-00-2b-01-02-03', undefined]]);
  assert.deepEqual(await stored('price = NULL'), [[null, null]]);
  assert.deepEqual(await stored('made = $1::timestamptz, day = $1::timestamptz', '2026-12-27T22:30:00Z'), [['2026-12-27T22:30:00Z', undefined], ['2026-12-27T22:30:00Z', undefined]]);
  assert.deepEqual(await stored('sum = $1::numeric(10,1)', '12.55'), [['12.55', undefined]]);
  assert.deepEqual(await stored('sum = $1', 59.970000000000006), [[59.970000000000006, undefined]]);
  assert.deepEqual(await stored('sum = $1', '12.500'), [['12.500', '12.5']]);
  assert.deepEqual(await stored('made = $1::timestamp, sum = $2::int', '2026-12-27T22:30', 5), [['2026-12-27T22:30', '2026-12-27 22:30:00.000'], [5, '5']]);
  const back = await run('SELECT price, at FROM t WHERE id = 1', [], { columns: 't.price, t.at', rows: [['$12.50', '09:05:00']], from });
  assert.deepEqual(back.reads.map((one) => one.stored), ['$12.50', '09:05:00']);
});
test('a read whose stored form cannot be told is left out: every comparison with it would be wrong', async () => {
  assert.deepEqual((await run('SELECT read_at FROM notes WHERE id = 1', [], { columns: 'notes.read_at', rows: [['0044-03-15 00:00:00+00 BC']] })).reads, []);
});
test('keys have the stored form too', async () => {
  const from = catalogOf({ t: 'id uuid*, n int4' });
  const changes = await run('UPDATE t SET n = 1 WHERE id = $1', ['A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11'], { count: 1, from });
  assert.deepEqual(changes.writes[0].cell.key, { id: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11' });
});
test('isSqlWrite: also for a query that failed', async () => {
  for (const sql of ['insert into users values ($1)', 'WITH x AS (DELETE FROM users) SELECT 1', 'SELECT 1; UPDATE users SET coins = 1', 'update users sett coins = 1']) assert.equal(await isSqlWrite(sql), true, sql);
  for (const sql of ['select * from users for update', 'begin', '', 'selec 1']) assert.equal(await isSqlWrite(sql), false, sql);
});
test('sqlIsKnown: a table or a column that is newer than the catalog', async () => {
  const known = (text, options) => sqlIsKnown(eventOf(text, [], options), catalog);
  const field = (tableId, columnId) => ({ fields: [{ name: 'x', codeName: null, tableId, columnId }] });
  for (const [text, options] of [['SELECT coins FROM users', { columns: 'users.coins', rows: [[1]] }], ['SELECT 1', {}], ['SELECT count(*) FROM drafts', { columns: 'count', rows: [[1]] }],
    ['UPDATE users SET coins = 1', {}], ['INSERT INTO users (id, coins) VALUES (1, 2)', {}], ['DELETE FROM users', {}], ['CALL pay()', {}], ['SELECT relname FROM pg_class', field(1259, 2)],
    ['UPDATE drafts SET body = 1', { error: { code: '42P01', message: 'relation "drafts" does not exist' } }]]) assert.equal(await known(text, options), true, text);
  for (const [text, options] of [['SELECT * FROM drafts', field(30_000, 1)], ['SELECT * FROM users', field(20_000, 99)], ['UPDATE drafts SET body = 1', {}], ['UPDATE users SET nickname = 1', {}],
    ['INSERT INTO users (id, nickname) VALUES (1, 2)', {}], ['DELETE FROM drafts', {}], ['WITH x AS (DELETE FROM drafts) SELECT 1', {}]]) assert.equal(await known(text, options), false, text);
});
