import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Database from 'better-sqlite3';
import { startApp, until } from './support/app.mjs';
import { startCollector } from './support/collector.mjs';
import { allowed } from './support/speed.mjs';

let folder, collector, app, files = 0;

before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'but-why-sqlite-'));
  collector = await startCollector({ after: () => {} });
  app = await startApp([process.execPath, 'test/fixtures/sqlite-steps.mjs'], { env: { BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token } });
});
after(async () => {
  await app?.stop();
  await collector?.stop();
  await rm(folder, { recursive: true, force: true, maxRetries: 5 });
});

/** Runs steps in the app, with a database `db` that stays open and `file`. */
async function run(text, file = null) {
  const response = await fetch(app.url, { method: 'POST', body: `const file = ${JSON.stringify(file)}, db = own[file]; ${text}` }), body = await response.text();
  assert.equal(response.status, 200, body);
  return JSON.parse(body);
}

/** An app with a database of its own, and the first catalog of it. */
async function open(sql, { file = path.join(folder, `${++files}.db`) } = {}) {
  const all = () => collector.events.filter((event) => event.t === 'catalog'), before = new Set(all().map(({ db }) => db));
  await run(`own[file] = new Database(file); own[file].exec(${JSON.stringify(sql)})`, file);
  const catalogs = () => all().filter(({ db }) => !before.has(db));
  const catalog = await until(() => catalogs()[0], 'the catalog');
  const read = async (table, key, column, schema = 'main') => {
    const { value, error } = await collector.ask({ do: 'read', db: catalog.db, cell: { schema, table, key, column } });
    return error ? { code: error.code, message: error.message } : value;
  };
  return { file, catalog, catalogs, read, run: (text) => run(text, file), db: catalog.db };
}
const columnsOf = ({ columns }, table) => columns.filter((column) => column.table === table);
const typesOf = (catalog, table) => Object.fromEntries(columnsOf(catalog, table).map(({ column, type, primaryKey, auto }) => [column, `${type}${primaryKey ? '*' : ''}${auto ? '+' : ''}`]));

test('tables: the kind of each column, the key, and which key SQLite numbers itself', async () => {
  const { catalog } = await open(`
    create table plain (id integer primary key, a int, b varchar(10), c text, d blob, e, f real, g numeric, h boolean, i datetime, j json, k "unsigned big int", l "CHARINT");
    create table old (id int primary key, a text);
    create table backwards (id integer primary key desc, a text);
    create table named (id text primary key, a text) without rowid;
    create table numbered (id integer primary key, a text) without rowid;
    create table pair (b text, a integer, c text, primary key (a, b));
    create table keyless (a text);
    create table letters (id text primary key collate nocase, a text collate nocase);
    create table blanks (id text primary key collate rtrim, a text unique);
    create table strict (id integer primary key, a any, b text) strict;`);
  assert.deepEqual(typesOf(catalog, 'plain'), { id: 'int8*+', a: 'any', b: 'text', c: 'text', d: 'blob', e: 'blob', f: 'any', g: 'any', h: 'any', i: 'any', j: 'any', k: 'any', l: 'any' });
  assert.deepEqual(typesOf(catalog, 'old'), { id: 'any*', a: 'text' });
  assert.deepEqual(typesOf(catalog, 'backwards'), { id: 'any*', a: 'text' });
  assert.deepEqual(typesOf(catalog, 'named'), { id: 'text*', a: 'text' });
  assert.deepEqual(typesOf(catalog, 'numbered'), { id: 'any*', a: 'text' });
  assert.deepEqual(typesOf(catalog, 'pair'), { b: 'text*', a: 'any*', c: 'text' });
  assert.deepEqual(typesOf(catalog, 'keyless'), { a: 'text' });
  assert.deepEqual(typesOf(catalog, 'letters'), { id: 'text*', a: 'text' });
  assert.deepEqual(typesOf(catalog, 'blanks'), { id: 'citext*', a: 'text' });
  assert.deepEqual(catalog.columns.filter(({ anyCase }) => anyCase).map(({ table, column }) => [table, column]), [['letters', 'id']]);
  assert.deepEqual([...new Set(catalog.columns.filter(({ onlyKey }) => !onlyKey).map(({ table }) => table))].sort(), ['blanks', 'keyless']);
  assert.deepEqual(typesOf(catalog, 'strict'), { id: 'int8*+', a: 'blob', b: 'text' });
  assert.deepEqual([catalog.dialect, catalog.searchPath, catalog.timeZone], ['sqlite', ['temp', 'main'], null]);
  assert.equal(new Set(catalog.columns.map(({ table, tableId }) => `${table} ${tableId}`)).size, new Set(catalog.columns.map(({ tableId }) => tableId)).size);
});

test('columns that are computed, views, and one view that is broken', async () => {
  const { catalog } = await open(`
    create table items (id integer primary key, qty int, price int, total int generated always as (qty * price), "the sum" int as (total + 1) stored, note text default 'a, b');
    create view cheap as select id, price from items; create table gone (a int); create view broken as select a from gone; drop table gone;`);
  assert.deepEqual(columnsOf(catalog, 'items').map(({ column, generated }) => [column, generated]),
    [['id', null], ['qty', null], ['price', null], ['total', ['qty', 'price']], ['the sum', ['total']], ['note', null]]);
  assert.deepEqual(columnsOf(catalog, 'cheap').map(({ column, view, primaryKey }) => [column, view, primaryKey]), [['id', true, false], ['price', true, false]]);
  assert.deepEqual(columnsOf(catalog, 'broken'), []);
});

test('triggers that change the row itself, and no others', async () => {
  const { catalog } = await open(`
    create table own (id integer primary key, a int); create table stops (id integer primary key); create table other (id integer primary key, a int); create table log (id integer primary key, text);
    create trigger t1 after update of a on own begin update own set a = new.a + 1 where id = new.id; end;
    create trigger t2 after insert on "own" when new.a > 1 begin insert into log (text) values ('update own set a'); delete from [own] where id = 1; end;
    create trigger t3 before delete on stops begin select raise(ignore); end;
    create trigger t4 after insert on other begin insert into log (text) values ('update other set a = 1'); /* update other */ end;`);
  const bits = (table) => columnsOf(catalog, table)[0].triggered;
  assert.deepEqual([bits('own'), bits('stops'), bits('other'), bits('log')], [20, 8, 0, 0]);
});

test('the value a cell holds now', async () => {
  const { read } = await open(`
    create table cells (id integer primary key, a int, b text, c blob, d real); insert into cells values (1, 5, 'Ada', x'00', 1.50), (2, null, '5', '5', 9007199254740993), (3, 9007199254740993, '', 5, 1e300);
    create table pair (a int, b text, n int, primary key (a, b)); insert into pair values (1, 'x', 10), (1, 'y', 20);
    create table loose (id primary key, n int); insert into loose values (5, 1), ('6', 2), (7, 3), ('7', 4);
    create table keyless (a int); insert into keyless values (1);`);
  assert.deepEqual([await read('cells', { id: '1' }, 'a'), await read('cells', { id: '1' }, 'b'), await read('cells', { id: '1' }, 'd')], ['5', 'Ada', '1.5']);
  assert.deepEqual([await read('cells', { id: '2' }, 'a'), await read('cells', { id: '3' }, 'a'), await read('cells', { id: '3' }, 'b')], [null, '9007199254740993', '']);
  assert.equal(await read('cells', { id: '9' }, 'a'), undefined);
  assert.match((await read('cells', { id: '1' }, 'c')).message, /binary/);
  assert.deepEqual([await read('pair', { a: '1', b: 'y' }, 'n'), await read('pair', { b: 'x', a: '1' }, 'n')], ['20', '10']);
  assert.equal((await read('pair', { a: '1' }, 'n')).code, '42703');
  assert.deepEqual([await read('loose', { id: '5' }, 'n'), await read('loose', { id: '6' }, 'n')], ['1', '2']);
  assert.match((await read('loose', { id: '7' }, 'n')).message, /More than one row/);
  assert.equal((await read('keyless', { a: '1' }, 'a')).code, '42703');
  assert.equal((await read('cells', { id: '1' }, 'nothing')).code, '42P01');
  assert.match((await read('nothing', { id: '1' }, 'a')).code, /^42/);
});

for (const mode of ['delete', 'wal']) test(`while the app is in a transaction (${mode}): what is saved, and the app never waits`, async () => {
  const { read, run: step, file } = await open(`pragma journal_mode = ${mode}; create table t (id integer primary key, n int); insert into t values (1, 50)`);
  await step("db.exec('begin immediate'); db.prepare('update t set n = 20').run()");
  assert.equal(await read('t', { id: '1' }, 'n'), '50');
  // With no patience of its own, the app gets an error as soon as it would have to wait for the tool. A time would only tell how slow the disk is.
  const written = step(`db.pragma('busy_timeout = 0'); for (let i = 0; i < 400; i++) { db.prepare('update t set n = n + 1').run();
    if (i % 20 === 19) db.exec('commit; begin'); if (i % 10 === 0) await new Promise((done) => setTimeout(done)); } db.exec('commit'); return 400`);
  const seen = await Promise.all(Array.from({ length: 30 }, () => read('t', { id: '1' }, 'n')));
  assert.equal(await written, 400);
  for (const value of seen) assert.ok(/^\d+$/.test(value) && (value === '50' || (Number(value) - 20) % 20 === 0), value);
  assert.equal(await read('t', { id: '1' }, 'n'), '420');
  await step('db.close(); delete own[file]');
  assert.equal(await read('t', { id: '1' }, 'n'), '420');
  await rename(file, `${file}.moved`);                       // Windows refuses it while anybody has the file open
});

test('while the app holds the whole file: an error after a moment, and a value when it is free again', async () => {
  const { read, run: step } = await open('create table t (id integer primary key, n int); insert into t values (1, 50)');
  await step("db.exec('begin exclusive')");
  const from = Date.now(), { code } = await read('t', { id: '1' }, 'n');
  assert.equal(code, 'SQLITE_BUSY');
  assert.ok(Date.now() - from < allowed(1_900));                      // the collector waits two seconds
  await step("db.exec('commit')");
  assert.equal(await read('t', { id: '1' }, 'n'), '50');
});

test('another file in the place of the old one is another database', async () => {
  const first = await open('create table t (id integer primary key, n int); insert into t values (1, 1)');
  await first.run('db.close()');
  await rm(first.file);
  await new Promise((done) => setTimeout(done, 50));
  const second = await open('create table t (id integer primary key, n int); insert into t values (1, 2)', { file: first.file });
  assert.notEqual(second.catalog.identity, first.catalog.identity);
  assert.equal(await second.read('t', { id: '1' }, 'n'), '2');
  // The same file by another way.
  assert.equal(await second.run("own.again = new Database(require('node:path').join(file, '..', '.', '..', file.split(/[\\\\/]/).at(-2), file.split(/[\\\\/]/).at(-1))); return own.again.prepare('select n + 0 as n from t').get().n"), 2);
  assert.equal((await until(() => collector.events.find(({ text }) => text === 'select n + 0 as n from t'), 'the query')).db, second.db);
});

test('the catalog follows the tables of the app', async () => {
  const { catalogs, run: step } = await open('create table t (id integer primary key)');
  await step("db.exec('alter table t add column more text'); db.prepare('create table later (id text primary key)').run()");
  await until(() => catalogs().some((catalog) => columnsOf(catalog, 't').length === 2 && columnsOf(catalog, 'later').length === 1), 'the new tables');
  assert.ok(catalogs().length <= 3);
});

test('a name with spaces around it and Turkish letters is the file without them', async () => {
  const name = 'ışık ğüş 1.db', { catalog, read } = await open('create table t (id integer primary key, n int); insert into t values (1, 5)', { file: ` ${path.join(folder, name)} ` });
  assert.equal(catalog.name, name);
  assert.equal(await read('t', { id: '1' }, 'n'), '5');
});

test('databases that are closed or deleted before anybody could ask: not a word in the terminal', async () => {
  const from = app.output.length, file = path.join(folder, 'short.db');
  await run(`for (const name of [':memory:', ':memory:', file, file]) {
    const short = new Database(name);
    short.exec('create table t (id integer primary key)');
    short.close();
    if (name === file) require('node:fs').rmSync(file);
  } await new Promise((done) => setTimeout(done, 500))`, file);
  assert.equal(app.output.slice(from).join(''), '');
});

test('attached files', async () => {
  const other = path.join(folder, 'other.db'), own = new Database(other);
  own.exec("create table t (id integer primary key, n int); insert into t values (1, 7); create table only (id integer primary key)");
  own.close();
  const { catalogs, read, run: step } = await open('create table t (id integer primary key, n int); insert into t values (1, 1)');
  await step(`db.prepare('attach ? as second').run(${JSON.stringify(other)}); db.prepare('select * from second.t').all()`);
  const catalog = await until(() => catalogs().find(({ searchPath }) => searchPath.includes('second')), 'the attached file');
  assert.deepEqual([catalog.searchPath, columnsOf(catalog, 'only').map(({ schema }) => schema)], [['temp', 'main', 'second'], ['second']]);
  assert.deepEqual([await read('t', { id: '1' }, 'n'), await read('t', { id: '1' }, 'n', 'second')], ['1', '7']);
});

test('a schema that the app has attached nowhere is like a table that is not there', async () => {
  const { read } = await open('create table t (id integer primary key, n int); insert into t values (1, 1)');
  assert.deepEqual(await read('t', { id: '1' }, 'n', 'nowhere'), { code: '42P01', message: 'no such table: nowhere' });
});

test('a database in memory: only through the app, and only while no transaction is open', async () => {
  const sql = 'create table t (id integer primary key, n int); insert into t values (1, 50); create temp table own (id integer primary key)', file = ':memory:';
  const { catalog, read, run: step } = await open(sql, { file });
  assert.deepEqual([typesOf(catalog, 't'), columnsOf(catalog, 'own')[0]?.schema], [{ id: 'int8*+', n: 'any' }, 'temp']);
  assert.equal(await read('t', { id: '1' }, 'n'), '50');
  const reported = collector.events.filter(({ t, db }) => t === 'sql' && db === catalog.db).length;
  assert.equal(reported, 1);
  await step("db.exec('begin'); db.prepare('update t set n = 20').run()");
  assert.equal((await read('t', { id: '1' }, 'n')).code, 'SQLITE_BUSY');
  await step("db.exec('rollback'); own.rows = db.prepare('select 1 union select 2').iterate(); own.rows.next()");
  assert.equal(await read('t', { id: '1' }, 'n'), '50');     // in the middle of a loop over rows
  assert.deepEqual(await step('return [...own.rows]'), [{ 1: 2 }]);
  const second = await open(sql, { file });
  assert.notEqual(second.catalog.identity, catalog.identity);
});

test('a query of the app that runs inside a question of the tool has only lines of the app', async () => {
  const file = path.join(folder, 'rate.cjs');
  await writeFile(file, `exports.addRate = (db, rates) => {
  const query = rates.prepare('select rate from rates').pluck();
  db.function('rate', { deterministic: true }, () => query.get());
};`);
  const { read, run: step } = await open('create table other (id integer primary key)', { file: ':memory:' });
  await step(`const rates = own.rates = new Database(':memory:'); rates.exec('create table rates (rate int); insert into rates values (3)');
    require(${JSON.stringify(file)}).addRate(db, rates); db.exec('create table items (id integer primary key, price int as (rate())); insert into items (id) values (1)')`);
  assert.equal(await read('items', { id: '1' }, 'price'), '3');
  // The one of `insert` belongs to the request that ran the step.
  const { stack } = await until(() => collector.events.find(({ t, text, requestId }) => t === 'sql' && text === 'select rate from rates' && !requestId), 'the query of the function');
  assert.deepEqual(stack.map(({ file, line }) => `${path.basename(file)}:${line}`), ['rate.cjs:3']);
});

test('the function that hears every statement of a database in memory hears nothing of the tool, so nothing can be shown', async () => {
  const from = app.output.length;
  const heard = await run(`own.heard = []; const db1 = own.loud = new Database(':memory:', { verbose: (text) => own.heard.push(text) });
    db1.exec('create table t (id integer primary key)'); await new Promise((done) => setTimeout(done, 500)); return own.heard`);
  assert.deepEqual(heard, ['create table t (id integer primary key)']);
  await until(() => app.output.slice(from).join('').includes('but-why:'), 'the line in the terminal');
});

test('nothing is left beside the file, and a file that only the tool reads can be copied over', async () => {
  const { file, read, run: step } = await open('create table t (id integer primary key, n int); insert into t values (1, 1)');
  await step('db.close()');
  assert.equal(await read('t', { id: '1' }, 'n'), '1');
  assert.deepEqual((await readdir(folder)).filter((name) => name.startsWith(path.basename(file))), [path.basename(file)]);
  await copyFile(file, `${file}.copy`);
});
