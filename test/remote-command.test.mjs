// A short command beside the server writes and ends before anybody could ask it about its database. The collector asks another process that has the same one.
import assert from 'node:assert/strict';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Database from 'better-sqlite3';
import pg from 'pg';
import { startCollector } from '../dist/collector/server.js';
import { until } from './support/app.mjs';
import { allowed } from './support/speed.mjs';
import { startPostgres } from './support/postgres.mjs';
import { postgresAt, sqliteAt, startRemote } from './support/remote.mjs';

let folder, count = 0;
before(async () => { folder = await mkdtemp(path.join(os.tmpdir(), 'but-why-command-')); });
after(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));

async function start(t) {
  const collector = await startCollector({ wait: 50 });
  t.after(() => collector.close());
  return collector;
}

function database(t) {
  const file = path.join(folder, `${++count}.db`), own = new Database(file);
  t.after(() => own.close());
  own.exec('create table products (id integer primary key, stock int); insert into products values (7, 142)');
  return { file, own };
}

const told = (file, db = `python ${file}`) => ({ t: 'database', db, dialect: 'sqlite', file });
const query = (db, text, params, requestId, line, fields = [], rows = []) => ({ t: 'sql', via: null, db, tx: null, dialect: 'sqlite', text, params, fields, rows, truncated: false, rowCount: 1,
  error: null, requestId, site: { file: 'shop/views.py', line }, at: Date.now() });
const field = (column) => ({ name: column, codeName: null, tableId: 0, columnId: 0, from: { schema: 'main', table: 'products', column } });

/** The server shows the product. */
const show = (db, id = 'r1', column = 'stock') => [{ t: 'request', id, method: 'GET', path: '/shop', at: Date.now() },
  query(db, `select id, ${column} from products where id = ?`, [7], id, 12, [field('id'), field(column)], [[7, 142]]), { t: 'response', id, status: 200, at: Date.now() }];

/** A server: it says what it did and can be asked. */
async function server(t, collector, file, db = `python ${file}`) {
  const app = startRemote(t, collector, { [db]: sqliteAt(file) });
  await app.listen();
  await app.tell(told(file, db), ...show(db));
  return app;
}

/** A command: it says what it wrote and is gone before anybody asks. */
async function command(t, collector, file, { db = `python ${file}`, column = 'stock', value = 142 } = {}) {
  const app = startRemote(t, collector, {});
  await app.tell(told(file, db), query(db, `update products set ${column} = ? where id = ?`, [value, 7], null, 31));
  app.leave();
}

const cardOf = async (collector, id = 'r1', shown = '142') => (await fetch(`${collector.url}/api/card`, { method: 'POST', headers: { authorization: `Bearer ${collector.token}` },
  body: JSON.stringify({ requestIds: [id], shown: { text: shown }, lang: 'en' }) })).json();
const written = (card) => (card.writes ?? []).map(({ value, site }) => [value, site.line]);
/** The card, once it names this many writes. */
const cardWith = (collector, count, ...rest) => until(async () => {
  const card = await cardOf(collector, ...rest);
  return written(card).length >= count && card;
}, `${count} writes on the card`);

test('a command writes beside the server and is gone at once: the card names its line', async (t) => {
  const collector = await start(t), { file } = database(t);
  const app = await server(t, collector, file);
  await command(t, collector, file);
  await app.tell(...show(`python ${file}`, 'r2'));           // the page is loaded again
  assert.deepEqual(written(await cardWith(collector, 1, 'r2')), [[142, 31]]);
});

test('two commands at once, and one under another name for the same file, as of another Python', async (t) => {
  const collector = await start(t), { file } = database(t);
  const app = await server(t, collector, file);
  await Promise.all([command(t, collector, file), command(t, collector, file, { db: `python 3.11 ${file}` })]);
  await app.tell(...show(`python ${file}`, 'r2'));
  assert.deepEqual(written(await cardWith(collector, 2, 'r2')), [[142, 31], [142, 31]]);
});

test('a command alone, and the server is started later: what it wrote is told then, and until then it waits', async (t) => {
  const collector = await start(t), { file } = database(t), other = database(t);
  await server(t, collector, other.file);
  await command(t, collector, file);
  await until(async () => collector.store.unreadWrites, 'the write to wait');
  const app = startRemote(t, collector, { [`python ${file}`]: sqliteAt(file) });
  await app.listen();
  await app.tell(told(file), ...show(`python ${file}`, 'r2'));
  const card = await cardWith(collector, 1, 'r2');
  assert.deepEqual([written(card), card.unreadWrites], [[[142, 31]], undefined]);
});

test('a command that changes the tables and writes, as a migration: the catalog is read after it', async (t) => {
  const collector = await start(t), { file, own } = database(t), db = `python ${file}`, app = await server(t, collector, file);
  await until(async () => (await cardOf(collector)).read, 'the catalog of the server');
  own.exec('alter table products add column color int; update products set color = 142');
  await command(t, collector, file, { column: 'color' });
  await app.tell(...show(db, 'r2', 'color'));
  assert.deepEqual(written(await cardWith(collector, 1, 'r2')), [[142, 31]]);
});

test('the file was replaced after the command: its write is not told for the new one', async (t) => {
  const collector = await start(t), { file, own } = database(t), next = database(t);
  own.close();
  next.own.close();
  await command(t, collector, file);
  await until(async () => collector.store.unreadWrites, 'the write to wait');
  await rename(file, `${file}.old`);
  await rename(next.file, file);
  await server(t, collector, file);
  await until(async () => !collector.store.unreadWrites, 'the write to be given up');
  assert.deepEqual([written(await cardOf(collector)), collector.store.forgotWrites], [[], false]);
});

test('a command that is still there but does not answer, as one that ends just now: another process is asked too', async (t) => {
  const collector = await start(t), { file } = database(t), db = `python ${file}`, app = await server(t, collector, file);
  await until(async () => (await cardOf(collector)).read, 'the catalog of the server');
  const slow = startRemote(t, collector, { [db]: () => new Promise(() => {}) });
  await slow.listen();
  await slow.tell(told(file), query(db, 'update products set stock = ? where id = ?', [142, 7], null, 31));
  await until(() => slow.asked.length, 'a question to the command');
  await app.tell(...show(db, 'r2'));
  assert.deepEqual(written(await cardWith(collector, 1, 'r2')), [[142, 31]]);
});

test('a database of Postgres is the same under the same name', async (t) => {
  const postgres = await startPostgres();
  t.after(() => postgres.stop());
  await postgres.sql('create table products (id integer primary key, stock int)');
  const collector = await start(t), db = 'python postgres@shop', client = new pg.Client(postgres.url);
  await client.connect();
  const { fields } = await client.query('select id, stock from products');
  await client.end();
  const columns = fields.map(({ name, tableID, columnID }) => ({ name, codeName: null, tableId: tableID, columnId: columnID }));
  const app = startRemote(t, collector, { [db]: postgresAt(postgres.url) }), short = startRemote(t, collector, {});
  const read = (id) => [{ t: 'request', id, method: 'GET', path: '/shop', at: Date.now() },
    { ...query(db, 'select id, stock from products where id = $1', [7], id, 12, columns, [[7, 142]]), dialect: undefined }, { t: 'response', id, status: 200, at: Date.now() }];
  await app.listen();
  await app.tell({ t: 'database', db }, ...read('r1'));
  await short.tell({ t: 'database', db }, { ...query(db, 'update products set stock = 142 where id = $1', [7], null, 31), dialect: undefined });
  short.leave();
  await app.tell(...read('r2'));
  assert.deepEqual(written(await cardWith(collector, 1, 'r2')), [[142, 31]]);
});

/** The writes that the card of `r1` names, those after it included. */
const all = async (collector) => {
  const { writes = [], later = [] } = await cardOf(collector);
  return [...writes, ...later].map(({ site }) => site.line);
};

test('the other process fails for longer than the command counts as there: it is asked again', async (t) => {
  const collector = await start(t), { file } = database(t), db = `python ${file}`, ask = sqliteAt(file);
  let failsUntil = 0;
  const app = startRemote(t, collector, { [db]: (sql, params) => {
    if (Date.now() < failsUntil) throw Object.assign(new Error('no connection left'), { code: '53300' });
    return ask(sql, params);
  } });
  await app.listen();
  await app.tell(told(file), ...show(db));
  await until(async () => (await cardOf(collector)).read, 'the catalog of the server');
  failsUntil = Date.now() + 6_000;                           // longer than `LATE` in server.ts
  await command(t, collector, file);
  await until(async () => (await all(collector)).includes(31), 'the write of the command');
});

test('the process to ask is one that has the database, not the first command that is still connected', async (t) => {
  const collector = await start(t), { file } = database(t);
  const node = startRemote(t, collector, {});                // as `npm run dev`: Node, which knows nothing of it
  await node.listen();
  const seed = startRemote(t, collector, {}, { run: node.run });   // and a short command of Python beside it
  await seed.tell(told(file));
  seed.leave();
  await server(t, collector, file);
  await until(async () => (await cardOf(collector)).read, 'the catalog of the server');
  await command(t, collector, file);
  await until(async () => (await all(collector)).includes(31), 'the write of the command');
});

test('a write that waits for another database is not said on a card of this one', async (t) => {
  const collector = await start(t), { file } = database(t), cache = database(t);
  await server(t, collector, file);
  await command(t, collector, cache.file);
  await until(async () => collector.store.unreadWrites, 'the write to wait');
  const card = await cardOf(collector);
  assert.deepEqual([!!card.read, card.unreadWrites], [true, undefined]);
});

test('a write that waits for a server database is not said on a card of SQLite', async (t) => {
  const collector = await start(t), { file } = database(t), other = 'python app@localhost:5432/other';
  await server(t, collector, file);
  const short = startRemote(t, collector, {});
  await short.tell({ t: 'database', db: other }, { ...query(other, 'delete from carts', [], null, 31), dialect: undefined });
  short.leave();
  await until(async () => collector.store.unreadWrites, 'the write to wait');
  const card = await cardOf(collector);
  assert.deepEqual([!!card.read, card.unreadWrites], [true, undefined]);
});

test('the file of a waiting write is gone again, as the database of the tests of another project: no card says it', async (t) => {
  const collector = await start(t), { file } = database(t), gone = path.join(folder, 'gone.db');
  await server(t, collector, file);
  await command(t, collector, gone);
  await until(async () => collector.store.unreadWrites, 'the write to wait');
  const card = await cardOf(collector);
  assert.deepEqual([!!card.read, card.unreadWrites], [true, undefined]);
});

test('a Postgres whose clock is 10 s ahead and that was started 3 s ago keeps the sources and the writes of its server', async (t) => {
  const collector = await start(t), db = 'python app@localhost:5432/shop', started = (Date.now() / 1000 + 7).toFixed(6);
  const catalog = JSON.stringify({ version: 'PostgreSQL 17', identity: `shop:50000:${started}`, name: 'shop', searchPath: ['public'], timeZone: 'UTC',
    columns: [[50001, 'public', 'products', 1, 'id', 'int4', 'integer', -1, null, false, 0], [50001, 'public', 'products', 2, 'stock', 'int4', null, -1, null, false, 0]] });
  const own = (event) => ({ ...event, dialect: undefined });
  const app = startRemote(t, collector, { [db]: (text) => (text.includes('json_build_object') ? [[catalog]] : [['142']]) });
  await app.listen();
  const fields = [1, 2].map((columnId) => ({ name: columnId === 1 ? 'id' : 'stock', codeName: null, tableId: 50001, columnId }));
  await app.tell({ t: 'database', db }, { t: 'request', id: 'r1', method: 'GET', path: '/shop', at: Date.now() },
    own(query(db, 'update products set stock = $1 where id = $2', [142, 7], 'r1', 31)),
    own(query(db, 'select id, stock from products where id = $1', [7], 'r1', 12, fields, [[7, 142]])), { t: 'response', id: 'r1', status: 200, at: Date.now() });
  await until(async () => (await cardOf(collector)).read, 'the card to have its source');
  assert.deepEqual([await all(collector), collector.store.forgotWrites], [[31], false]);
});

test('a look asks once for each name whether what waits may be about the database, however much waits under it', async (t) => {
  const collector = await start(t), { file } = database(t), other = database(t);
  await server(t, collector, file);
  const short = startRemote(t, collector, {});
  await short.tell(told(other.file), ...[1, 2, 3].map(() => query(`python ${other.file}`, 'delete from products', [], null, 31)));
  short.leave();
  await until(async () => collector.store.unreadWrites, 'the writes to wait');
  const ask = collector.store.mayBe;
  let asked = 0;
  collector.store.mayBe = (...names) => (asked++, ask(...names));
  assert.equal(collector.store.unreadFor('shop.db:0123456789abcdef'), false);
  assert.equal(asked, 1);
});

test('which statements of a waiting command count as writes', async (t) => {
  const { file } = database(t);
  const unread = async (text) => {
    const collector = await start(t);
    const app = startRemote(t, collector, {});
    await app.tell(told(file), query(`python ${file}`, text, [], null, 31));
    await new Promise((resolve) => setTimeout(resolve, 100));
    return collector.store.unreadWrites;
  };
  for (const text of ['select replace(name, \'a\', \'b\') from products', 'select * from products where "call" = 1']) assert.equal(await unread(text), false, text);
  for (const text of ['replace into products values (1, 2)', 'copy products from stdin', 'call restock(7)', 'DO $$ begin end $$']) assert.equal(await unread(text), true, text);
});

test('a process that is heard late is still asked, though nothing more is said', async (t) => {
  const collector = await start(t), { file } = database(t), db = `python ${file}`, app = startRemote(t, collector, { [db]: sqliteAt(file) });
  await app.tell(told(file), ...show(db));
  await new Promise((resolve) => setTimeout(resolve, 6_000));        // longer than `ARRIVAL` in remote.ts: the attempts have ended
  await app.listen();
  await until(async () => (await cardOf(collector)).read, 'the card to have its source');
});

test('the collector forgets a name only when the history does: a replaced file is noticed, and the old writes are not told for the new one', async (t) => {
  const collector = await start(t), { file, own } = database(t), next = database(t), other = database(t), db = `python ${file}`, real = Date.now;
  own.close();
  next.own.close();
  let skew = 0;
  t.mock.method(Date, 'now', () => real() + skew);
  const first = await server(t, collector, file);
  await first.tell({ t: 'request', id: 'w', method: 'POST', path: '/buy', at: Date.now() }, query(db, 'update products set stock = ? where id = ?', [142, 7], 'w', 31),
    { t: 'response', id: 'w', status: 200, at: Date.now() });
  await until(async () => (await cardOf(collector)).read, 'the catalog of the server');
  first.leave();
  await new Promise((resolve) => setTimeout(resolve, 200));
  skew = 20_000;                                             // longer than `LATE` in server.ts
  const only = startRemote(t, collector, {}, { run: first.run });
  await only.tell(told(other.file));                         // tells of a database and says nothing else: the history does not sweep for that
  only.leave();
  await rename(file, `${file}.old`);
  await rename(next.file, file);
  const second = startRemote(t, collector, { [db]: sqliteAt(file) }, { run: first.run });
  await second.listen();
  await second.tell(told(file), ...show(db, 'r2'));
  const card = await until(async () => {
    const it = await cardOf(collector, 'r2');
    return it.read && it;
  }, 'the source of the new page');
  assert.deepEqual(written(card), []);
});

test('a process lost its way for questions, the history has dropped its name, and it goes on without telling it again: its pages have their source', async (t) => {
  const collector = await start(t), { file } = database(t), other = database(t), db = `python ${file}`, real = Date.now;
  let skew = 0;
  t.mock.method(Date, 'now', () => real() + skew);
  const app = await server(t, collector, file);
  await until(async () => (await cardOf(collector)).read, 'the catalog');
  app.leave();
  await new Promise((resolve) => setTimeout(resolve, 200));
  skew = 20_000;                                             // longer than `LATE` in server.ts
  const meanwhile = await server(t, collector, other.file);
  await until(async () => meanwhile.asked.length, 'the catalog of the new name');
  await new Promise((resolve) => setTimeout(resolve, 300));
  await app.listen();
  await app.tell(...show(db, 'r2'));
  await until(async () => (await cardOf(collector, 'r2')).read, 'the source of the new page');
});

// A command that opens its way for questions in its last moment: it is asked and ends without an answer. Whenever the server tells of the database, the write is read at once.
/** `ends`: whether the command is gone before the server says anything. `early`: the server's process is connected and has answered before. */
async function askedAndGone(t, { ends, early }) {
  const collector = await start(t), { file } = database(t), db = `python ${file}`;
  const app = startRemote(t, collector, { [db]: sqliteAt(file) }), writes = async () => {
    await app.tell(told(file), ...show(db, 'r2'));
  };
  if (early) {
    await app.listen();
    await app.tell(told(file), ...show(db));
    await until(async () => (await cardOf(collector)).read, 'the catalog of the server');
  }
  const short = startRemote(t, collector, { [db]: () => new Promise(() => {}) });
  await short.listen();
  await short.tell(told(file), query(db, 'update products set stock = ? where id = ?', [142, 7], null, 31));
  await until(() => short.asked.length, 'a question to the command');
  if (ends) short.leave();
  await new Promise((resolve) => setTimeout(resolve, 600));      // longer than `HEDGE` in remote.ts: the one look for another process is over
  if (!early) await app.listen();
  const began = performance.now();
  await writes();
  await until(async () => written(await cardOf(collector, 'r2')).some(([, line]) => line === 31), 'the write of the command on the card');
  assert.ok(performance.now() - began < allowed(2_500), `at once, not after ${Math.round(performance.now() - began)} ms`);
  if (!ends) short.leave();
}

for (const [what, order] of [['ends, and then the server says for the first time that it has the database', { ends: true, early: false }],
  ['is still asked when the server says so, and ends after', { ends: false, early: false }],
  ['ends, and the server had the database before it', { ends: true, early: true }]]) {
  test(`a command that was asked and does not answer ${what}: its write is read at once`, (t) => askedAndGone(t, order));
}
