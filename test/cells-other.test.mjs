import test from 'node:test';
import assert from 'node:assert/strict';
import { sqlCells, sqlIsKnown } from '../dist/collector/cells.js';
import { marked, triggered } from './support/catalog.mjs';
import { otherCatalog } from './support/truth.mjs';
import { allowed } from './support/speed.mjs';

const ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const mysql = otherCatalog('mysql', { 'users+': 'id varchar(36)*~, name text~, coins int4, active bool, updated_at timestamp(3)^', items: 'id int4*!, name text~, n int4', 'members+': 'team_id int4*, user_id int4*, role text~',
  kinds: 'id int4*, kind enum~, code varchar(3)~, day date', wide: 'id int8*, big int8, note text~, price float8, at timestamp' });
const sqlite = marked(otherCatalog('sqlite', { 'users+': 'id text*, name text, coins int8, active int8', items: 'id int8*!, name text, n int8, twice int8=n', logs: 'note text', codes: 'id text*, n int8', loose: 'id int8*!, whole any, plain blob, ö int8, Ö int8', everything: 'n int8' }), 'everything', 'view');

/** The event of a statement that worked. `columns`: 'users.coins, count' in result order, a name without a table is computed. */
function eventOf(dialect, text, params, { columns = '', rows = [], count = rows.length, ...more } = {}) {
  const schema = dialect === 'mysql' ? 'shop' : 'main', fields = columns.split(', ').filter(Boolean).map((source) => {
    const [table, column] = source.split('.');
    return { name: column ?? table, codeName: null, tableId: 0, columnId: 0, ...(column && { from: { schema, table, column } }) };
  });
  return { t: 'sql', via: null, db: 'local', tx: null, dialect, text, params, fields, rows, truncated: false, rowCount: count, error: null, requestId: 'r1', site: null, at: 7, ...more };
}

const keyText = (key) => key && Object.values(key).join('+');
/** What is said, in short: `users.u1.coins = 20`, `? 20` when the value is known but not what the column holds, `+ 5`, `…` for a computed one. Then the rows and columns that may have changed. */
function told({ writes, reads, tableWrites }) {
  const valueOf = ({ stored, value, added, how }) => (how === 'deleted' ? 'deleted' : added !== undefined ? `+ ${added}` : stored !== undefined ? stored : value !== undefined ? `? ${value}` : '…');
  return { writes: writes.map((write) => `${write.cell.table}.${keyText(write.cell.key)}.${write.cell.column} ${valueOf(write)}`), reads: reads.map(({ cell, stored }) => `${cell.table}.${keyText(cell.key)}.${cell.column} ${stored}`),
    tables: tableWrites.map(({ table, key, columns, rows, how }) => `${how} ${table?.table ?? '?'}${key ? `.${keyText(key)}` : ''} ${columns ?? '*'} ${rows ?? '?'}`) };
}

/** A line: the text, its parameters, more of the event, and what is to be said. What is left out has to be empty. */
function check(dialect, from, lines) {
  for (const [text, params, more, expected] of lines) {
    test(`${dialect}: ${text} ${JSON.stringify(params)}${more.count === undefined ? '' : `, ${more.count} rows`}`, async () => {
      const event = eventOf(dialect, text, params, more);
      assert.deepEqual(told(await sqlCells(event, more.catalog ?? from)), { writes: [], reads: [], tables: [], ...expected });
    });
  }
}

check('mysql', mysql, [
  // Names in any letters
  ['UPDATE `Members` SET ROLE = ? WHERE Team_Id = ? AND `USER_ID` = ?', ['admin', 1, 2], { count: 1 }, { writes: ['members.1+2.role admin'] }],
  ['update SHOP.items as I set i.N = I.n - ? where I.ID = ?', [2, 5], { count: 1 }, { writes: ['items.5.n + -2'] }],
  ['update other.items set n = 1 where id = 5', [], { count: 1 }, { tables: ['change ? n 1'] }],
  // Texts that are equal in any letters
  ['update users set coins = 5 where id = ?', ['u1'], { count: 1 }, { tables: ['change users coins,updated_at 1'] }],
  ['update users set coins = 5 where id = ?', [ID], { count: 1 }, { writes: [`users.${ID}.coins 5`], tables: [`change users.${ID} updated_at ?`] }],
  ['update users set coins = 5, updated_at = ? where id = ?', ['2026-12-28 10:00:00.5', ID], { count: 1 }, { writes: [`users.${ID}.coins 5`, `users.${ID}.updated_at 2026-12-28 10:00:00.500`] }],
  // MySQL moves it into the time zone of the session
  ["update users set coins = 5, updated_at = '2026-12-28 10:00:00+05:00' where id = ?", [ID], { count: 1 }, { writes: [`users.${ID}.coins 5`, `users.${ID}.updated_at ? 2026-12-28 10:00:00+05:00`] }],
  ['select coins from users where id = ?', ['u1'], { columns: 'users.coins', rows: [[5]] }, { reads: ['users.null.coins 5'] }],
  ['select id, coins from users where id = ?', ['u1'], { columns: 'users.id, users.coins', rows: [['U1', 5]] }, { reads: ['users.U1.id U1', 'users.U1.coins 5'] }],
  // A number finds '5', '05' and '5a'
  ['update users set coins = 5 where id = 5', [], { count: 1 }, { tables: ['change users coins,updated_at 1'] }],
  // New numbers
  ['insert into items (name, n) values (?, ?), (?, ?)', ['Mug', 1, 'Cup', 2], { count: 2, newId: '7' }, { writes: ['items.7.id 7', 'items.7.name Mug', 'items.7.n 1', 'items.8.id 8', 'items.8.name Cup', 'items.8.n 2'] }],
  ['insert into items values (0, ?, 1), (null, ?, 2), (default, ?, 3)', ['Mug', 'Cup', 'Hat'], { count: 3, newId: '7' }, { writes: ['items.7.id 7', 'items.7.name Mug', 'items.7.n 1', 'items.8.id 8', 'items.8.name Cup', 'items.8.n 2', 'items.9.id 9', 'items.9.name Hat', 'items.9.n 3'] }],
  ['insert into items (id, n) values (3, 1)', [], { count: 1, newId: '3' }, { writes: ['items.3.id 3', 'items.3.name …', 'items.3.n 1'] }],
  ['insert into items (name) select name from items where id = 1', [], { count: 1, newId: '7' }, { writes: ['items.7.id 7', 'items.7.name …', 'items.7.n …'] }],
  ['insert ignore into items (id, n) values (1, 1), (9, 2)', [], { count: 1, newId: '9' }, { tables: ['insert items id,name,n 1'] }],
  // The numbers of the driver for a row that met another one: 1 is new or the same, 2 is changed, 0 is the same
  ['insert into items (id, n) values (3, 1) on duplicate key update n = n + 1', [], { count: 2 }, { writes: ['items.3.n + 1'] }],
  ['insert into items (id, n) values (3, 1) on duplicate key update n = values(n)', [], { count: 1 }, { writes: ['items.3.n 1'], tables: ['change items.3 id,name ?'] }],
  ['insert into items (id, n) values (3, 1) on duplicate key update n = values(n)', [], { count: 0 }, { tables: ['change items id,name,n 0'] }],
  ['insert into items (name) values (?) as new on duplicate key update id = last_insert_id(items.id), n = new.n', ['Mug'], { count: 2, newId: '4' }, { writes: ['items.4.n …'] }],
  ['insert into members values (1, 2, ?) on duplicate key update role = ?', ['admin', 'guest'], { count: 2 }, { tables: ['change members role 1'] }],
  // REPLACE takes the old row away, and with it every column that is not in the text
  ['replace into items (id, n) values (3, 1)', [], { count: 2, newId: '3' }, { writes: ['items.3.id 3', 'items.3.name …', 'items.3.n 1'] }],
  ['replace into members values (1, 2, ?)', ['admin'], { count: 2 }, { writes: ['members.1+2.team_id 1', 'members.1+2.user_id 2', 'members.1+2.role admin'], tables: ['delete members * ?'] }],
  // Several tables
  ['update items i join members m on m.user_id = i.id set i.n = 1, m.role = ? where i.id = 3', ['guest'], { count: 2 }, { tables: ['change items.3 n ?', 'change members role ?'] }],
  ['delete i, m from items i join members m on m.user_id = i.id where i.id = 3', [], { count: 2 }, { tables: ['delete items.3 * ?', 'delete members * ?'] }],
  // What the column makes of it
  ['update kinds set code = ?, kind = 2, day = ? where id = 1', [12, '2026-12-28'], { count: 1 }, { writes: ['kinds.1.code 12', 'kinds.1.kind ? 2', 'kinds.1.day 2026-12-28'] }],
  ['update users set active = 1 where id = ?', [ID], { count: 1, catalog: marked(mysql, 'users', 'onUpdate', false) }, { writes: [`users.${ID}.active true`] }],
  // A UUID in capitals finds the one in small letters
  ['update users set coins = 5 where id = ?', [ID.toUpperCase()], { count: 1 }, { tables: ['change users coins,updated_at 1'] }],
  // JavaScript shows 2 ** 60 as 1152921504606847000. A prepared statement sends the number itself, and MySQL writes one from 1e15 on with an exponent into a text
  ['update wide set big = ?, note = ?, price = ? where id = 1', [2 ** 60, 1e15, 2 ** 60], { count: 1 }, { writes: ['wide.1.big ? 1152921504606847000', 'wide.1.note ? 1000000000000000', 'wide.1.price 1152921504606847000'] }],
  ['update wide set price = 1 where id = ?', [2 ** 60], { count: 1 }, { tables: ['change wide price 1'] }],
  ['update wide set big = 1152921504606847000, note = 1e15 where id = 9007199254740993', [], { count: 1 }, { writes: ['wide.9007199254740993.big 1152921504606847000', 'wide.9007199254740993.note ? 1e15'] }],
  // MySQL writes a constant into a text in a way of its own
  ...[['.5', '0.5'], ['-.5', '-0.5'], ['5.', '5'], ['00.50', '0.50'], ['-0.0', '0.0'], ['1.50', '1.50'], ['007', '7'], ['0', '0'], ['-0', '0'], ['12345678901234567890', '12345678901234567890']]
    .map(([number, text]) => [`update wide set note = ${number} where id = 1`, [], { count: 1 }, { writes: [`wide.1.note ${text}`] }]),
  // It moves a time with an offset into the time zone of the session. A date of the app comes with one too, and goes without it
  ['update wide set at = ? where id = 1', ['2026-12-28 10:00:00+05:00'], { count: 1 }, { writes: ['wide.1.at ? 2026-12-28 10:00:00+05:00'] }],
  ['update wide set at = ? where id = 1', ['2026-12-28T10:00:00.000+03:00'], { count: 1 }, { writes: ['wide.1.at 2026-12-28 10:00:00.000'] }],
  ['truncate table items', [], { count: 0 }, { tables: ['change items * ?'] }],
  ['call pay(1)', [], { count: 0 }, { tables: ['change ? * ?'] }],
  ['select n from items where id = 1 union select user_id from members', [], { columns: 'n', rows: [[1]] }, {}],
  // One of several sets of values that have changed as many rows in all. A row that was there counts twice, and a number finds more than one text: one set can make up for another
  ['insert into items (id, n) values (?, ?)', [3, 1], { count: null, even: true }, { writes: ['items.3.id 3', 'items.3.name …', 'items.3.n 1'] }],
  ['insert ignore into items (id, n) values (?, ?)', [3, 1], { count: null, even: true }, { writes: ['items.3.id 3', 'items.3.name …', 'items.3.n 1'] }],
  ['insert into items (id, n) values (?, ?) on duplicate key update n = values(n)', [3, 1], { count: null, even: true }, { tables: ['change items id,name,n ?'] }],
  ['replace into items (id, n) values (?, ?)', [3, 1], { count: null, even: true }, { tables: ['change items * ?'] }],
  ['update users set coins = 5 where id = ?', [ID], { count: null, even: true }, { tables: [`change users.${ID} coins,updated_at ?`] }],
]);

check('sqlite', sqlite, [
  ['UPDATE [Items] SET "N" = `n` + 1 WHERE ROWID = ?', [3], { count: 1 }, { writes: ['items.3.n + 1', 'items.3.twice …'] }],
  ['update items set n = 1 where main.items.oid = 3', [], { count: 1 }, { writes: ['items.3.n 1', 'items.3.twice …'] }],
  ['update codes set n = 1 where rowid = 3', [], { count: 1 }, { tables: ['change codes n 1'] }],
  ['update users set coins = :coins where id = :id', [5, 'u1'], { count: 1, names: ['coins', 'id'] }, { writes: ['users.u1.coins 5'] }],
  ['update users set name = ? where id = ?', [5, 'u1'], { count: 1 }, { writes: ['users.u1.name ? 5'] }],
  ['update users set coins = 1 where id = ?', [5], { count: 1 }, { tables: ['change users coins 1'] }],
  // better-sqlite3 hands over the number itself, and JavaScript shows 2 ** 60 as 1152921504606847000
  ['update loose set whole = ?, plain = ? where id = 1', [2 ** 60, 2 ** 60], { count: 1 }, { writes: ['loose.1.whole ? 1152921504606847000', 'loose.1.plain ? 1152921504606847000'] }],
  ['update loose set whole = 1 where id = ?', [2 ** 60], { count: 1 }, { tables: ['change loose whole 1'] }],
  ['update loose set whole = 1152921504606847000, plain = .5 where id = 9007199254740993', [], { count: 1 }, { writes: ['loose.9007199254740993.whole 1152921504606847000', 'loose.9007199254740993.plain 0.5'] }],
  // A text that looks like a number becomes one, and one like this is too large or too small for any
  ['update loose set whole = ?, plain = ? where id = 1', ['12e4567', '12e4567'], { count: 1 }, { writes: ['loose.1.whole ? 12e4567', 'loose.1.plain 12e4567'] }],
  ['update loose set whole = ? where id = 1', ['1e-400'], { count: 1 }, { writes: ['loose.1.whole ? 1e-400'] }],
  // Only letters from A to Z are the same in any case
  ['update loose set "Ö" = 5 where id = 1', [], { count: 1 }, { writes: ['loose.1.Ö 5'] }],
  // get() of better-sqlite3 gives one row and no count
  ['update users set coins = 5 where id = ? returning coins', ['u1'], { columns: 'users.coins', rows: [[5]], count: null }, { writes: ['users.u1.coins 5'], reads: ['users.u1.coins 5'] }],
  ['update users set coins = 5 returning coins', [], { columns: 'users.coins', rows: [[5]], count: null }, { reads: ['users.null.coins 5'], tables: ['change users coins ?'] }],
  // New numbers
  ['insert into items (name) values (?)', ['Mug'], { count: 1, newId: '7' }, { writes: ['items.7.id 7', 'items.7.name Mug', 'items.7.n …', 'items.7.twice …'] }],
  ['insert into items values (null, ?, 2)', ['Mug'], { count: 1, newId: '7' }, { writes: ['items.7.id 7', 'items.7.name Mug', 'items.7.n 2', 'items.7.twice …'] }],
  ['insert into items (rowid, n) values (3, 1)', [], { count: 1 }, { writes: ['items.3.id 3', 'items.3.name …', 'items.3.n 1', 'items.3.twice …'] }],
  ['insert into items default values', [], { count: 1, newId: '7' }, { writes: ['items.7.id 7', 'items.7.name …', 'items.7.n …', 'items.7.twice …'] }],
  // Conflicts
  ['insert into items (id, n) values (3, 1) on conflict (rowid) do update set n = excluded.n', [], { count: 1 }, { writes: ['items.3.n 1', 'items.3.twice …'], tables: ['change items.3 id,name ?'] }],
  ['insert into users (id, coins) values (?, 1) on conflict (name) do update set coins = 1', ['u1'], { count: 1 }, { tables: ['change users coins 1', 'change users id,name,active ?'] }],
  ['insert or replace into items (id, n) values (3, 1)', [], { count: 1 }, { writes: ['items.3.id 3', 'items.3.name …', 'items.3.n 1', 'items.3.twice …'] }],
  ['insert or replace into users (id, coins) values (?, 1)', ['u1'], { count: 1 }, { writes: ['users.u1.id u1', 'users.u1.name …', 'users.u1.coins 1', 'users.u1.active …'], tables: ['delete users * ?'] }],
  // One half of a UNION gives its names to the rows of both
  ['select id, n from items where id = 3 union all select id, coins from users', [], { columns: 'items.id, items.n', rows: [[3, 1]] }, {}],
  ['select id, n from items where id = 3', [], { columns: 'items.id, items.n', rows: [[3, 1]] }, { reads: ['items.3.id 3', 'items.3.n 1'] }],
  ['select n from everything where id = 3', [], { columns: 'items.n', rows: [[1]] }, {}],
  // A trigger comes after the answer
  ['update users set name = ? where id = ? returning name', ['Ada', 'u1'], { columns: 'users.name', rows: [['Ada']], catalog: triggered(sqlite, 'users', 'update') },
    { writes: ['users.u1.name ? Ada'], reads: ['users.u1.name Ada'], tables: ['change users.u1 id,coins,active ?'] }],
  // What a trigger of a view does is not counted
  ['insert into everything values (1)', [], { count: 0 }, { tables: ['change ? * ?'] }],
  ['pragma foreign_keys = on', [], { count: 0 }, {}],
  ['begin immediate', [], { count: null }, {}],
  // One of several sets of values that have changed as many rows in all: one each, if none can change more
  ['update users set coins = ? where id = ?', [5, 'u1'], { count: null }, { tables: ['change users.u1 coins ?'] }],
  ['update users set coins = ? where id = ?', [5, 'u1'], { count: null, even: true }, { writes: ['users.u1.coins 5'] }],
  ['update users set coins = ? where name = ?', [5, 'Ada'], { count: null, even: true }, { tables: ['change users coins ?'] }],
  ['update users set coins = ? where id > ?', [5, 'u1'], { count: null, even: true }, { tables: ['change users coins ?'] }],
  ['delete from items where id = ?', [3], { count: null, even: true }, { writes: ['items.3.id deleted', 'items.3.name deleted', 'items.3.n deleted', 'items.3.twice deleted'] }],
  ['delete from items where n = ?', [3], { count: null, even: true }, { tables: ['delete items * ?'] }],
  ['insert into codes values (?, ?)', ['a', 1], { count: null, even: true }, { writes: ['codes.a.id a', 'codes.a.n 1'] }],
  ['insert into codes values (?, ?)', ['a', 1], { count: null }, { tables: ['insert codes id,n ?'] }],
  ['insert into codes values (?, 1), (?, 2)', ['a', 'b'], { count: null, even: true }, { tables: ['insert codes id,n ?'] }],
  ['insert into codes select id, ? from items where n = ?', [1, 2], { count: null, even: true }, { tables: ['insert codes id,n ?'] }],
  ['insert into codes values (?, ?) on conflict (id) do update set n = excluded.n', ['a', 1], { count: null, even: true }, { writes: ['codes.a.n 1'], tables: ['change codes.a id ?'] }],
  ['update everything set id = 1 where id = ?', [2], { count: null, even: true }, { tables: ['change ? * ?'] }],
  // A key of SQLite can be NULL in many rows, which only IS finds: a set with NULL can make up for one that finds nothing
  ['update codes set n = ? where id is ?', [5, 'a'], { count: null, even: true }, { tables: ['change codes.a n ?'] }],
  ['update codes set n = ? where id is not distinct from ?', [5, 'a'], { count: null, even: true }, { tables: ['change codes.a n ?'] }],
  ['update codes set n = ? where id is ?', [5, 'a'], { count: 1 }, { writes: ['codes.a.n 5'] }],
  ['delete from members where team_id = ? and user_id is ?', ['t1', 'u1'], { count: null, even: true, catalog: otherCatalog('sqlite', { members: 'team_id text*, user_id text*, role text' }) },
    { tables: ['delete members.t1+u1 * ?'] }],
]);

test('whether 0 rows are no surprise, with 1 and 0 for yes and no', async () => {
  const isFine = async (text) => (await sqlCells(eventOf('sqlite', text, ['u1'], { count: 0 }), sqlite)).tableWrites.map(({ zeroIsFine }) => zeroIsFine);
  assert.deepEqual(await isFine('update users set active = 0 where id = ? and active = 1'), [true]);
  assert.deepEqual(await isFine('update users set active = 5 where id = ? and active = 1'), [false]);
  assert.deepEqual(await isFine('update users set active = 0 where id = ?'), [false]);
});

test('a table that the catalog does not have yet', async () => {
  const known = (dialect, text, from) => sqlIsKnown(eventOf(dialect, text, []), from);
  assert.equal(await known('mysql', 'update ITEMS set n = 1', mysql), true);
  assert.equal(await known('mysql', 'update things set n = 1', mysql), false);
  assert.equal(await known('sqlite', 'delete from [Items]', sqlite), true);
});

test('a long constant in the text takes no time', async () => {
  const long = 40_000, constants = [`${'1'.repeat(long)}x`, `${'e'.repeat(long)}\n1`, `1.${'1'.repeat(long)}x`, `${' '.repeat(long)}x`, `${'1e'.repeat(long)}\n`];
  for (const constant of constants) for (const [dialect, table, column, from] of [['sqlite', 'loose', 'whole', sqlite], ['mysql', 'wide', 'price', mysql], ['mysql', 'wide', 'big', mysql], ['mysql', 'wide', 'at', mysql]]) {
    const start = performance.now();
    await sqlCells(eventOf(dialect, `update ${table} set ${column} = '${constant}' where id = 1`, [], { count: 1 }), from);
    assert.ok(performance.now() - start < allowed(300), `${dialect} ${column}: ${(performance.now() - start).toFixed()} ms for ${JSON.stringify(constant.slice(0, 5))}`);
  }
});
