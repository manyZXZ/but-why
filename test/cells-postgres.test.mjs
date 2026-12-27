import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq, sql as raw } from 'drizzle-orm';
import { boolean, char, date, integer, numeric, pgTable, real, text, timestamp } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { sqlCells } from '../dist/collector/cells.js';
import { storedText } from '../dist/collector/stored.js';
import { startPostgres } from './support/postgres.mjs';

let database, client, catalog;
const events = [];

/** As the hook for `pg` keeps a value: a Date with the local offset. */
function kept(value) {
  if (value instanceof Date) {
    const offset = -value.getTimezoneOffset(), two = (n) => String(Math.trunc(Math.abs(n))).padStart(2, '0');
    return new Date(value.getTime() + offset * 60_000).toISOString().replace('Z', `${offset < 0 ? '-' : '+'}${two(offset / 60)}:${two(offset % 60)}`);
  }
  return value !== null && typeof value === 'object' ? { omitted: true } : value ?? null;
}

/** A small stand-in for that hook, on one connection. */
function watch(connection) {
  const query = connection.query.bind(connection);
  connection.query = async (config, values) => {
    const result = await query(config, values);
    const fields = result.fields.map(({ name, tableID, columnID }) => ({ name, codeName: null, tableId: tableID, columnId: columnID }));
    const rows = result.rows.map((row) => (Array.isArray(row) ? row : fields.map(({ name }) => row[name])).map(kept));
    events.push({ t: 'sql', via: null, db: 'local', tx: null, text: config.text ?? config, params: (values ?? config.values ?? []).map(kept), fields, rows,
      truncated: false, rowCount: result.rowCount, error: null, requestId: 'r1', site: null, at: events.length });
    return result;
  };
  return connection;
}

const COLUMNS = `select c.oid::int as "tableId", n.nspname as schema, c.relname as "table", a.attnum::int as "columnId", a.attname as "column",
    case when t.typtype = 'e' then 'enum' else t.typname end as type, coalesce(a.attnum = any(i.indkey), false) as "primaryKey"
  from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  join pg_type t on t.oid = a.atttypid left join pg_index i on i.indrelid = c.oid and i.indisprimary
  where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema')`;

const nameOf = ({ schema, table, key, column }) => `${schema}.${table}.${Object.values(key).join('+')}.${column}`;
const typeOf = (cell) => catalog.columns.find((one) => one.schema === cell.schema && one.table === cell.table && one.column === cell.column).type;

/** What the table holds now, read as `readCell` does. Undefined: no such row. */
async function now(cell) {
  const { schema, table, key, column } = cell;
  const where = Object.keys(key).map((name, index) => `"${name}"::text = $${index + 1}`).join(' and ');
  const { rows } = await database.sql(`select "${column}"::text as value from "${schema}"."${table}" where ${where}`, Object.values(key));
  assert.ok(rows.length <= 1);
  return rows[0] && storedText(rows[0].value, typeOf(cell));
}

/** Every cell of the database with its text. */
async function everything() {
  const cells = new Map();
  for (const name of new Set(catalog.columns.map(({ schema, table }) => `${schema}.${table}`))) {
    const columns = catalog.columns.filter((one) => `${one.schema}.${one.table}` === name);
    const { rows } = await database.sql(`select ${columns.map(({ column }) => `"${column}"::text`)} from ${name}`);
    for (const row of rows) {
      const key = columns.filter((one) => one.primaryKey).map(({ column }) => row[column]).join('+');
      for (const { column } of columns) cells.set(`${name}.${key}.${column}`, row[column]);
    }
  }
  return cells;
}

/** The cells that changed although no write says so. */
function unseen(before, after, { writes, tableWrites }) {
  const said = new Set(writes.map(({ cell }) => nameOf(cell)));
  return [...new Set([...before.keys(), ...after.keys()])].filter((name) => before.get(name) !== after.get(name) && !said.has(name)
    && !tableWrites.some(({ table, columns, rows }) => rows !== 0 && name.startsWith(`${table.schema}.${table.table}.`) && (!columns || columns.includes(name.split('.').at(-1)))));
}

before(async () => {
  database = await startPostgres();
  await database.sql(`create type mood as enum ('happy', 'sad');
    create table users (id text primary key, name text, email text unique, coins int, active boolean default true, manager_id text);
    create table orders (id serial primary key, user_id text, total numeric(10, 2));
    create table items (id serial primary key, name text default 'new', made timestamptz default now());
    create table members (team_id text, user_id text, role text, primary key (team_id, user_id));
    create table notes (id serial primary key, body text, read_at timestamptz, seen boolean default false);
    create schema shop; create table shop.users (id text primary key, name text, coins int);
    create table kinds (id int primary key, price numeric(10, 2), big numeric(65, 30), views int8, f8 float8, f4 float4, done boolean, code char(5), ip inet, uid uuid,
      made timestamp, made_tz timestamptz, day date, feeling mood, name text);
    insert into users values ('u1', 'Ada', 'ada@x.y', 50, true, 'u2'), ('u2', 'Bob', 'bob@x.y', 20, true, 'u3'), ('u3', 'Cem', 'cem@x.y', 70, false, null);
    insert into shop.users values ('u1', 'Shop Ada', 1), ('u2', 'Shop Bob', 2);
    insert into orders (user_id, total) values ('u1', 12.5), ('u1', 99), ('u2', 7);
    insert into items (name) values ('Mug'), ('Cup'), ('Hat'); insert into members values ('t1', 'u1', 'admin'), ('t1', 'u2', 'member'), ('t2', 'u1', 'guest');
    insert into notes (body) values ('a'), ('b'), ('c');`);
  catalog = { db: 'local', identity: 'x', name: 'postgres', searchPath: ['public'], timeZone: null, columns: (await database.sql(COLUMNS)).rows };
  // The session's time zone is neither that of this machine nor that of the reader.
  client = watch(new pg.Client({ connectionString: database.url, options: '-c timezone=America/St_Johns' }));
  client.on('error', () => {});
  await client.connect();
});
after(async () => {
  await client?.end();
  await database?.stop();
});

// The statement, its parameters, how many writes and reads with a known row it gives.
const statements = [
  ['select * from users where id = $1', ['u1'], 0, 6],
  ['select coins as c, name from users where $1 = id', ['u2'], 0, 2],
  ['select u.name, o.id as order_id, o.total from orders o join users u on u.id = o.user_id where u.id = $1', ['u1'], 0, 6],
  ['select u.id, m.name from users u join users m on m.id = u.manager_id', [], 0, 0],
  ['select u.id, u.name, (select name from users where id = $2) as other from users u where u.id = $1', ['u1', 'u2'], 0, 2],
  ['select id, name from users where id in (select manager_id from users)', [], 0, 4],
  ['select s.name from (select id, name from users) s where s.id = $1', ['u1'], 0, 0],
  ['select * from (select id, name from users) s where s.id = $1', ['u1'], 0, 2],
  ['with x as (select * from users where active) select id, name from x', [], 0, 4],
  ['with x as (select * from users) select a.id, b.name from x a join x b on b.id = a.manager_id', [], 0, 0],
  ['with users as (select manager_id as id, name from users) select name from users where id = $1', ['u2'], 0, 0],
  ['select id, name from users where id = $1 union all select id, name from users where id = $2', ['u1', 'u2'], 0, 0],
  ['select u.id, t.total from users u left join lateral (select total from orders where user_id = u.id limit 1) t on true', [], 0, 3],
  ['select t.name from users u, lateral (select u.name) t where u.id = $1', ['u1'], 0, 1],
  ['select id, name, coins from shop.users', [], 0, 6],
  ['select a.name, b.name as shop_name from users a join shop.users b on b.id = a.id where a.id = $1 and b.id = $1', ['u1'], 0, 2],
  ['select role from members where team_id = $1', ['t1'], 0, 0],
  ['select user_id, role from members where team_id = $1', ['t1'], 0, 4],
  ['update users set coins = $1 where id = $2', [20, 'u1'], 1, 0],
  ['update users set coins = 0, active = false where $1 = id', ['u1'], 2, 0],
  ['update users set coins = coins + 30 where id = $1 returning coins', ['u1'], 1, 1],
  ['update users u set coins = coins + 1, name = $1 where active returning *', ['Team'], 2, 6],
  ['update users set coins = (select max(coins) + 1 from users) where id = $1', ['u2'], 1, 0],
  ['update users u set coins = o.total::int from orders o where o.user_id = u.id and o.id = $1 returning u.id, o.id as order_id, o.total, u.coins', [1], 1, 4],
  ['update users set coins = coins - 5 where id = $1 returning old.coins as before, new.coins as after', ['u1'], 1, null],
  ['update users set coins = coins - 5 where id = $1 returning old.*', ['u1'], 1, null],
  ['update users set name = coalesce($1, name), coins = coalesce($2, coins) where id = $3', [null, 5, 'u1'], 1, 0],
  ['update users set (name, coins) = ($1, $2) where id = $3', ['Eve', 6, 'u1'], 2, 0],
  ['update users set id = $1, coins = 1 where id = $2', ['u9', 'u3'], 2, 0],
  ['update shop.users set coins = 5 where shop.users.id = $1', ['u1'], 1, 0],
  ['update members set role = $1 where team_id = $2 returning user_id', ['x', 't1'], 2, 2],
  ['update orders set total = $1 where id = $2 returning total', ['12.345', 1], 1, 1],
  ['update orders set total = $1 where id = $2', [19.99 * 3 + 1e-14, 2], 1, 0],
  ['insert into orders (id, user_id, total) values (60, $1, $2)', ['u1', '0.125'], 3, 0],
  ['update notes set read_at = now(), seen = true where not seen and id = $1 returning id, read_at', [1], 2, 2],
  ['insert into items (name) values ($1) returning id', ['Pen'], 3, 1],
  ['insert into items values (100, default), (101, $1)', ['Ink'], 6, 0],
  ['insert into items (name) select name from users returning *', [], 9, 9],
  ['insert into items default values returning id, name', [], 3, 2],
  ['insert into orders (id, user_id, total) values (50, $1, (select max(total) from orders)) returning total', ['u1'], 3, 1],
  ['insert into users (id, coins) values ($1, $2) on conflict (id) do update set coins = excluded.coins', ['u1', 77], 1, 0],
  ['insert into users (id, coins) values ($1, $2) on conflict (id) do update set coins = excluded.coins', ['n1', 78], 1, 0],
  ['insert into users (id, email, coins) values ($1, $2, $3) on conflict (email) do update set coins = excluded.coins', ['n9', 'bob@x.y', 79], 0, 0],
  ['insert into users (id, email, coins) values ($1, $2, $3) on conflict (email) do update set coins = excluded.coins returning id', ['n9', 'bob@x.y', 80], 1, 1],
  ['insert into users (id, coins) values ($1, 0) on conflict (id) do update set coins = $2', ['n2', 5], 1, 0],
  ['insert into users (id, coins) values ($1, 0) on conflict (id) do update set coins = $2', ['n2', 5], 1, 0],
  ['insert into users (id, name) values ($1, $2) on conflict (id) do update set name = coalesce(excluded.name, users.name)', ['u1', null], 0, 0],
  ['insert into members values ($1, $2, $3), ($4, $5, $6) on conflict do nothing', ['t1', 'u1', 'no', 't9', 'u1', 'yes'], 0, 0],
  ['insert into members values ($1, $2, $3) on conflict do nothing', ['t8', 'u1', 'yes'], 3, 0],
  ['with x as (update users set coins = 5 where id = $1 returning id, coins) select * from x', ['u1'], 0, 2],
  ['with x as (update users set coins = 6 where id = $1 returning id, coins) select x.id, o.total from x join orders o on o.user_id = x.id where o.id = 1', ['u1'], 0, 2],
  ['delete from members where team_id = $1 and user_id = $2', ['t8', 'u1'], 3, 0],
  ['delete from items where name = $1 returning id, name', ['new'], null, 0],
  ['delete from orders using users where users.id = orders.user_id and users.id = $1 returning orders.id', ['u2'], 3, 0],
];

test('whatever is said about a row of a real Postgres is true there, and no change goes without a word', async () => {
  let before = await everything();
  for (const [text, params, writes, reads] of statements) {
    await client.query(text, params);
    const changes = await sqlCells(events.at(-1), catalog), seen = changes.reads.filter((one) => one.cell.key), after = await everything();
    const holds = (cell) => after.has(nameOf(cell)) ? storedText(after.get(nameOf(cell)), typeOf(cell)) : undefined;
    // With a new key it is another row for us: what stayed the same in it was not written.
    if (!text.startsWith('update users set id =')) assert.deepEqual(unseen(before, after, changes), [], text);
    before = after;
    for (const { cell, stored, how } of changes.writes) {
      const held = holds(cell);
      if (how === 'deleted') assert.equal(held, undefined, `${text}: ${JSON.stringify(cell)} is still there`);
      else assert.notEqual(held, undefined, `${text}: there is no row ${JSON.stringify(cell)}`);
      if (stored !== undefined) assert.equal(stored, held, `${text}: ${JSON.stringify(cell)}`);
    }
    const old = /old\./.test(text) || /^delete/.test(text);
    if (!old) for (const { cell, stored } of seen) assert.equal(stored, holds(cell), `${text}: ${JSON.stringify(cell)}`);
    if (writes !== null) assert.equal(changes.writes.length, writes, text);
    if (reads !== null && !old) assert.equal(seen.length, reads, text);
  }
});

const kinds = pgTable('kinds', { id: integer('id').primaryKey(), price: numeric('price'), big: numeric('big'), f4: real('f4'), done: boolean('done'), code: char('code', { length: 5 }),
  made: timestamp('made'), madeTz: timestamp('made_tz', { withTimezone: true }), day: date('day'), name: text('name') });

test('written and read by pg and Drizzle: the stored form equals what the table holds', async () => {
  let id = 0;
  const compare = async (written, count) => {
    const [write, read] = [await sqlCells(events.at(-2), catalog), await sqlCells(events.at(-1), catalog)];
    assert.deepEqual([write.writes.filter((one) => one.stored !== undefined).length, read.reads.length], [written, count]);
    for (const { cell, stored } of [...write.writes.filter((one) => one.stored !== undefined), ...read.reads]) assert.equal(stored, await now(cell), JSON.stringify(cell));
  };
  for (const iso of ['2026-12-27T09:00:00.000Z', '2026-12-27T22:30:00.123Z', '2026-07-01T00:00:00.000Z', '2026-03-29T01:30:00.570Z']) for (const [price, f8, done] of [['12.5', 1e-7, true], ['30', 0.1, false], ['100.00', 1e21, true]]) {
    const when = new Date(iso);
    await client.query('insert into kinds values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)',
      [++id, price, f8 === 0.1 ? 1e-7 : price, '9007199254740993', f8, 13 / 3, done, 'TR', '192.168.1.1', 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11', when, when, when, 'sad', 'Ali']);
    await client.query('select * from kinds where id = $1', [id]);
    await compare(f8 === 0.1 ? 14 : 15, 15);               // a column of `numeric` may have rounded 0.0000001
    const db = drizzle(client);
    await db.insert(kinds).values({ id: ++id, price, big: price, f4: 0.1, done, code: 'TR', made: when, madeTz: when, day: '2026-12-27', name: 'Ali' });
    await db.select().from(kinds).where(eq(kinds.id, id));
    await compare(10, 10);
  }
  assert.equal(id, 24);
});

test('real changes still differ', async () => {
  await client.query('select price, made, made_tz, done, day, code from kinds where id = $1', [1]);
  const { reads } = await sqlCells(events.at(-1), catalog);
  await database.sql("update kinds set price = price + 0.01, made = made + interval '1 minute', made_tz = made_tz + interval '1 minute', done = not done, day = day + 1, code = 'US' where id = 1");
  assert.equal(reads.length, 6);
  for (const { cell, stored } of reads) assert.notEqual(stored, await now(cell), cell.column);
});

test('Drizzle: update, returning and an upsert name their row', async () => {
  const db = drizzle(client);
  await db.update(kinds).set({ price: '9.90' }).where(eq(kinds.id, 1));
  const plain = await sqlCells(events.at(-1), catalog);
  assert.deepEqual(plain.writes.map(({ cell, stored, how }) => [cell.key, cell.column, stored, how]), [[{ id: '1' }, 'price', '9.9', 'literal']]);
  await db.update(kinds).set({ price: raw`${kinds.price} + 1` }).where(eq(kinds.id, 1)).returning({ left: kinds.price });
  const back = await sqlCells(events.at(-1), catalog);
  assert.deepEqual([back.writes[0].stored, back.writes[0].how, back.reads[0].fromWrite], ['10.9', 'computed', true]);
  await db.insert(kinds).values({ id: 1, name: 'Eve' }).onConflictDoUpdate({ target: kinds.id, set: { name: 'Eve' } });
  const upsert = await sqlCells(events.at(-1), catalog);
  assert.deepEqual(upsert.writes.map(({ cell, stored }) => [cell.key, cell.column, stored]), [[{ id: '1' }, 'name', 'Eve']]);
});
