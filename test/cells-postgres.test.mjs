import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq, sql as raw } from 'drizzle-orm';
import { boolean, char, date, integer, numeric, pgTable, real, text, timestamp } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { sqlCells } from '../dist/collector/cells.js';
import { storedText } from '../dist/collector/stored.js';
import { startReceiver, until } from './support/app.mjs';
import { startPostgres } from './support/postgres.mjs';

let database, client, catalog, receiver, readCell;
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
  let ownPath = false;
  connection.query = async (config, values) => {
    const result = await query(config, values), text = config.text ?? config, inOrder = Array.isArray(result.rows[0]);
    if (/search_path/.test(text)) ownPath = !text.startsWith('reset');
    // A row that is an object has only the last of the columns with one name.
    const last = new Map(result.fields.map(({ name }, index) => [name, index]));
    const fields = result.fields.filter(({ name }, index) => inOrder || last.get(name) === index);
    events.push({ t: 'sql', via: null, db: 'local', tx: null, text, params: (values ?? config.values ?? []).map(kept),
      fields: fields.map(({ name, tableID, columnID }) => ({ name, codeName: null, tableId: tableID, columnId: columnID })),
      rows: result.rows.map((row) => (inOrder ? row : fields.map(({ name }) => row[name])).map(kept)),
      truncated: false, rowCount: result.rowCount, error: null, requestId: 'r1', site: null, at: events.length, ...(ownPath ? { ownPath } : {}) });
    return result;
  };
  return connection;
}

const nameOf = ({ schema, table, key, column }) => `${schema}.${table}.${Object.values(key).join('+')}.${column}`;
const typeOf = (cell) => catalog.columns.find((one) => one.schema === cell.schema && one.table === cell.table && one.column === cell.column).type;

/** What the tool itself reads from the table now. Undefined: no such row. */
async function now(cell) {
  const text = await readCell(cell, 'local');
  return text === undefined ? undefined : storedText(text, typeOf(cell));
}

/** Every cell of the database with its text. */
async function everything() {
  const cells = new Map();
  for (const name of new Set(catalog.columns.filter(({ view }) => !view).map(({ schema, table }) => `${schema}.${table}`))) {
    const columns = catalog.columns.filter((one) => `${one.schema}.${one.table}` === name);
    const { rows } = await database.sql(`select ${columns.map(({ column }) => `"${column}"::text`)} from ${name}`);
    for (const row of rows) {
      const key = columns.filter((one) => one.primaryKey).map(({ column, type }) => storedText(row[column], type)).join('+');
      for (const { column } of columns) cells.set(`${name}.${key}.${column}`, row[column]);
    }
  }
  return cells;
}

/** The cells that are said to be written, although they are as before and SET names neither them nor a column they are computed from. */
function untouched(before, after, { writes }, text) {
  const set = /\bset\b(.*?)(?:\b(?:where|from|returning)\b|$)/.exec(text)?.[1] ?? '';
  return writes.filter(({ cell }) => {
    const { column, generated } = catalog.columns.find((one) => one.schema === cell.schema && one.table === cell.table && one.column === cell.column);
    return before.get(nameOf(cell)) === after.get(nameOf(cell)) && !(generated ?? [column]).some((name) => new RegExp(`\\b${name}\\b`).test(set));
  }).map(({ cell }) => nameOf(cell));
}

/** The cells that changed although no write says so. */
function unseen(before, after, { writes, tableWrites }) {
  const said = new Set(writes.map(({ cell }) => nameOf(cell)));
  const rowOf = ({ table, key }) => (table ? `${table.schema}.${table.table}.${key ? `${Object.values(key).join('+')}.` : ''}` : '');
  return [...new Set([...before.keys(), ...after.keys()])].filter((name) => before.get(name) !== after.get(name) && !said.has(name)
    && !tableWrites.some((write) => write.rows !== 0 && name.startsWith(rowOf(write)) && (!write.columns || write.columns.includes(name.split('.').at(-1)))
      && (write.how === 'insert' ? !before.has(name) : write.how === 'delete' ? !after.has(name) : write.how === 'change')));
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
    insert into notes (body) values ('a'), ('b'), ('c');
    create domain amount as numeric(6, 1);
    create table measures (id int primary key, one numeric(6, 1), whole numeric(10, 0), hundreds numeric(8, -2), plain numeric, owned amount, seen timestamptz(0), seen4 timestamptz(4),
      made timestamp(0), made3 timestamp(3), made5 timestamp(5), made6 timestamp, clock time, clock0 time(0), short varchar(2), ip inet);
    insert into measures (id) values (1);
    create table accounts (id text primary key, email text unique, coins int, touched timestamptz);
    create function tidy() returns trigger language plpgsql as $$ begin new.email = lower(new.email); new.touched = clock_timestamp(); return new; end $$;
    create trigger tidy before insert or update on accounts for each row execute function tidy();
    create table logins (email text primary key, n int, gone bool);
    create function keep() returns trigger language plpgsql as $$ begin
      if tg_op = 'DELETE' then update logins set gone = true where email = old.email; return null; end if;
      new.email = lower(new.email); return new; end $$;
    create trigger keep before insert or update or delete on logins for each row execute function keep();
    create table posts (id text primary key, title text, body text, updated_at timestamptz);
    create function touch() returns trigger language plpgsql as $$ begin new.updated_at = now(); return new; end $$;
    create trigger touch before update on posts for each row execute function touch();
    create table goods (id int primary key, slug text unique, name text, stock int, updated_at timestamptz);
    create trigger touch before update on goods for each row execute function touch();
    create table lines (id int primary key, qty int, price numeric(10, 2), total numeric(10, 2) generated always as (qty * price) stored, note text);
    create view active_users as select id as user_id, name as title, coins as balance, active from users where active;
    create extension citext; create table mails (mail citext primary key, n int); insert into mails values ('ada@x.y', 1);
    create table macs (mac macaddr primary key, n int); insert into macs values ('08:00:2b:01:02:03', 1);
    create table nets (net cidr primary key, n int); insert into nets values ('10.0.0.0/8', 1);
    create table bookings (room text, day date, start time, guest text, primary key (room, day, start));
    create table rounds (id int primary key, n0 numeric(20, 0), n1 numeric(20, 1), n3 numeric(20, 3), hundreds numeric(20, -2), plain numeric, made0 timestamp(0), made1 timestamp(1),
      made3 timestamp(3), made4 timestamp(4), made timestamp, seen0 timestamptz(0), seen2 timestamptz(2), seen timestamptz,
      clock0 time(0), clock2 time(2), clock time, short varchar(3), code char(3));
    create table big (id int8 primary key, name text); insert into big values (9007199254740993, 'a'), (9007199254740992, 'b');`);
  // The session's time zone is neither that of this machine nor that of the reader.
  client = watch(new pg.Client({ connectionString: database.url, options: '-c timezone=America/St_Johns' }));
  client.on('error', () => {});
  await client.connect();
  // The tool's own reader, as in the app: it gives the catalog, and later what the tables hold.
  receiver = await startReceiver();
  Object.assign(process.env, { BUT_WHY_URL: receiver.url, BUT_WHY_TOKEN: receiver.token });
  const reader = await import('../dist/preload/reader.js');
  readCell = reader.readCell;
  reader.readWithPg('local', client);
  catalog = await until(() => receiver.events.find((event) => event.t === 'catalog'), 'the catalog');
});
after(async () => {
  await client?.end();
  await database?.stop();
  await receiver?.stop();
});

// The statement, its parameters, how many writes and reads with a known row it gives, how many of the writes say what the table holds then.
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
  // Rows that nobody names: they were added, changed or taken away.
  ['insert into items (name) select name from users', [], 0, 0],
  ["insert into items (id, name) select id, 'again' from items union all select 999, 'one more' on conflict (id) do update set name = excluded.name", [], 0, 0],
  ["delete from items where name = 'again'", [], 0, 0],
  // The column rounds what it gets.
  ['update measures set one = $1, whole = $2, hundreds = $3, plain = $4, owned = $5 where id = 1', [4.25, 12.5, 150, '1.0050', '0.05'], 5, 0, 5],
  ['update measures set one = -0.05, whole = 0.4999, hundreds = -50, owned = $1::float8 where id = 1', [0.15], 4, 0, 4],
  ['update measures set seen = $1, made = $2, made3 = $3, made6 = $3 where id = 1', [...Array(2).fill(new Date('2026-12-27T09:00:00.570Z')), '2026-12-27 09:00:00.1235'], 4, 0, 4],
  ["update measures set made = '1999-12-31 23:59:58.5', made3 = '1999-12-31 23:59:59.9995', made5 = '2026-12-27 09:00:00.0029945', made6 = '2026-12-27 09:00:00.1234567' where id = 1", [], 4, 0, 4],
  ['insert into measures (id, one, seen) values ($1, $2, $3), ($4, $2, $3)', [2, 9.95, '2026-12-31T23:59:59.500Z', 3], 32, 0, 6],
  ['insert into measures (id, one) values ($1, $2) on conflict (id) do update set one = excluded.one', [1, 4.449], 1, 0, 1],
  ['update measures set clock = $1, clock0 = $1, short = $2, ip = $3 where id = 1', ['9:05', 'TR  ', '10.0.0.1/32'], 4, 0, 4],
  ['update measures set clock = $1, clock0 = $1, ip = $2 where id = 1', ['23:59:59.9999', '2001:DB8:0:0:0:0:0:1'], 3, 0, 2],
  ["update measures set plain = 0.1::float4::float8, one = '4.25'::text::numeric, whole = 1e3 where id = 1", [], 3, 0, 2],
  ["update users set name = 1e3, email = 12.50 where id = 'u1'", [], 2, 0, 1],
  ['update measures set plain = 12.7::int, one = $1::float4, whole = $2::numeric(10, 1) where id = 1', ['0.1234567', '2.449'], 3, 0, 0],
  // A trigger changes what is written, and other columns.
  ['insert into accounts (id, email, coins) values ($1, $2, $3)', ['a1', 'Ada@X.Y', 5], 0, 0],
  ['insert into accounts (id, email, coins) values ($1, $2, $3) returning id', ['a2', 'Bob@X.Y', 5], 4, 1, 1],
  ['update accounts set email = $1 where id = $2', ['Ada@New.Y', 'a1'], 1, 0, 0],
  ['update accounts set email = $1 where id = $2 returning email', ['Ada@Newer.Y', 'a1'], 1, 1, 1],
  ['insert into accounts (id, email) values ($1, $2) on conflict (id) do update set email = excluded.email', ['a1', 'Eve@X.Y'], 0, 0],
  ['insert into accounts (id, email) values ($1, $2) on conflict (id) do update set email = excluded.email returning id', ['a1', 'Eva@X.Y'], 1, 1, 0],
  ['update accounts set coins = coalesce($1, coins) where id = $2', [null, 'a1'], 0, 0],
  ['update accounts set coins = 7 where coins > 0', [], 0, 0],
  ['with x as (update accounts set coins = 8 returning id) select 1', [], 0, 0],
  // Here it changes the key, and keeps the row that a DELETE wants to remove.
  ['insert into logins values ($1, 1)', ['Ada@X.Y'], 0, 0],
  ['insert into logins values ($1, 1) returning n', ['Bob@X.Y'], 0, 0],
  ['insert into logins values ($1, 1) returning *', ['Cem@X.Y'], 3, 3, 3],
  ['insert into logins values ($1, 2) on conflict (email) do update set n = excluded.n', ['Ada@X.Y'], 0, 0],
  ['update logins set email = $1 where email = $2', ['Eve@X.Y', 'bob@x.y'], 0, 0],
  ['update logins set n = 5 where email = $1', ['eve@x.y'], 1, 0, 0],
  ['delete from logins where email = $1', ['ada@x.y'], 0, 0],
  // Generated columns change with the columns they are computed from.
  ['insert into lines (id, qty, price) values (1, 2, 3.505)', [], 5, 0, 3],
  ['update lines set qty = $1 where id = 1', [5], 2, 0, 1],
  ['update lines set qty = $1 where id = 1 returning *', [6], 2, 5, 2],
  ['insert into lines (id, qty) values (1, 9) on conflict (id) do update set qty = excluded.qty', [], 2, 0, 1],
  ['update lines set qty = qty + 1', [], 0, 0],
  ['update lines set note = $1 where id = 1', ['x'], 1, 0, 1],
  ['update lines set note = $1 where id = 1 returning *', ['x'], 1, 5, 1],
  ['update lines set total = default, note = $1 where id = 1', ['y'], 1, 0, 1],
  ['insert into lines (id, note) values (1, $1) on conflict (id) do update set note = excluded.note', ['z'], 1, 0, 1],
  ['insert into lines (id, qty, note) values (1, $1, $2) on conflict (id) do update set qty = coalesce(excluded.qty, lines.qty), note = excluded.note', [null, 'z'], 1, 0, 1],
  ['insert into lines (id, qty, note) values (1, $1, $2) on conflict (id) do update set qty = coalesce(excluded.qty, lines.qty), note = excluded.note', [3, 'z'], 3, 0, 2],
  ['insert into lines (id, note) values (2, $1) on conflict (id) do update set note = excluded.note', ['new'], 1, 0, 1],
  // Behind a view is another table, with other names.
  ['update active_users set balance = 62 where user_id = $1', ['u2'], 0, 0],
  ["insert into active_users (user_id, title, active) values ('v1', 'View', true) returning user_id", [], 0, 0],
  ["delete from active_users where user_id = 'v1'", [], 0, 0],
  // The connection goes to another schema.
  ['set search_path to shop', [], 0, 0],
  ['update users set coins = $1 where id = $2', [777, 'u1'], 0, 0],
  ['update users set coins = $1 where id = $2 returning *', [778, 'u1'], 1, 3, 1],
  ['insert into users (id, coins) values ($1, $2) returning id', ['n7', 3], 3, 1, 2],
  ['select coins from users where id = $1', ['u1'], 0, 1],
  ['select a.id, a.coins from users a join users b on b.id = a.id', [], 0, 0],
  ['update users set coins = 1 from public.users p where p.id = users.id and p.id = $1 returning p.name', ['u1'], 0, 0],
  ['delete from users where id = $1', ['u2'], 0, 0],
  ['reset search_path', [], 0, 0],
  // Keys in a form that is not the one the table holds.
  ['insert into bookings values ($1, $2, $3, $4)', ['r1', '2026-12-27', '9:05', 'Grace'], 4, 0, 4],
  ['update bookings set guest = $1 where room = $2 and day = $3 and start = $4', ['Ada', 'r1', '2026-12-27', '09:05'], 1, 0, 1],
  ['update macs set n = 5 where mac = $1', ['08-00-2B-01-02-03'], 0, 0],
  ['update nets set n = 5 where net = $1', ['10/8'], 0, 0],
  ['update mails set n = 2 where mail = $1', ['Ada@X.y'], 0, 0],
  ['insert into mails values ($1, 5) on conflict (mail) do update set n = excluded.n', ['ADA@x.y'], 0, 0],
  ['insert into mails values ($1, 5)', ['New@x.y'], 2, 0, 2],
  ['update mails set n = 6 where mail = $1 returning mail', ['new@X.y'], 1, 1, 1],
  // Old values beside new ones, and a name that stands twice.
  ["update users u set coins = coins + 5 from orders o where o.user_id = u.id and u.id = 'u1' and o.id = 1 returning o.id, u.id, old.coins as before, new.coins as after", [], 1, null, 0],
  ["update users set id = 'u8' where id = 'u2' returning old.id, coins", [], 1, null, 1],
  ["insert into users (id, coins) values ('u8', 4) on conflict (id) do update set coins = 4 returning old.coins as before, new.coins as after", [], 1, null, 1],
  ['delete from big where name = $1 returning new.id, old.id as gone, name', ['b'], 2, null],
];

/** Whether a write that names all of its rows may still have changed another one. */
function doubts({ writes, tableWrites }, count) {
  const rows = new Set(writes.map(({ cell }) => nameOf({ ...cell, column: '' })));
  return count > 0 && rows.size === count && tableWrites.some(({ how, table, key }) => how === 'change' && !(key && rows.has(nameOf({ ...table, key, column: '' }))));
}

/** Runs the statements one after the other, and compares what is said about each one with the whole database before and after it. */
async function check(statements) {
  const problems = [];
  let before = await everything();
  for (const [text, params, writes, reads, stored] of statements) {
    await client.query(text, params);
    const changes = await sqlCells(events.at(-1), catalog), seen = changes.reads.filter((one) => one.cell.key), after = await everything();
    const holds = (cell) => after.has(nameOf(cell)) ? storedText(after.get(nameOf(cell)), typeOf(cell)) : undefined;
    const equal = (is, should, what) => { if (is !== should) problems.push(`${text}\n    ${what}: ${JSON.stringify(is)}, not ${JSON.stringify(should)}`); };
    // With a new key it is another row for us: what stayed the same in it was not written.
    if (!text.startsWith('update users set id =')) equal(unseen(before, after, changes).join(), '', 'changed, and nothing says so');
    equal(untouched(before, after, changes, text).join(), '', 'said to be written, and it was not');
    equal(doubts(changes, events.at(-1).rowCount), false, 'it names its rows, and another one is in doubt');
    before = after;
    for (const { cell, stored, how } of changes.writes) {
      if (how === 'deleted') equal(holds(cell), undefined, `${nameOf(cell)}, which is said to be deleted`);
      else if (holds(cell) === undefined) equal('no such row', '', nameOf(cell));
      else if (stored !== undefined) equal(stored, holds(cell), nameOf(cell));
    }
    const old = /old\./.test(text) || /^delete/.test(text);
    if (!old) for (const { cell, stored } of seen) equal(stored, holds(cell), `${nameOf(cell)}, as it was read`);
    if (writes !== null) equal(changes.writes.length, writes, 'the number of writes');
    if (reads !== null && !old) equal(seen.length, reads, 'the number of reads');
    if (stored !== undefined) equal(changes.writes.filter((one) => one.stored !== undefined).length, stored, 'the number of writes that say what the table holds');
  }
  assert.equal(problems.length, 0, `\n${problems.join('\n')}`);
}

test('whatever is said about a row of a real Postgres is true there, and no change goes without a word', () => check(statements));

test('the everyday trigger that sets `updated_at` before each update: nothing else is less sure', async () => {
  const first = events.length, upsert = 'insert into posts (id, title) values ($1, $2) on conflict (id) do update set title = excluded.title';
  await check([
    ['insert into posts (id, title) values ($1, $2)', ['Post-1', 'Hello'], 4, 0, 2],
    ['insert into posts (id, title) values ($1, $2), ($3, $2)', ['Post-2', 'Draft', 'Post-3'], 8, 0, 4],
    ['delete from posts where id = $1', ['post-1'], 0, 0],
    ['update posts set title = $1 where id = $2', ['Hi', 'Post-1'], 1, 0, 0],
    ['update posts set id = $1, title = $2, body = $3 where id = $4', ['Post-1', 'Hi', 'Text', 'Post-1'], 3, 0, 0],
    [upsert, ['Post-1', 'Again'], 1, 0, 0],
    [upsert, ['Post-4', 'New'], 1, 0, 0],
    ['update posts set id = lower(id) where title = $1', ['Draft'], 0, 0],
    ['update posts set id = upper(id) where title = $1 returning id', ['Draft'], 2, 2, 2],
    ['update posts set id = $1 where title = $2', ['Post-5', 'New'], 0, 0],
    ['delete from posts where id = $1', ['Post-5'], 4, 0],
    ['update posts set body = $1 where title <> $2 returning *', ['Both', 'Hi'], 3, 12, 3],
  ]);
  const said = await Promise.all(events.slice(first).map((event) => sqlCells(event, catalog)));
  const rest = ['updated_at'], more = ['body', 'updated_at'], beside = (key, fine = false) => [['id', ...more], null, fine, key], all = ['title', ...more], others = ['id', 'title', 'updated_at'];
  assert.deepEqual(said.map(({ tableWrites }) => tableWrites.map(({ columns, rows, zeroIsFine, key }) => [columns, rows, zeroIsFine, key?.id ?? null])), [
    [], [], [[null, 0, false, 'post-1']], [beside('Post-1')], [[rest, null, false, 'Post-1']], [beside('Post-1', true)], [beside('Post-4', true)],
    [[null, 2, false, null]], [[null, null, false, null], [all, null, false, 'POST-2'], [all, null, false, 'POST-3']], [[null, 1, false, null]], [],
    ['Post-1', 'POST-2', 'POST-3'].map((key) => [others, null, false, key]),
  ]);
});

test('a whole row, saved by another column than its key: it is the only one that may have changed', async () => {
  const first = events.length, mug = [7, 'mug', 'Mug'], upsert = 'insert into goods (id, slug, name) values ($1, $2, $3) on conflict (slug) do update set';
  await check([
    ['insert into goods (id, slug, name) values ($1, $2, $3), (8, $4, $4)', [...mug, 'cup'], 10, 0],
    ['update goods set id = $1, slug = $2, name = $3 where slug = $2', [7, 'mug', 'Big mug'], 3, 0, 0],
    ['update goods set id = $1, slug = $2, name = $3 where slug = $2', [9, 'mug', 'Mug'], 3, 0, 0],
    [`${upsert} id = excluded.id, slug = excluded.slug, name = excluded.name`, [5, 'mug', 'Red mug'], 3, 0, 0],
    [`${upsert} id = excluded.id, slug = excluded.slug, name = excluded.name`, [6, 'hat', 'Hat'], 3, 0, 0],
    [`${upsert} name = excluded.name`, [1, 'hat', 'Red hat'], 0, 0],
  ]);
  const said = await Promise.all(events.slice(first).map((event) => sqlCells(event, catalog))), gone = ['delete', null, null], beside = (key) => ['change', ['stock', 'updated_at'], key];
  assert.deepEqual(said.map(({ tableWrites }) => tableWrites.map(({ how, columns, key }) => [how, columns, key?.id ?? null])),
    [[], [gone, beside('7')], [gone, beside('9')], [gone, beside('5')], [gone, beside('6')], [['change', ['name'], null], ['change', ['id', 'slug', 'stock', 'updated_at'], null]]]);
});

test('what a column makes of a value: every form is the one Postgres holds', async () => {
  let seed = 7;                                              // always the same numbers
  const below = (count) => (seed = seed * 48_271 % 2_147_483_647) % count, one = (list) => list[below(list.length)];
  const digits = (count) => Array.from({ length: count }, () => below(10)).join('');
  // Half of them lie exactly in the middle, or right beside it.
  const fraction = () => one(['', `.${digits(below(9) + 1)}`, `.${digits(below(7))}5`, `.${digits(below(4))}49999`, `.${'9'.repeat(below(8) + 1)}5`]);
  const seconds = ['2026-12-27 09:00:00', '2026-12-27 23:59:59', '2000-01-01 00:00:00', '1999-12-31 23:59:59', '1987-06-05 04:03:02', '1969-12-31 23:59:59'];
  const rows = Array.from({ length: 200 }, (_, id) => {
    const text = one(['ab   ', 'a', 'çğ😀 ', '', 'abc ']);
    return [id, one([`${one(['', '-'])}${below(2000)}${fraction()}`, `-${below(9)}50`, 'NaN', `${below(99)}.5e-${below(4)}`]),
      `${one(seconds)}${fraction()}`, `${one(seconds)}${fraction()}${one(['Z', '+03', '-03:30'])}`, `${one(['23:59:59', '9:05:07', '00:00:00'])}${fraction()}`, text, text];
  });
  const lists = rows.map((_, row) => [1, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 7].map((place) => '$' + (row * 7 + place)).join());
  await client.query(`insert into rounds values (${lists.join('), (')})`, rows.flat());
  const { writes, tableWrites } = await sqlCells(events.at(-1), catalog), table = await everything();
  assert.deepEqual([writes.length, tableWrites], [200 * 19, []]);
  const wrong = writes.flatMap(({ cell, value, stored }) => {
    const text = table.get(nameOf(cell));
    return stored === storedText(text, typeOf(cell)) ? [] : [`${cell.column}: ${value} is ${text}, not ${stored}`];
  });
  assert.deepEqual(wrong, []);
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
  for (const iso of ['2026-12-27T09:00:00.000Z', '2026-12-27T22:30:00.123Z', '2026-07-01T00:00:00.000Z', '2026-03-29T01:30:00.570Z'])
    for (const [price, f8, done] of [['12.5', 1e-7, true], ['30', 0.1, false], ['100.00', 1e21, true]]) {
    const when = new Date(iso);
    await client.query('insert into kinds values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)',
      [++id, price, f8 === 0.1 ? 1e-7 : price, '9007199254740993', f8, 13 / 3, done, 'TR', '192.168.1.1', 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11', when, when, when, 'sad', 'Ali']);
    await client.query('select * from kinds where id = $1', [id]);
    await compare(15, 15);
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
