import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import Database from 'better-sqlite3';
import { sqlCells, sqlIsKnown } from '../dist/collector/cells.js';
import { storedText } from '../dist/collector/stored.js';
import { startReceiver, until } from './support/app.mjs';

const TABLES = `
  create table users (id text primary key, name text, email text unique, coins int, active boolean default 1, manager_id text);
  create table orders (id integer primary key, user_id text, total real);
  create table items (id integer primary key autoincrement, name text default 'new', made int default (unixepoch()));
  create table members (team_id text, user_id text, role text, primary key (team_id, user_id)) without rowid;
  create table kinds (id integer primary key, whole int, real real, amount numeric, body text, plain, bytes blob, flag boolean, day datetime);
  create table lines (id integer primary key, qty int, price real, total real generated always as (qty * price), note text);
  create table loose (id primary key, n int); create table letters (id text primary key collate nocase, n int); insert into letters values ('Ada', 1);
  create table accounts (id text primary key, email text, coins int, touched int);
  create trigger tidy after insert on accounts begin update accounts set email = lower(new.email), touched = 1 where id = new.id; end;
  create trigger touch after update on accounts when new.touched is old.touched begin update accounts set touched = coalesce(old.touched, 0) + 1 where id = new.id; end;
  create table kept (id integer primary key, n int); create trigger keep before delete on kept begin select raise(ignore); end;
  create view pairs as select a.id, a.name, b.name as boss from users a join users b on b.id = a.manager_id;
  create view everybody as select id, name from users;
  insert into users values ('u1', 'Ada', 'ada@x.y', 50, 1, 'u2'), ('u2', 'Bob', 'bob@x.y', 20, 1, 'u3'), ('u3', 'Cem', 'cem@x.y', 70, 0, null);
  insert into orders (user_id, total) values ('u1', 12.5), ('u1', 99), ('u2', 7); insert into items (name) values ('Mug'), ('Cup'), ('Hat');
  insert into members values ('t1', 'u1', 'admin'), ('t1', 'u2', 'member'), ('t2', 'u1', 'guest'); insert into kinds (id) values (1); insert into kept values (1, 1)`;

let app, plain, catalog, receiver;

before(async () => {
  receiver = await startReceiver();
  Object.assign(process.env, { BUT_WHY_URL: receiver.url, BUT_WHY_TOKEN: receiver.token });
  const { watchSqlite } = await import('../dist/preload/sqlite.js');
  app = new Database(':memory:');
  watchSqlite(app, app[Object.getOwnPropertySymbols(app).find((symbol) => typeof app[symbol] === 'object' && 'prepare' in app[symbol])], {});
  app.exec(TABLES);
  catalog = await until(() => receiver.events.findLast((event) => event.t === 'catalog'), 'the catalog');
});
after(async () => {
  app?.close();
  await receiver?.stop();
});

const nameOf = ({ table, key, column }) => `${table}.${Object.values(key).join('+')}.${column}`;
const columnOf = (cell) => catalog.columns.find((one) => one.table === cell.table && one.column === cell.column);

/** Every cell of the database with its text. Read by the tool's way, so that no event comes of it. */
async function everything() {
  const { runWithCall } = await import('../dist/preload/context.js');
  return runWithCall({ requestId: null, site: null }, 'tool', () => {
    const cells = new Map();
    for (const table of new Set(catalog.columns.filter(({ view }) => !view).map((column) => column.table))) {
      const columns = catalog.columns.filter((one) => one.table === table), key = columns.filter(({ primaryKey }) => primaryKey);
      for (const row of app.prepare(`select ${columns.map(({ column }) => `"${column}"`)} from "${table}"`).safeIntegers().all()) {
        for (const { column } of columns) cells.set(nameOf({ table, column, key: Object.fromEntries(key.map((one) => [one.column, storedText(String(row[one.column]), one.type)])) }), row[column]);
      }
    }
    return cells;
  });
}
const textIn = (cells, cell) => {
  const value = cells.get(nameOf(cell));
  return value === undefined ? undefined : value === null || value instanceof Uint8Array ? null : storedText(String(value), columnOf(cell).type);
};

// How it is run, the statement, its parameters, how many writes and reads with a known row it gives, how many of the writes say what the table holds then.
const statements = [
  ['get', 'select * from users where id = ?', ['u1'], 0, 6],
  ['all', 'select coins as c, name from users where ? = id', ['u2'], 0, 2],
  ['all', 'select u.name, o.id as order_id, o.total from orders o join users u on u.id = o.user_id where u.id = @id', [{ id: 'u1' }], 0, 6],
  ['all', 'select u.id, m.name from users u join users m on m.id = u.manager_id', [], 0, 0],
  ['all', 'select u.id, u.name, (select name from users where id = ?) as other from users u where u.id = ?', ['u2', 'u1'], 0, 0],
  ['all', 'select id, name from users where id in (select manager_id from users)', [], 0, 4],
  ['all', 'select * from (select id, name from users) s where s.id = ?', ['u1'], 0, 2],
  ['all', 'with x as (select * from users where active) select id, name from x', [], 0, 4],
  ['all', 'select id, name from users where id = ? union all select id, name from users where id = ?', ['u1', 'u2'], 0, 0],
  ['all', 'select * from pairs', [], 0, 0],
  ['all', 'select id, name from everybody', [], 0, 0],
  ['all', 'select user_id, role from members where team_id = ?', ['t1'], 0, 4],
  ['all', 'select ID, Name from USERS', [], 0, 6],
  ['run', 'update users set coins = ? where id = ?', [20, 'u1'], 1, 0, 1],
  ['run', 'update users set coins = $coins where id = $id', [{ id: 'u1', coins: 21 }], 1, 0, 1],
  ['run', 'update users set coins = 0, active = false where ? = id', ['u1'], 2, 0, 2],
  ['get', 'update users set coins = coins + 30 where id = ? returning coins', ['u1'], 1, 1, 1],
  ['all', 'update users set coins = coins + 1, name = ? where active returning *', ['Team'], 2, 6, 2],
  ['get', 'update users set coins = coins + 1 where active returning coins', [], 0, 0],
  ['run', 'update users set coins = (select max(coins) + 1 from users) where id = ?', ['u2'], 1, 0, 0],
  ['run', 'update users set name = coalesce(?, name), coins = coalesce(?, coins) where id = ?', [null, 5, 'u1'], 1, 0, 1],
  ['run', 'update users set (name, coins) = (?, ?) where id = ?', ['Eve', 6, 'u1'], 2, 0, 2],
  ['run', 'update users set id = ?, coins = 1 where id = ?', ['u9', 'u3'], 2, 0],
  ['run', 'update main.users set coins = 5 where main.users.id = ?', ['u1'], 1, 0, 1],
  ['all', 'update members set role = ? where team_id = ? returning user_id', ['x', 't1'], 2, 2, 2],
  ['run', 'insert into orders (id, user_id, total) values (60, ?, ?)', ['u1', '0.125'], 3, 0, 3],
  ['run', 'insert into orders (user_id, total) values (?, ?)', ['u1', 5], 3, 0, 3],
  ['run', 'insert into orders (id, user_id, total) values (null, ?, ?)', ['u1', 5], 3, 0, 3],
  ['get', 'insert into items (name) values (?) returning id', ['Pen'], 3, 1, 2],
  ['run', 'insert into items (name) values (?)', ['Pencil'], 3, 0, 2],
  ['run', 'insert into items (name) values (?), (?)', ['Ink', 'Pad'], 0, 0],
  ['run', 'insert into items default values', [], 3, 0, 1],
  ['all', 'insert into items (name) select name from users returning *', [], 9, 9, 9],
  ['run', 'insert into users (id, coins) values (?, ?) on conflict (id) do update set coins = excluded.coins', ['u1', 77], 1, 0, 1],
  ['run', 'insert into users (id, coins) values (?, ?) on conflict (id) do update set coins = excluded.coins', ['n1', 78], 1, 0, 1],
  ['run', 'insert into users (id, email, coins) values (?, ?, ?) on conflict (email) do update set coins = excluded.coins', ['n9', 'bob@x.y', 79], 0, 0],
  ['run', 'insert into members values (?, ?, ?), (?, ?, ?) on conflict do nothing', ['t1', 'u1', 'no', 't9', 'u1', 'yes'], 0, 0],
  ['run', 'insert or ignore into members values (?, ?, ?)', ['t8', 'u1', 'yes'], 3, 0, 3],
  ['run', 'insert or ignore into members values (?, ?, ?)', ['t8', 'u1', 'no'], 0, 0],
  ['run', 'delete from members where team_id = ? and user_id = ?', ['t8', 'u1'], 3, 0],
  ['all', 'delete from items where name = ? returning id, name', ['new'], null, 0],
  ['run', 'delete from items', [], 0, 0],
  // What a column makes of a value.
  ['run', 'update kinds set whole = ?, real = ?, amount = ?, flag = ?, day = ? where id = 1', ['05', '1.50', '10.00', 1, 1_800_000_000_000], 5, 0, 5],
  ['run', 'update kinds set whole = ?, real = ?, amount = ?, flag = ?, day = ? where id = 1', ['many', '', '1e3', 'true', '2026-12-28 10:00:00'], 5, 0, 5],
  ['run', 'update kinds set whole = ?, real = ?, amount = ? where id = 1', ['9007199254740993', '12345678901234567890', '0.12345678901234567890'], 3, 0, 1],
  ['run', 'update kinds set whole = ?, real = 1e300, amount = -0.0 where id = 1', [9007199254740993n], 3, 0],
  ['run', 'update kinds set body = ?, plain = ? where id = 1', ['05', '05'], 2, 0, 2],
  ['run', 'update kinds set body = ?, plain = ? where id = 1', [5, 5], 2, 0, 1],
  ['run', "update kinds set body = 5, plain = 1.50, whole = cast('7' as text), amount = cast(? as integer), real = cast(? as real) where id = 1", [7, '7.5'], 5, 0],
  ['run', 'update kinds set body = ?, bytes = ? where id = 1', [Buffer.from('a'), Buffer.from('b')], 2, 0, 0],
  ['get', 'select * from kinds where id = 1', [], 0, 7],
  // Generated columns change with the columns they are computed from.
  ['run', 'insert into lines (id, qty, price) values (1, 2, 3.5)', [], 5, 0, 3],
  ['run', 'update lines set qty = ? where id = 1', [5], 2, 0, 1],
  ['get', 'update lines set qty = ? where id = 1 returning *', [6], 2, 5, 2],
  // 5 and '5' are two keys in a column without a type.
  ['run', 'insert into loose values (?, 1)', [5], 2, 0],
  ['run', "insert into loose values ('6', 1)", [], 2, 0],
  ['run', 'update loose set n = 2 where id = ?', [5], 1, 0, 1],
  // The same key in other letters.
  ['run', 'update letters set n = 2 where id = ?', ['ADA'], 0, 0],
  ['get', 'update letters set n = 3 where id = ? returning id', ['ADA'], 1, 1, 1],
  ['get', 'select n from letters where id = ?', ['ada'], 0, 0],
  // Triggers come after the row is written, and after RETURNING.
  ['run', 'insert into accounts (id, email, coins) values (?, ?, ?)', ['a1', 'Ada@X.Y', 5], null, 0],
  ['get', 'insert into accounts (id, email, coins) values (?, ?, ?) returning *', ['a2', 'Bob@X.Y', 5], null, null, 0],
  ['get', 'update accounts set coins = ? where id = ? returning *', [7, 'a1'], 1, null, 0],
  ['run', 'delete from accounts where id = ?', ['a2'], 4, 0],
  ['run', 'delete from kept where id = 1', [], 0, 0],
];

test('whatever is said about a row of a real SQLite is true there, and no change goes without a word', async () => {
  const problems = [];
  let before = await everything();
  for (const [how, text, params, writes, reads, stored] of statements) {
    const from = receiver.events.length;
    app.prepare(text)[how](...params);
    const event = await until(() => receiver.events.slice(from).find((one) => one.t === 'sql'), text);
    const changes = await sqlCells(event, catalog), seen = changes.reads.filter((one) => one.cell.key), after = await everything();
    const equal = (is, should, what) => { if (is !== should) problems.push(`${text} ${JSON.stringify(event.params)}\n    ${what}: ${JSON.stringify(is)}, not ${JSON.stringify(should)}`); };
    const said = new Set(changes.writes.map(({ cell }) => nameOf(cell)));
    const unseen = [...new Set([...before.keys(), ...after.keys()])].filter((name) => String(before.get(name)) !== String(after.get(name)) && !said.has(name)
      && !changes.tableWrites.some(({ table, key, rows, columns }) => rows !== 0 && (!table || name.startsWith(`${table.table}.${key ? `${Object.values(key).join('+')}.` : ''}`)) && (!columns || columns.includes(name.split('.').at(-1)))));
    if (!text.startsWith('update users set id =')) equal(unseen.join(), '', 'changed, and nothing says so');
    before = after;
    for (const { cell, stored, how } of changes.writes) {
      const holds = textIn(after, cell);
      if (how === 'deleted') equal(holds, undefined, `${nameOf(cell)}, which is said to be deleted`);
      else if (holds === undefined) equal('no such row', '', nameOf(cell));
      else if (stored !== undefined) equal(stored, holds, nameOf(cell));
    }
    if (!/^delete/.test(text) && reads !== null) {
      for (const { cell, stored } of seen) equal(stored, textIn(after, cell), `${nameOf(cell)}, as it was read`);
      equal(seen.length, reads, 'the number of reads');
    }
    if (writes !== null) equal(changes.writes.length, writes, 'the number of writes');
    if (stored !== undefined) equal(changes.writes.filter((one) => one.stored !== undefined).length, stored, 'the number of writes that say what the table holds');
    equal(await sqlIsKnown(event, catalog), true, 'the catalog knows it');
  }
  assert.equal(problems.length, 0, `\n${problems.join('\n')}`);
});
