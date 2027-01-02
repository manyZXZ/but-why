// A process that only runs the questions about its databases, as one of another language: the real collector asks it about real databases.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import pg from 'pg';
import { RemoteDatabases } from '../dist/collector/remote.js';
import { startCollector } from '../dist/collector/server.js';
import { storedText } from '../dist/collector/stored.js';
import { cellIn as cellOf, drive, fileOf } from '../dist/questions/sqlite.js';
import { noWay } from '../dist/questions/types.js';
import { startApp, until } from './support/app.mjs';
import { startPostgres } from './support/postgres.mjs';
import { postgresAt, sqliteAt, startRemote } from './support/remote.mjs';
import { allowed } from './support/speed.mjs';

let folder, postgres, count = 0;
before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'but-why-remote-'));
  postgres = await startPostgres();
});
after(async () => {
  await postgres?.stop();
  await rm(folder, { recursive: true, force: true, maxRetries: 5 });
});

const PRODUCTS = ['create table products (id integer primary key, stock int)', 'insert into products values (7, 142)'];
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function start(t, options) {
  const collector = await startCollector(options);
  t.after(() => collector.close());
  return collector;
}

/** A database with one product. `told`: what a process says about it. `ask`: how the process runs a question there. `fields`: of the query that reads the product. */
const shops = {
  async SQLite(t) {
    const file = path.join(folder, `${++count}.db`), own = new Database(file), db = `python ${file}`;
    t.after(() => own.close());
    for (const text of PRODUCTS) own.exec(text);
    return { file, own, db, told: { t: 'database', db, dialect: 'sqlite', file }, ask: sqliteAt(file), sql: async (text) => { own.exec(text); }, dialect: { dialect: 'sqlite' }, mark: '?',
      fields: ['id', 'stock'].map((name) => ({ name, codeName: null, tableId: 0, columnId: 0, from: { schema: 'main', table: 'products', column: name } })) };
  },
  async Postgres(t) {
    const name = `shop${++count}`, url = postgres.url.replace(/\w+$/, name), db = `python ${name}`;
    await postgres.sql(`create database ${name}`);
    const own = new pg.Client(url);
    await own.connect();
    t.after(() => own.end());
    for (const text of PRODUCTS) await own.query(text);
    const { fields } = await own.query('select id, stock from products');
    return { db, told: { t: 'database', db }, ask: postgresAt(url), sql: (text) => own.query(text), dialect: {}, mark: '$1',
      fields: fields.map(({ name, tableID, columnID }) => ({ name, codeName: null, tableId: tableID, columnId: columnID })) };
  },
};

/** What the app did: POST /buy made 142 of the stock, and then GET /shop has read it. */
function story({ db, mark, fields, dialect }) {
  const query = { t: 'sql', via: null, db, tx: null, ...dialect, params: [7], fields: [], rows: [], truncated: false, rowCount: 1, error: null };
  return [
    { t: 'request', id: 'r1', method: 'POST', path: '/buy', at: 1 },
    { ...query, text: `update products set stock = 142 where id = ${mark}`, requestId: 'r1', site: { file: 'shop/views.py', line: 31 }, at: 2 },
    { t: 'response', id: 'r1', status: 200, at: 3 },
    { t: 'request', id: 'r2', method: 'GET', path: '/shop', at: 4 },
    { ...query, text: `select id, stock from products where id = ${mark}`, fields, rows: [[7, 142]], requestId: 'r2', site: { file: 'shop/views.py', line: 12 }, at: 5 },
    { t: 'response', id: 'r2', status: 200, at: 6 },
  ];
}

/** The cell that GET /shop has read, as soon as the collector has the catalog. */
const cellIn = ({ store }) => until(() => store.reads(['r2']).find(({ cell }) => cell.column === 'stock')?.cell, 'the cell, which needs the catalog');
const columnsIn = ({ store }, { db }) => store.known(db).at(-1).catalog.columns.map(({ column }) => column);

for (const [kind, open] of Object.entries(shops)) {
  test(`a process that only runs questions gets a full card: ${kind}`, async (t) => {
    const collector = await start(t), shop = await open(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
    await app.listen();
    assert.equal(await app.tell(shop.told, ...story(shop)), 200);
    const cell = await cellIn(collector);
    const answer = await fetch(`${collector.url}/api/card`, { method: 'POST', headers: { authorization: `Bearer ${collector.token}` }, body: JSON.stringify({ requestIds: ['r2'], shown: { text: '142' }, lang: 'en' }) });
    const { read, writes, now } = await answer.json();
    assert.deepEqual([read.cell, read.site, writes.map(({ value, site }) => [value, site]), now], [cell, { file: 'shop/views.py', line: 12 }, [[142, { file: 'shop/views.py', line: 31 }]], { stored: '142' }]);
    assert.deepEqual([cell.table, cell.key, cell.column], ['products', { id: '7' }, 'stock']);
    assert.deepEqual(await collector.readNow(cell), { stored: '142' });
    await shop.sql('update products set stock = null');
    assert.deepEqual(await collector.readNow(cell), { stored: null });
    await shop.sql('delete from products');
    assert.deepEqual(await collector.readNow(cell), { gone: true });
  });

  test(`a new column is known after DDL: ${kind}`, async (t) => {
    const collector = await start(t), shop = await open(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
    await app.listen();
    await app.tell(shop.told, ...story(shop));
    const cell = await cellIn(collector);
    assert.deepEqual(columnsIn(collector, cell), ['id', 'stock']);
    await shop.sql('alter table products add column color text');
    await shop.sql("update products set color = 'red'");
    await app.tell(shop.told);
    await until(() => columnsIn(collector, cell).includes('color'), 'the new column');
    assert.deepEqual(await collector.readNow({ ...cell, column: 'color' }), { stored: 'red' });
  });
}

test('a question waits for the process that is still connecting', async (t) => {
  const collector = await start(t), shop = await shops.SQLite(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
  await app.tell(shop.told, ...story(shop));
  await pause(300);
  await app.listen();
  assert.deepEqual(await collector.readNow(await cellIn(collector)), { stored: '142' });
});

test('a question waits for the process that is still connecting, also when another one of its command is there', async (t) => {
  const collector = await start(t), shop = await shops.SQLite(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
  await startRemote(t, collector, {}, { run: app.run }).listen();
  await app.tell(shop.told, ...story(shop));
  await pause(300);
  await app.listen();
  assert.deepEqual(await collector.readNow(await cellIn(collector)), { stored: '142' });
});

test('Node and another process see one database', async (t) => {
  const collector = await start(t), shop = await shops.SQLite(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
  const node = await startApp([process.execPath, 'test/fixtures/sqlite-steps.mjs'], { env: { BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token } });
  t.after(() => node.stop());
  const response = await fetch(node.url, { method: 'POST', body: `own.db = new Database(${JSON.stringify(shop.file)}); return own.db.prepare('update products set stock = 143 where id = 7').run().changes` });
  assert.equal(await response.text(), '1');
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  const cell = await cellIn(collector), names = await until(() => {
    const known = collector.store.known(cell.db);
    return known.length === 2 && known;
  }, 'the catalog of both');
  assert.deepEqual(names.map(({ db }) => db === shop.db).sort(), [false, true]);
  assert.equal(names[0].catalog, names[1].catalog, 'the history keeps two that are equal once');
  assert.deepEqual(collector.store.writes(cell).map(({ stored }) => stored), ['143', '142'], 'one history of the cell');
});

test('the events that came with a database are answered before the process has answered any question, and are read once it has', async (t) => {
  const collector = await start(t), shop = await shops.SQLite(t);
  let answer;
  const mayAnswer = new Promise((resolve) => { answer = resolve; }), app = startRemote(t, collector, { [shop.db]: async (...question) => mayAnswer.then(() => shop.ask(...question)) });
  await app.listen();
  assert.equal(await app.tell(shop.told, ...story(shop)), 200);
  assert.equal(await app.tell({ t: 'request', id: 'r3', method: 'GET', path: '/next', at: 7 }), 200);
  assert.equal(collector.store.request('r3').path, '/next', 'the next batch does not wait either');
  await until(() => app.asked.length, 'the first question');
  assert.deepEqual([app.answered, collector.store.reads(['r2'])], [0, []]);
  answer();
  assert.deepEqual(await collector.readNow(await cellIn(collector)), { stored: '142' });
});

test('a query on a column that the catalog lacks: the collector asks for a newer one itself, and the events that come with the query do not wait for it', async (t) => {
  const collector = await start(t), shop = await shops.SQLite(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  const cell = { ...await cellIn(collector), column: 'color' }, [, write] = story(shop);
  await shop.sql('alter table products add column color text');
  assert.equal(await app.tell({ ...write, text: "update products set color = 'red' where id = ?", at: 7 }), 200);
  await until(() => collector.store.writes(cell).length, 'the write, which needs the new catalog');
  assert.deepEqual(collector.store.writes(cell).map(({ stored }) => stored), ['red']);
});

test('a catalog that could not be read is tried again: the card has its source, and the process has told of its database once', async (t) => {
  const collector = await start(t, { wait: 50 }), shop = await shops.SQLite(t);
  let errors = 2;
  const app = startRemote(t, collector, { [shop.db]: (...question) => {
    if (errors-- > 0) throw Object.assign(new Error('unable to open database file'), { code: 'SQLITE_CANTOPEN' });
    return shop.ask(...question);
  } });
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  assert.deepEqual(await collector.readNow(await cellIn(collector)), { stored: '142' });
});

test('a process stands at a breakpoint longer than a question waits: it is asked again, and nobody hears the old question any more', async (t) => {
  const collector = await start(t, { wait: 50 }), shop = await shops.SQLite(t);
  let stands = true;
  const app = startRemote(t, collector, { [shop.db]: (...question) => (stands ? new Promise(() => {}) : shop.ask(...question)) });
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  await until(() => app.asked.length, 'the first question');
  stands = false;
  const cell = await cellIn(collector), asked = app.asked.length;
  const next = startRemote(t, collector, { [shop.db]: shop.ask }, { run: app.run });
  await next.listen();
  assert.deepEqual(await collector.readNow(cell), { stored: '142' });
  assert.deepEqual(next.asked, app.asked.slice(asked), 'only what the card has asked now');
});

test('the tables change while the catalog is being read: one more is read after it, however often that was told', async (t) => {
  const collector = await start(t), shop = await shops.Postgres(t), gates = [];
  let open = 0, most = 0;
  const app = startRemote(t, collector, { [shop.db]: async (...question) => {
    most = Math.max(most, ++open);
    const rows = await shop.ask(...question);
    await new Promise((resolve) => { gates.push(resolve); });
    open--;
    return rows;
  } });
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  await until(() => gates.length === 1, 'the first catalog');
  for (const name of ['color', 'size', 'weight']) {
    await shop.sql(`alter table products add column ${name} text`);
    await app.tell(shop.told);
  }
  gates[0]();
  const cell = await cellIn(collector);
  assert.deepEqual(columnsIn(collector, cell), ['id', 'stock'], 'it was read before the tables changed');
  await until(() => gates.length === 2, 'the second catalog');
  gates[1]();
  await until(() => columnsIn(collector, cell).length === 5, 'the new columns');
  assert.deepEqual([app.asked.length, most], [2, 1]);
});

test('a cell of SQLite: the same answers as a process of Node gives, also for what JSON has no room for', async (t) => {
  const collector = await start(t), shop = await shops.SQLite(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
  await shop.sql(`create table cells (id primary key, v); insert into cells values (1, 9007199254740993), ('2', x'00'), (9007199254740993, 1e300), (1.5, 2.0), (-4, 1.25), (6, ''), (7, 'a'), ('7', 'b'), (100000000000000000000, 8)`);
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  const { db } = await cellIn(collector), type = 'blob', outcomes = {};
  for (const id of ['1', '2', '9007199254740993', '1.5', '-4', '6', '7', '8', '100000000000000000000']) {
    const cell = { db, schema: 'main', table: 'cells', key: { id }, column: 'v' };
    const inNode = (() => {
      try {
        const value = drive(cellOf('main', cell), (sql, ...params) => shop.own.prepare(sql).raw().safeIntegers().all(...params));
        return value === undefined ? { gone: true } : { stored: storedText(value, type) };
      } catch ({ message }) {
        return { error: message };
      }
    })();
    outcomes[id] = await collector.readNow(cell);
    assert.deepEqual(outcomes[id], inNode, id);
  }
  assert.deepEqual(['1', '2', '9007199254740993', '7', '8', '100000000000000000000'].map((id) => outcomes[id]),
    [{ stored: '9007199254740993' }, { error: 'This cell holds binary data' }, { stored: '1e+300' }, { error: 'More than one row has this key' }, { gone: true }, { stored: '8' }]);
});

test('somebody else writes into the file of SQLite: a card waits a moment for it, but not for ever', async (t) => {
  const collector = await start(t), shop = await shops.SQLite(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  const cell = await cellIn(collector), asked = app.asked.length;
  await shop.sql('begin exclusive');
  assert.deepEqual(await collector.readNow(cell), { error: 'database is locked' });
  assert.equal(app.asked.length - asked, 6);
  const now = collector.readNow(cell);
  await pause(300);
  await shop.sql('commit');
  assert.deepEqual(await now, { stored: '142' });
});

test('why a value could not be read: what the database says, and a new catalog when a table is gone', async (t) => {
  const collector = await start(t), shop = await shops.Postgres(t);
  let answer;
  const app = startRemote(t, collector, { [shop.db]: (...question) => answer ?? shop.ask(...question) });
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  const cell = await cellIn(collector);
  assert.deepEqual(await collector.readNow({ ...cell, key: {} }), { error: 'The row of this cell is not known' });
  answer = [[{ omitted: true }]];
  assert.deepEqual(await collector.readNow(cell), { error: 'not readable' });
  answer = undefined;
  await shop.sql('drop table products');
  assert.deepEqual(await collector.readNow(cell), { error: 'relation "public.products" does not exist' });
  await until(() => !columnsIn(collector, cell).length, 'the new catalog');
});

test('the process is gone: the card says so at once, as of one of Node', async (t) => {
  const collector = await start(t), shop = await shops.SQLite(t), databases = { [shop.db]: shop.ask }, app = startRemote(t, collector, databases);
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  const cell = await cellIn(collector);
  app.leave();
  await until(() => !collector.store.known(cell.db).length, 'the end of the process');
  const begin = performance.now();
  assert.deepEqual(await collector.readNow(cell), { error: 'not connected' });
  assert.ok(performance.now() - begin < allowed(1_000));

  const next = startRemote(t, collector, databases, { run: app.run });                    // the app starts again
  await next.tell(shop.told);
  await next.listen();
  await until(() => collector.store.known(cell.db).length, 'its catalog');
  assert.deepEqual(await collector.readNow(cell), { stored: '142' });
});

test('another file has taken the place of the one that was read, or the cell is in a file that only Node has attached: no value of a wrong one', async (t) => {
  const collector = await start(t), shop = await shops.SQLite(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  const cell = await cellIn(collector);
  assert.deepEqual(await collector.readNow({ ...cell, schema: 'archive' }), { error: 'no such table: archive.products' });
  shop.own.close();
  await rename(shop.file, `${shop.file}.old`);
  await copyFile(`${shop.file}.old`, shop.file);
  assert.deepEqual(await collector.readNow(cell), { error: 'Another file has taken the place of the one that the app has open' });
  await app.tell(shop.told);
  const { id } = fileOf(shop.file);
  await until(() => collector.store.known(id).length, 'the catalog of the new file');
  assert.deepEqual(await collector.readNow({ ...cell, db: id }), { stored: '142' });
});

const REPLACED = { error: 'Another file has taken the place of the one that the app has open' };
/** Somebody deletes the file and makes it again. Nobody has watched how its product came there. */
async function replace(shop, stock, more = '') {
  shop.own.close();
  const next = new Database(`${shop.file}.new`);
  next.exec(`create table products (id integer primary key, stock int${more}); insert into products (id, stock) values (7, ${stock})`);
  next.close();
  await rename(shop.file, `${shop.file}.old`);
  await rename(`${shop.file}.new`, shop.file);
}
/** GET /shop once more, as request `id`. */
const shopAgain = (shop, id, at) => story(shop).slice(3).map((event) => ({ ...event, ...(event.t === 'sql' ? { requestId: id } : { id }), at: at + event.at }));
async function cardOf(collector, id) {
  const answer = await fetch(`${collector.url}/api/card`, { method: 'POST', headers: { authorization: `Bearer ${collector.token}` }, body: JSON.stringify({ requestIds: [id], shown: { text: '142' }, lang: 'en' }) });
  return answer.json();
}

test('the file is replaced while the question about a cell is on its way: no value of the new one', async (t) => {
  const collector = await start(t), shop = await shops.SQLite(t);
  let before = async () => {};
  const app = startRemote(t, collector, { [shop.db]: async (sql, params) => {
    if (/limit 2/.test(sql)) await before();
    return shop.ask(sql, params);
  } });
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  const cell = await cellIn(collector);
  before = () => replace(shop, 999);
  assert.deepEqual(await collector.readNow(cell), REPLACED);
  await rm(shop.file);
  assert.deepEqual(await collector.readNow(cell), { error: 'The file of the database is gone' });
});

test('the file is replaced while a card still waits for another name of it: the cell of the old file gets no value of the new one', async (t) => {
  const collector = await start(t), shop = await shops.SQLite(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  const cell = await cellIn(collector);
  let goOn, stands = null;
  const second = startRemote(t, collector, { [shop.db]: async (...question) => {
    await stands;
    return shop.ask(...question);
  } });
  await second.listen();
  await second.tell(shop.told, ...shopAgain(shop, 'x1', 10));
  await until(() => collector.store.known(cell.db).length === 2, 'both names');
  stands = new Promise((resolve) => { goOn = resolve; });
  const asked = second.asked.length, now = collector.readNow(cell);
  await until(() => second.asked.length > asked, 'the question to the newest name');
  await replace(shop, 999);
  await app.tell(shop.told);
  await until(() => collector.store.known(fileOf(shop.file).id).length, 'the catalog of the new file');
  await pause(1_500);                                        // until the other name was asked too
  goOn();
  assert.deepEqual(await now, REPLACED);
});

test('the file is replaced while its catalog is being read: what came belongs to neither, and it is read again at once', async (t) => {
  const shop = await shops.SQLite(t), old = fileOf(shop.file).id, { ask } = shop;
  let isFirst = true, gate;
  const { remote, catalogs } = withoutCollector({ ...shop, ask(...question) {
    const rows = ask(...question);
    if (isFirst) gate = replace(shop, 142, ', color text');
    isFirst = false;
    return rows;
  } }, { ms: () => 200, wait: 60_000 });
  remote.told(shop.told, 'run', 'p1');
  await gate;
  await until(() => catalogs.length, 'the catalog', 5_000);
  const { catalog: { identity, columns } } = catalogs[0];
  assert.notEqual(identity, old);
  assert.deepEqual([identity, columns.map(({ column }) => column)], [fileOf(shop.file).id, ['id', 'stock', 'color']]);
});

for (const [what, told] of Object.entries({ 'the process tells of its database again': true, 'nobody but the collector notices it': false })) {
  test(`the file is replaced, and the next page load is about the new one: a write into the old one is not its source. ${what}`, async (t) => {
    const collector = await start(t), shop = await shops.SQLite(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
    await app.listen();
    await app.tell(shop.told, ...story(shop));
    const old = await cellIn(collector);
    await replace(shop, 142);
    await app.tell(...(told ? [shop.told] : []), ...shopAgain(shop, 'r3', 10));
    const { read, writes, now } = await cardOf(collector, 'r3');
    assert.deepEqual([read.cell, writes, now], [{ ...old, db: fileOf(shop.file).id }, [], { stored: '142' }]);
    assert.notEqual(read.cell.db, old.db);
    assert.deepEqual(collector.store.writes(old).map(({ stored }) => stored), ['142'], 'the history of the old file');

    const [request, write, response] = story(shop);
    await app.tell({ ...request, id: 'r4', at: 20 }, { ...write, requestId: 'r4', at: 21 }, { ...response, id: 'r4', at: 22 }, ...shopAgain(shop, 'r5', 30));
    assert.deepEqual((await cardOf(collector, 'r5')).writes.map(({ value, requestId }) => [value, requestId]), [[142, 'r4']]);
  });
}

test('the file is replaced before its first catalog was read: what came until then is given up, and nothing waits for it', async (t) => {
  const collector = await start(t, { wait: 60_000 }), shop = await shops.SQLite(t);
  let works = false;
  const app = startRemote(t, collector, { [shop.db]: (...question) => {
    if (!works) throw new Error('no');
    return shop.ask(...question);
  } });
  const [, write] = story(shop), outside = { ...write, requestId: null };                // as of a worker: all of them stand in one line
  await app.listen();
  await app.tell(shop.told, { ...outside, text: 'update products set stock = 141 where id = ?' });
  await until(() => app.answered, 'the first attempt');
  await replace(shop, 142);
  works = true;
  assert.equal(collector.store.forgotWrites, false);
  await app.tell({ ...outside, at: 10 }, ...shopAgain(shop, 'r2', 11));
  assert.deepEqual(collector.store.writes(await cellIn(collector)).map(({ stored }) => stored), ['142']);
  assert.equal(collector.store.forgotWrites, false, 'what was written into the old file is no older write of a cell in the new one');
});

test('the file is replaced before its first catalog was read, and nothing more is said: what came until then is not read with the catalog of the new one', async (t) => {
  const collector = await start(t, { wait: 500 }), shop = await shops.SQLite(t);
  let works = false;
  const app = startRemote(t, collector, { [shop.db]: (...question) => {
    if (!works) throw new Error('no');
    return shop.ask(...question);
  } });
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  await until(() => app.answered, 'the first attempt');
  await replace(shop, 142);
  works = true;
  await until(() => collector.store.known(fileOf(shop.file).id).length, 'the next attempt');
  await app.tell(...shopAgain(shop, 'r3', 10));
  const { read, writes } = await cardOf(collector, 'r3');
  assert.deepEqual([read.cell.db, writes, collector.store.reads(['r2'])], [fileOf(shop.file).id, [], []]);
});

test('SQLite makes the file only with the first write: what the process said before that waits for it', async (t) => {
  const collector = await start(t, { wait: 300 }), shop = await shops.SQLite(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
  shop.own.close();
  await rename(shop.file, `${shop.file}.later`);
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  await rename(`${shop.file}.later`, shop.file);
  const cell = await cellIn(collector);
  assert.deepEqual([collector.store.writes(cell).map(({ stored }) => stored), collector.store.forgotWrites], [['142'], false]);
});

/** A database that nobody has told of before. Names that nobody uses any more are forgotten then. */
async function tellOfAnother(t, collector) {
  const shop = await shops.SQLite(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
  await app.listen();
  await app.tell(shop.told, ...shopAgain(shop, 'other', 50));
  await until(() => collector.store.reads(['other']).length, 'the other database');
}

test('the store keeps a name because of a process that could never be asked: the collector still notices that its file was replaced', async (t) => {
  const collector = await start(t), shop = await shops.SQLite(t), databases = { [shop.db]: shop.ask }, server = startRemote(t, collector, databases);
  await server.listen();
  await server.tell(shop.told, ...story(shop));
  const old = await cellIn(collector), script = startRemote(t, collector, {}, { run: server.run });
  await script.tell(shop.told, ...shopAgain(shop, 's1', 10));                        // and it ends before it opens its way for questions
  script.leave();
  server.leave();
  await pause(5_500);                                        // now both count as gone for the collector
  await tellOfAnother(t, collector);
  await replace(shop, 142);
  const next = startRemote(t, collector, databases, { run: server.run });
  await next.listen();
  await next.tell(shop.told, ...shopAgain(shop, 'r3', 20));
  const { read, writes, now } = await cardOf(collector, 'r3');
  assert.deepEqual([read.cell, writes, now], [{ ...old, db: fileOf(shop.file).id }, [], { stored: '142' }]);
});

test('a process stands at a breakpoint before it can be asked, and another database is told of meanwhile: it gets its catalog when it goes on', async (t) => {
  const collector = await start(t, { wait: 100 }), shop = await shops.SQLite(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
  await app.tell(shop.told, ...story(shop));
  await pause(5_500);
  await tellOfAnother(t, collector);
  await app.listen();
  await app.tell(...shopAgain(shop, 'r3', 10));
  assert.deepEqual(await collector.readNow(await cellIn(collector)), { stored: '142' });
});

test('a process that came from another collector: its catalog does not make the requests of then look as if they were on their way', async (t) => {
  const collector = await start(t), shop = await shops.SQLite(t), app = startRemote(t, collector, { [shop.db]: shop.ask }, { run: 'c0ffee00-1', mark: 'feedbeef' });
  await app.listen();
  await app.tell(shop.told, ...story(shop));
  await cellIn(collector);
  assert.deepEqual(['feedbeef-2', 'c0ffee00-2'].map((id) => collector.store.heardOf(id)), [null, false]);
});

test('MySQL is asked its own questions, with what the app has set for its session', async (t) => {
  const collector = await start(t), app = startRemote(t, collector, { shop: (sql) => { if (/^show variables/.test(sql)) return [['time_zone', 'SYSTEM']]; throw new Error('no more'); } });
  await app.listen();
  await app.tell({ t: 'database', db: 'shop', dialect: 'mysql', database: 'shop', zone: '+05:30' });
  await until(() => app.answered >= 2, 'two questions');
  assert.match(app.asked[1].sql, /convert_tz\('2000-01-15 12:00:00', '\+00:00', '\+05:30'\)/);
});

/** The databases without a collector around them. The process runs each question at once, `ms` later its answer is there. */
function withoutCollector(shop, { ms = () => 0, isThere, wait } = {}) {
  const catalogs = [];
  const remote = new RemoteDatabases(async (_run, { sql, params }) => {
    const rows = shop.ask(sql, params);
    await pause(ms(sql));
    return { id: '1', rows };
  }, (catalog, run, from) => catalogs.push({ catalog, run, from }), isThere, wait);
  return { remote, catalogs };
}

/** A database whose every question fails until `works` is set. `failed`: when each of them did. */
async function brokenShop(t, error = new Error('no')) {
  const shop = await shops.SQLite(t), it = { ...shop, works: false, failed: [], ask(...question) {
    if (it.works) return shop.ask(...question);
    it.failed.push(performance.now());
    throw error;
  } };
  return it;
}
/** Whether that much time lay between one and the next. A timer can be a little early. */
const waited = (times, ...least) => times.slice(1).every((at, i) => at - times[i] >= least[i] - 5);

test('the wait for the next attempt is twice as long each time, and what is told in the meantime begins anew: never two waits beside each other', async (t) => {
  const shop = await brokenShop(t), { remote } = withoutCollector(shop, { wait: 100 }), { failed } = shop;
  remote.told({ ...shop.told }, 'run', 'p1');
  remote.told({ ...shop.told }, 'run', 'p2');                // while the first one is being read
  await until(() => failed.length === 5, 'five attempts');
  assert.ok(waited(failed, 0, 100, 200, 400), failed.join());
  remote.told({ ...shop.told }, 'run', 'p1');                // while the next one waits for its turn, 800 ms
  const from = failed.length - 1, begin = performance.now();
  await until(() => failed.length === from + 4, 'three more');
  assert.ok(failed[from + 1] - begin < allowed(400), 'at once');
  assert.ok(waited(failed.slice(from), 0, 100, 200) && failed.at(-1) - begin < allowed(1_500), `from ${begin}: ${failed.join()}`);
  shop.works = true;
});

test('a catalog that was read for another reason ends the attempts, and so does the end of all processes that use the name', async (t) => {
  const shop = await brokenShop(t), gone = new Set(), { remote, catalogs } = withoutCollector(shop, { wait: 100, isThere: (process) => !gone.has(process) }), { failed } = shop;
  remote.told({ ...shop.told }, 'run', 'p1');
  await until(() => failed.length === 1, 'the first attempt');
  await assert.rejects(remote.catalog('run', shop.db), /no/);
  shop.works = true;
  await remote.catalog('run', shop.db);
  await pause(500);
  assert.deepEqual([failed.length, catalogs.length], [2, 1]);

  shop.works = false;
  await assert.rejects(remote.catalog('run', shop.db), /no/);
  await pause(300);
  assert.equal(failed.length, 3, 'nobody has told of a change, so this one is not tried again');

  remote.told({ ...shop.told }, 'run', 'p1');
  await until(() => failed.length === 4, 'an attempt');
  gone.add('p1');
  shop.works = true;
  await pause(300);
  assert.equal(catalogs.length, 1);
  remote.told({ ...shop.told }, 'run', 'p2');
  await until(() => catalogs.length === 2, 'the catalog for the next process');
});

test('a process tells of its database and cannot be asked: the attempts end, and begin anew when it says more', async (t) => {
  const collector = await start(t, { wait: 2_000 }), shop = await shops.SQLite(t), app = startRemote(t, collector, { [shop.db]: shop.ask });
  const other = startRemote(t, collector, { [shop.db]: () => { throw new Error('no'); } }, { run: app.run });
  await other.listen();
  await app.tell(shop.told, ...story(shop));
  await until(() => other.asked.length === 2, 'the second attempt, after 2 s');
  await pause(5_000);                                        // the third one would come 4 s later
  assert.equal(other.asked.length, 2);
  other.leave();
  await app.listen();                                        // it stood at a breakpoint
  await app.tell(...shopAgain(shop, 'r3', 10));
  assert.deepEqual(await collector.readNow(await cellIn(collector)), { stored: '142' });
});

test('a database that the tool must not ask is not tried again', async (t) => {
  const shop = await brokenShop(t, noWay('it has one connection')), { remote } = withoutCollector(shop, { wait: 20 });
  remote.told(shop.told, 'run', 'p1');
  await pause(300);
  assert.equal(shop.failed.length, 1);
});

test('the wait for the next attempt does not keep the command alive', async () => {
  const code = `const { RemoteDatabases } = await import('./dist/collector/remote.js');
    new RemoteDatabases(async () => { console.log('asked'); return { id: '1', error: { code: null, message: 'no' } }; }, () => {}).told({ t: 'database', db: 'shop' }, 'run', 'p1');`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], { timeout: allowed(4_500) });
  assert.equal(stdout, 'asked\n');
});

test('the limit of a card counts for all questions together', async (t) => {
  const shop = await shops.SQLite(t), { remote, catalogs } = withoutCollector(shop, { ms: () => (catalogs.length ? 600 : 0) });
  remote.told(shop.told, 'run', 'process');
  await until(() => catalogs.length, 'the catalog');
  const cell = { db: catalogs[0].catalog.identity, schema: 'main', table: 'products', key: { id: '7' }, column: 'stock' };
  assert.deepEqual(await remote.read('run', shop.db, cell, 10_000), { value: '142' });                // after two questions
  assert.deepEqual(await remote.read('run', shop.db, cell, 900), { error: { code: null, message: 'timeout' } });
});

test('a database is forgotten when nobody is there any more who uses it, as soon as another one is told', async (t) => {
  const shop = await shops.SQLite(t), gone = new Set(), { remote } = withoutCollector(shop, { isThere: (process) => !gone.has(process) });
  const tell = (db, run, process) => remote.told({ ...shop.told, db }, run, process), known = () => [['a', 'run 1'], ['b', 'run 1'], ['a', 'run 2'], ['c', 'run 2']].map(([db, run]) => remote.has(run, db));
  tell('a', 'run 1', 'p1');
  tell('a', 'run 1', 'p2');
  tell('b', 'run 1', 'p1');
  gone.add('p1');
  assert.deepEqual(known(), [true, true, false, false]);
  tell('a', 'run 2', 'p3');
  assert.deepEqual(known(), [true, false, true, false], 'p2 still uses the first one');
  gone.add('p2');
  tell('c', 'run 2', 'p3');
  assert.deepEqual(known(), [false, false, true, true]);
  await assert.rejects(remote.catalog('run 1', 'a'), /not connected/);
});
