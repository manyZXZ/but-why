import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { withSources } from '../dist/collector/select-list.js';
import { isSecretWord } from '../dist/collector/cells.js';
import { readOther, secretNames } from '../dist/collector/sql-other.js';
import { catalogWith, columnsIn, drive } from '../dist/questions/sqlite.js';
import { marked } from './support/catalog.mjs';
import { noMysql, startMysql } from './support/mysql.mjs';
import { allowed } from './support/speed.mjs';

const TABLES = { products: ['id', 'name', 'price', 'stock'], users: ['id', 'name', 'coins'] };
const catalogOf = (dialect, tables = TABLES) => ({ db: 'local', dialect, identity: 'shop', name: 'shop', searchPath: dialect === 'sqlite' ? ['temp', 'main'] : ['main'], timeZone: null,
  columns: Object.entries(tables).flatMap(([table, columns], at) => columns.map((column, i) =>
    ({ tableId: at + 1, schema: 'main', table, columnId: i + 1, column, type: 'any', primaryKey: column === 'id', modifier: -1, generated: null, view: false, triggered: 0, ...(column === 'id' && { auto: true }) }))) });
const CATALOGS = { sqlite: catalogOf('sqlite'), mysql: catalogOf('mysql') };

const eventOf = (dialect, text, names, more) => ({ t: 'sql', via: null, db: 'local', tx: null, dialect, text, params: [], unread: true, truncated: false, rowCount: 1, error: null, requestId: 'r1', site: null, at: 1,
  fields: names.map((name) => ({ name, codeName: null, tableId: 0, columnId: 0 })), rows: [names.map(() => 1)], ...more });
const textOf = ({ from }) => (from ? `${from.schema === 'main' ? '' : `${from.schema}.`}${from.table}.${from.column}` : '-');
/** The source of each column, `blind` when one of them stays undecided, and `stale` when a newer catalog could help. */
function told(dialect, text, names, { catalog = CATALOGS[dialect], ...more } = {}) {
  const { event, isStale } = withSources(eventOf(dialect, text, names, more), readOther(text, [], dialect), catalog);
  return [...event.fields.map(textOf), ...(event.blind ? ['blind'] : []), ...(isStale ? ['stale'] : [])].join(' ');
}

/** A line: the text, the names in the result, the sources. */
function check(dialects, title, lines) {
  for (const dialect of dialects) test(`${dialect}: ${title}`, () => {
    for (const [text, names, expected, more] of lines) assert.equal(told(dialect, text, names.split(',').filter(Boolean), more), expected, text);
  });
}
const both = (title, lines) => check(['sqlite', 'mysql'], title, lines);
const PRODUCT = 'products.id products.name products.price products.stock', USER = 'users.id users.name users.coins';

both('a name, with another one for the result, and with its table', [
  ['select stock as s from products p', 's', 'products.stock'],
  ['select p.stock s, p.price "the price", main.products.id from products p, products', 's,the price,id', 'products.stock products.price products.id'],
  ['select products.id from products', 'id', 'products.id'],
  ['select `products`.`id` from `products`', 'id', 'products.id'],
  ['select main.products.id, main.users.coins from main.products join users on 1', 'id,coins', 'products.id users.coins'],
  ['select STOCK, P.Name from PRODUCTS p;', 'STOCK,name', 'products.stock products.name'],
  ['select (stock), ((p.price)) cost from products p', 'stock,cost', 'products.stock products.price'],
  ['select distinct stock from products', 'stock', 'products.stock'],
  ['select distinct (stock) from products', 'stock', 'products.stock'],
  ['select stock, coins from products join users on users.id = products.id', 'stock,coins', 'products.stock users.coins'],
  ['(select stock from products)', 'stock', 'products.stock'],
  ['with w as (select id from users) select stock from products where id in (select id from w)', 'stock', 'products.stock'],
]);

both('the star stands for the columns of the catalog in their order', [
  ['select * from products', 'id,name,price,stock', PRODUCT],
  ['select p.*, u.coins from products p join users u on u.id = p.id', 'id,name,price,stock,coins', `${PRODUCT} users.coins`],
  ['select * from users, products', 'id,name,coins,id,name,price,stock', `${USER} ${PRODUCT}`],
  ['select u.*, count(*) from products p join users u on 1 group by u.id', 'id,name,coins,count(*)', `${USER} -`],
  ['select p.* from products p join users u using (id)', 'id,name,price,stock', PRODUCT],
  ['select p.* from products p, (select 1 x) t', 'id,name,price,stock', PRODUCT],
  ['select * from products', 'id,title,price,stock', '- - - - blind stale'],
  ['select * from products', 'id,name,price,stock,colour', '- - - - - blind stale'],
  ['select *, 1 as one from products', 'id,name,price,one', '- - - - blind stale'],
  ['select * from products', 'id,name,price', PRODUCT.split(' ').slice(0, 3).join(' '), { catalog: { ...catalogOf('sqlite'), columns: catalogOf('sqlite').columns.map((one) => (one.column === 'stock' ? { ...one, hidden: true } : one)) } }],
]);

both('what is computed has no source, and that is no reason to doubt the others', [
  ['select count(*) as n, price * 2 from products', 'n,price * 2', '- -'],
  ['select (select coins from users limit 1) c', 'c', '-'],
  ['select stock, lower(name), coalesce(price, 0) price, cast(stock as char) stock, case when stock then price end price, null, 5 id, ? id, \'a\' name, -stock, not stock, stock is null, stock + 1 s from products',
    'stock,a,price,stock,price,null,id,id,name,b,c,d,s', `products.stock${' -'.repeat(12)}`],
  ['select stock collate nocase from products', 'stock collate nocase', '-'],
  ['select exists (select 1 from users) id, max(id) id from products', 'id,id', '- -'],
  ['select 1 as id union all select count(*) from users', 'id', '-'],
]);

both('undecided: nobody can say which column it is, and no newer catalog would', [
  ['select * from products join users using (id)', 'id,name,price,stock,name,coins', '- - - - - - blind'],
  ['select * from products natural join users', 'id,name,price,stock,coins', '- - - - - blind'],
  ['select id, stock from products join users using (id)', 'id,stock', '- products.stock blind'],
  ['select * from (select id from products) t', 'id', '- blind'],
  ['select t.id from (select id from products) t', 'id', '- blind'],
  ['select stock, p.price, count(*) from products p, (select 1 x) t', 'stock,price,count(*)', '- products.price - blind'],
  ['with w as (select id from products) select id from w', 'id', '- blind'],
  ['with products as (select id from users) select products.id, id from products', 'id,id', '- - blind'],
  ['select id from products union select id from users', 'id', '- blind'],
  ['select id from products; select id from users', 'id', '- blind'],
  ['select 1; select id from products', 'id', '- blind'],
  ['drop table if exists old; select id from products', 'id', '- blind'],
  ['select id from (products', 'id', '- blind'],
  ['select id from products', 'id', '- blind', { ownPath: true }],
  ['select main.products.id, products.stock from main.products', 'id,stock', 'products.id products.stock', { ownPath: true }],
]);

both('a name in front that a query has too, beside a table', [
  ['with products as (select id, coins as stock from users) select products.id, products.stock from products left join main.products using (id, stock)', 'id,stock', '- - blind'],
  ['select p.stock from (select coins as stock from users) p join products p using (stock)', 'stock', '- blind'],
  ['select p.stock from products p natural join (select coins as stock from users) p', 'stock', '- blind'],
  ['select p.*, u.id from (select coins as c from users) p, products p, users u', 'c,id,name,price,stock,id', '- - - - - - blind'],
  ['select u.coins, p.stock from (select coins as stock from users) p join products p using (stock) join users u on 1', 'coins,stock', 'users.coins - blind'],
]);

both('undecided until a newer catalog comes', [
  ['select colour, stock from products', 'colour,stock', '- products.stock blind stale'],
  ['select id from other.products', 'id', '- blind stale'],
  ['select stock, p.price from products p join parcels on 1', 'stock,price', '- products.price blind stale'],
  ['select name from products join users', 'name', '- blind stale'],        // the database takes this only when one of them has lost its `name`
]);

both('what reads no table', [
  ['select 1', '1', '-'],
  ['select current_user, current_user as id', 'current_user,id', '- -'],
  ['explain select id from products', 'id', '-'],
  ['select id from products', '', ''],
  ['select id from products', 'id', '-', { error: { code: null, message: 'no' } }],
]);

check(['sqlite'], 'its own ways', [
  ['select "products"."id", [stock], "price" as \'p\' from "products"', 'id,stock,p', 'products.id products.stock products.price'],
  ['select id, "mug" from products', 'id,"mug"', 'products.id - blind stale'],                      // it takes this for a text
  ['select id, "stock" from products', 'id,"stock"', '- - blind stale'],                            // as this one, since the column is gone
  ['select rowid, oid as o from products', 'id,o', 'products.id products.id'],
  ['select rowid from days', 'rowid', '- blind', { catalog: catalogOf('sqlite', { days: ['date'] }) }],
  ['select rowid, oid, date from days', 'rowid,rowid,date', '- - days.date blind', { catalog: catalogOf('sqlite', { days: ['date'] }) }],
  ['select rowid, p.stock from products p, (select 1 x) t', 'id,stock', '- products.stock blind'],
  ['select row r, any a, some s, binary b, interval i from seats', 'r,a,s,b,i', 'seats.row seats.any seats.some seats.binary seats.interval', { catalog: catalogOf('sqlite', { seats: ['row', 'any', 'some', 'binary', 'interval'] }) }],
  ['select stock as "s [stamp]", price "p[int]", id from products', 's,p,id', 'products.stock products.price products.id'],                 // Python takes the type off a name
  // Only A to Z are the same letters to it in capitals. With other ones the name is a text.
  ['select id, "ürün" as x, "ÜRÜN" as y, "Ürün" as z, "üRüN" as q from "Ürün"', 'id,x,y,z,q', 'Ürün.id - - Ürün.Ürün - blind stale', { catalog: catalogOf('sqlite', { Ürün: ['id', 'Ürün'] }) }],
  ['select ŞEHir from "Ürün"', 'ŞEHIR', 'Ürün.ŞEHIR', { catalog: catalogOf('sqlite', { Ürün: ['id', 'ŞEHIR'] }) }],
  ['select id from "ürün"', 'id', '- blind stale', { catalog: catalogOf('sqlite', { Ürün: ['id'] }) }],
  ['select stock isnull, stock notnull from products', 'stock isnull,stock notnull', '- -'],
  ['select date \'day\' from days', 'day', 'days.date', { catalog: catalogOf('sqlite', { days: ['date'] }) }],
  ['select name from sqlite_master', 'name', '- blind'],
  ['pragma table_info(products)', 'cid,name', '- -'],
  ['values (1, 2)', 'column1,column2', '- -'],
  ['select * from stocked s join users on 1', 'id,stock,id,name,coins', `- - ${USER} blind`, { catalog: marked(catalogOf('sqlite', { stocked: ['id', 'stock'], ...TABLES }), 'stocked', 'view') }],       // it sees through a view, we do not
  ['update products set stock = 1 returning id, stock', 'id,stock', 'products.id products.stock'],
  ['update or replace products set stock = 1 returning id', 'id', 'products.id'],
  ['update products set stock = coins from users where users.id = 1 returning *, products.price as p, stock + 1', 'id,name,price,stock,p,stock + 1', `${PRODUCT} products.price -`],
  ['insert into products (name) values (?) on conflict do update set stock = 1 returning id', 'id', 'products.id'],
  ['insert or ignore into products (name) select name from users returning id, name', 'id,name', 'products.id products.name'],
  ['delete from products where id = 1 returning *', 'id,name,price,stock', PRODUCT],
]);

check(['mysql'], 'its own ways', [
  ['select `Stock` from `products`', 'Stock', 'products.stock'],
  ['select sql_calc_found_rows distinct stock \'s\' from products', 's', 'products.stock'],
  ['select date \'2026-01-01\', _latin1 \'a\', binary date from days', '2026-01-01,a,date', '- - -', { catalog: catalogOf('mysql', { days: ['date', 'binary', '_latin1'] }) }],
  ['select current_user, utc_date d, (utc_time) as t, utc_timestamp as w, name from products', 'current_user,d,t,w,name', '- - - - products.name'],
  ['select `utc_date` as d, a.utc_time from audit a', 'd,utc_time', 'audit.utc_date audit.utc_time', { catalog: catalogOf('mysql', { audit: ['utc_date', 'utc_time'] }) }],
  ['table products', 'id,name,price,stock', PRODUCT],
  ['show tables', 'Tables_in_shop', '-'],
  ['call report()', 'id', '- blind'],
  ['select table_name from information_schema.tables', 'table_name', '- blind'],
  ['insert into products (name) values (?) returning id', 'id', 'products.id'],                     // MariaDB
  ['select * from seen', 'id,stock', 'seen.id seen.stock', { catalog: marked(catalogOf('mysql', { seen: ['id', 'stock'] }), 'seen', 'view') }],
]);

test('4,000 names of four tables with 4,000 columns take no time', () => {
  const columns = (table) => Array.from({ length: 4000 }, (_, i) => `${table}_Column${i}`), catalog = catalogOf('sqlite', Object.fromEntries(['a', 'b', 'c', 'd'].map((table) => [table, columns(table)])));
  const names = columns('c'), text = `select ${names.join(', ').toLowerCase()} from a, b, c, d`, event = eventOf('sqlite', text, names), query = readOther(text, [], 'sqlite');
  const start = performance.now(), { event: read } = withSources(event, query, catalog), time = performance.now() - start;
  assert.ok(read.fields.every(({ from }, i) => from.table === 'c' && from.column === names[i]));
  assert.ok(time < allowed(200), `${time} ms`);
});

test('the names of secrets are found as fast in queries inside of queries', () => {
  const text = `select ${'(select '.repeat(190)}${Array.from({ length: 3000 }, (_, i) => `c${i}`).join(', ')}, password note${' from t)'.repeat(190)} from t`;
  for (const dialect of ['sqlite', 'mysql']) {
    const times = [1, 2, 3].map(() => { const start = performance.now(); assert.ok(secretNames(eventOf(dialect, text, []), isSecretWord).has('note')); return performance.now() - start; });
    assert.ok(Math.min(...times) < allowed(200), `${dialect}: ${Math.min(...times)} ms`);
  }
});

test('Postgres names the columns itself, so nothing is read there', () => {
  const event = eventOf(undefined, 'select id from products', ['id']), query = { statements: [{ verb: 'select', tables: new Map(), only: null, sources: [], equalities: [] }], inWith: [] };
  const { event: read, isStale } = withSources(event, query, CATALOGS.sqlite);
  assert.deepEqual([read.fields, read.blind, isStale], [event.fields, true, false]);
});

test('the event that came stays as it was', () => {
  const event = eventOf('sqlite', 'select id from products', ['id']), before = structuredClone(event);
  const { event: read } = withSources(event, readOther(event.text, [], 'sqlite'), CATALOGS.sqlite);
  assert.deepEqual([event, read], [before, { ...before, fields: [{ ...before.fields[0], from: { schema: 'main', table: 'products', column: 'id' } }] }]);
});

const LISTS = ['*', 'id', 'a.id', 'b.*', 'a.*, b.id', 'b.id, a.id', 'name', 'a.name as id, b.name as n', 'stock, coins', 'coins as stock', 'stock coins', '(stock)', '(a.stock) s', 'distinct stock', 'rowid', 'a.rowid, b.oid', 'stock + 1, stock', 'max(stock), a.id', 'count(*), *', 'cast(stock as text) stock',
  'case when stock then a.id end id', '(select coins from users) as coins, stock', 'stock collate nocase as stock', 'stock isnull', 'a.id, title', 'total', 'a.total, b.total', 'half', 'k', 'v, k', 'main.a.id', 'main.products.id', 'products.id, users.id'];
const PLACES = ['products a', 'products as a join users as b on b.id = a.id', 'users b, products a', 'products a join users b using (id)', 'products a natural join users b', 'products a left join users b on 1', 'products a right join users b on a.id = b.id + 1',
  'products a full join users b using (id)', 'products a, products b', 'products a join products b using (id)', '(products a join users b on 1)', 'products a join (users b join texty on 1) on 1', 'texty', 'texty b join products a on 1', 'products join users on 1', 'main.products, other.products', 'other.products a', 'other.products a, products b',
  '(select * from products) a', '(select id, coins as stock from users) a join products b on 1', 'seen a', 'seen a join products b on 1', 'products a join seen b on 1', 'notes a', 'temp.notes a, main.notes b', 'main.notes b', 'made a', 'made a join products b on 1', 'found a', 'found a, products b', 'products a, json_each(\'[1]\') b', 'strict a', 'products a cross join users b'];
const WHOLE = ['select id from products union select id from users', 'select id, stock from products union all select stock, id from products', 'with w as (select stock as id from products) select id from w', 'with products as (select coins as id from users) select id from products',
  'with w(id) as (select stock from products) select w.id, a.id from w, products a', 'select * from products where id in (select id from users) order by stock limit 1', 'with products as (select id, coins as stock from users) select products.id, products.stock from products left join main.products using (id, stock)', 'select p.stock from (select coins as stock from users) p join products p using (stock)',
  'select p.id, p.stock from (select id, coins as stock from users) p natural left join products p', 'values (1, 2)', 'pragma table_info(products)', 'select name from sqlite_master',
  'update products set stock = 9 returning *', 'update products as a set stock = 9 returning products.id, stock + 1, (price)', 'update products set stock = coins from users where users.id = products.id returning stock, id', 'insert into products (name) values (\'x\') returning id, name as n, *',
  'insert into products (id) select 99 returning products.id', 'delete from products where id = 1 returning stock, id', 'replace into texty values (\'k1\', 2) returning v, k', 'update other.products set id = 5 returning id, colour', 'delete from seen returning id', 'update made set id = 4 returning half, id'];

/** A real database with its real catalog. Each table says something else of the same names. */
function sqliteShop() {
  const db = new Database(':memory:');
  db.exec(`attach ':memory:' as other;
    create table products (id integer primary key, name text, price, stock); create table users (id integer primary key, name text, coins); create table texty (k text primary key, v) without rowid;
    create table other.products (colour, id integer, stock); create table notes (id, body); create temp table notes (body, id, total); create table made (id integer primary key, half as (id / 2), total as (id + 1) stored); create table strict (stock int, id int) strict;
    create view seen as select stock as id, name as title, price * 2 as total, id as stock from main.products; create virtual table found using fts5(title, name);
    create trigger gone instead of delete on seen begin select 1; end;
    insert into products values (1, 'p', 2, 3); insert into users values (1, 'u', 4); insert into texty values ('k1', 1);`);
  const ask = (sql, ...params) => db.prepare(sql).raw().safeIntegers().all(...params), schemas = ['main', 'other', 'temp'];
  return { db, catalog: { db: 'local', ...catalogWith('shop', 'shop', schemas.filter((one) => one !== 'temp'), schemas.flatMap((schema) => drive(columnsIn(schema, schema), ask))) } };
}

test('SQLite itself never names another column', (t) => {
  const { db, catalog } = sqliteShop(), silent = new Set();
  let named = 0, taken = 0;
  for (const text of [...PLACES.flatMap((place) => LISTS.map((list) => `select ${list} from ${place}`)), ...WHOLE]) {
    let columns;
    try {
      columns = db.prepare(text).columns();
    } catch {
      continue;                                              // most lists do not go with every place
    }
    taken++;
    const { event } = withSources(eventOf('sqlite', text, columns.map(({ name }) => name)), readOther(text, [], 'sqlite'), catalog);
    for (const [i, { from }] of event.fields.entries()) {
      const { database, table, column } = columns[i];
      if (from) assert.deepEqual(from, { schema: database, table, column }, `${text}: column ${i + 1}`);
      if (from) named++;
      else if (column) silent.add(text);
      if (!from && column && !/\(select coins/.test(text)) assert.equal(event.blind, true, `${text}: column ${i + 1} is not told`);
    }
  }
  t.diagnostic(`${taken} statements, ${named} columns named, ${silent.size} statements with a column that only SQLite names`);
  assert.ok(taken > 500 && named > 700, `${taken} statements, ${named} columns`);
  // It looks into queries, views, functions and both sides of USING, and tells two tables with one name apart. We leave those alone.
  for (const text of silent) assert.match(text, /\(select|with |union|using|natural|seen|found|json_each|rowid|oid|sqlite_master|main\.products, other\.products|as a set .* returning products\./, text);
});

test('MySQL itself never names another column', { skip: noMysql }, async (t) => {
  const { sql, stop } = await startMysql();
  try {
    for (const text of ['create table products (id int primary key, name varchar(9), price int, stock int)', 'create table users (id int primary key, name varchar(9), coins int)', 'create table days (`date` date, `binary` int, name varchar(9), id int)',
      'create view seen as select id as stock, stock as id from products', 'create table twin_a (id int, name varchar(9))', 'create table twin_b (id int, name varchar(9))']) await sql(text);
    const [rows] = await sql(`select table_name t, column_name c, ordinal_position p from information_schema.columns where table_schema = 'shop' order by 1, 3`);
    const names = [...new Set(rows.map(({ t: table }) => table))];
    const catalog = { ...catalogOf('mysql'), searchPath: ['shop'], columns: rows.map(({ t: table, c: column, p: position }) => ({ tableId: names.indexOf(table) + 1, schema: 'shop', table, columnId: position, column, type: 'any', primaryKey: false, modifier: -1, generated: null, view: table === 'seen', triggered: 0 })) };
    const lists = ['*', 'a.*', 'b.*, a.id', 'id', '(a.id)', 'a.id x', "a.id 'x'", 'shop.a.id', 'name, 1', 'stock', 'stock as id', 'binary a.name', 'max(a.id) id', "date '2026-01-01'", 'date', 'distinct a.id', 'sql_no_cache a.id', 'sql_no_cache', '-a.id id', 'a.id collate utf8mb4_bin', 'case a.id when 1 then 2 end id', 'A.ID'];
    const places = ['products a', 'twin_a a join twin_b b on 1', 'twin_a a right join twin_b b on a.id = b.id', 'twin_a a left join twin_b b on 1', 'twin_a a join twin_b b using (id)', 'twin_a a natural join twin_b b', 'twin_a a right join twin_b b using (id)', 'twin_a a straight_join twin_b b', 'twin_a a right join (twin_b b join users c on 1) on 1',
      'days a', 'days a right join users b on 1', 'seen a', 'seen a join products b on 1', '(select * from products) a', 'products a, lateral (select a.id as stock) b', 'shop.products a', 'products a, users b'];
    let taken = 0, named = 0;
    const silent = new Set();
    for (const text of [...places.flatMap((place) => lists.map((list) => `select ${list} from ${place}`)), 'table products', 'select id from products union select id from users', 'with w as (select stock as id from products) select id from w', 'select shop.products.id, products.stock from products']) {
      const fields = await sql(text).then(([, found]) => found, () => null);
      if (!fields) continue;
      taken++;
      const { event } = withSources(eventOf('mysql', text, fields.map(({ name }) => name)), readOther(text, [], 'mysql'), catalog);
      for (const [i, { from }] of event.fields.entries()) {
        const { orgTable, orgName } = fields[i];
        // Behind DISTINCT it names the table behind a view, but the column of the view.
        if (from && !(from.table === 'seen' && /distinct/.test(text))) assert.deepEqual([from.table, from.column], [orgTable, orgName], `${text}: column ${i + 1}`);
        if (from) named++;
        else if (orgTable) silent.add(text);
      }
    }
    t.diagnostic(`${taken} statements, ${named} columns named, ${silent.size} statements with a column that only MySQL names`);
    assert.ok(taken > 100 && named > 150, `${taken} statements, ${named} columns`);
  } finally {
    await stop();
  }
});
