import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import Database from 'better-sqlite3';
import { cellIn, columnsIn, drive, driveLater } from '../dist/questions/sqlite.js';

let db;
before(() => {
  db = new Database(':memory:');
  db.exec(`create table items (id integer primary key, coins int, photo blob); insert into items values (1, 120, x'00');
    create table gone (a int); create view broken as select a from gone; create view cheap as select id, coins from items; drop table gone;`);
});
after(() => db?.close());

/** What came of the same steps at once and later, and what was asked each time. */
async function bothWays(begin) {
  const asked = [[], []], rowsOf = (sql, params) => db.prepare(sql).raw().safeIntegers().all(...params);
  const outcomeOf = ({ code, message }) => ({ code, message });
  let now;
  try {
    now = drive(begin(), (sql, ...params) => {
      asked[0].push([sql, params]);
      return rowsOf(sql, params);
    });
  } catch (error) {
    now = outcomeOf(error);
  }
  const later = await driveLater(begin(), async (sql, params) => {
    asked[1].push([sql, params]);
    await new Promise((done) => setImmediate(done));
    return rowsOf(sql, params);
  }).catch(outcomeOf);
  assert.deepEqual(asked[1], asked[0], 'the same questions in the same order');
  assert.deepEqual(later, now);
  return { result: now, asked: asked[0].length };
}

test('the steps of a question get the same answers at once and later, and catch the error of a question themselves', async () => {
  const { result, asked } = await bothWays(function* () {
    const [[first]] = yield { sql: 'select coins from items where id = ?', params: [1] };
    let second;
    try {
      second = yield { sql: 'select coins from missing', params: [] };
    } catch (error) {
      second = error.message;
    }
    const [[third]] = yield { sql: 'select count(*) from items', params: [] };
    return [first, second, third];
  });
  assert.deepEqual([result, asked], [[120n, 'no such table: missing', 1n], 3]);
});

test('an error that the steps do not catch is the end of them, at once and later', async () => {
  const { result, asked } = await bothWays(function* () {
    yield { sql: 'select coins from missing', params: [] };
    yield { sql: 'select coins from items', params: [] };
  });
  assert.deepEqual([result, asked], [{ code: 'SQLITE_ERROR', message: 'no such table: missing' }, 1]);
});

test('the columns that a star leaves out are marked', async () => {
  db.exec('create virtual table notes using fts5(title, body)');
  const { result: tables } = await bothWays(() => columnsIn('main', 'shop'));
  db.exec('drop table notes');
  const notes = tables.find(([{ table }]) => table === 'notes');
  assert.deepEqual(notes.map(({ column, hidden }) => [column, hidden]), [['title', undefined], ['body', undefined], ['notes', true], ['rank', true]]);
  assert.ok(tables.flat().every(({ table, hidden }) => table === 'notes' || hidden === undefined));
});

test('the columns of a schema and the value of a cell, at once and later', async () => {
  const { result: tables } = await bothWays(() => columnsIn('main', 'shop'));
  assert.deepEqual(tables.map((columns) => columns.map(({ schema, table, column }) => `${schema}.${table}.${column}`)),
    [['shop.items.id', 'shop.items.coins', 'shop.items.photo'], ['shop.cheap.id', 'shop.cheap.coins']], 'a broken view does not cost the others');
  const read = async (key, column) => (await bothWays(() => cellIn('main', { schema: 'shop', table: 'items', key, column }))).result;
  assert.deepEqual([await read({ id: '1' }, 'coins'), await read({ id: '2' }, 'coins')], ['120', undefined]);
  assert.deepEqual([(await read({ id: '1' }, 'nothing')).code, (await read({ coins: '120' }, 'id')).code], ['42P01', '42703']);
  assert.match((await read({ id: '1' }, 'photo')).message, /binary/);
});

test('a column that is declared decimal or numeric is said to be one: SQLite keeps a float there', () => {
  const kept = new Database(':memory:');
  kept.exec('create table prices (id integer primary key, price decimal, total NUMERIC(10, 2), rate DEC(5), share real, name text, note)');
  const [[...columns]] = drive(columnsIn('main', 'main'), (sql, ...params) => kept.prepare(sql).raw().safeIntegers().all(...params));
  kept.close();
  assert.deepEqual(columns.filter(({ decimal }) => decimal).map(({ column }) => column), ['price', 'total', 'rate']);
});
