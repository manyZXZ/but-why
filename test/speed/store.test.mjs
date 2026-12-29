import test from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { answerPage } from '../../dist/collector/api.js';
import { HistoryStore } from '../../dist/collector/store.js';
import { allowed } from '../support/speed.mjs';

const COLUMNS = { id: 'text', name: 'text', price: 'numeric', stock: 'int4', created_at: 'timestamptz' };
const catalog = { t: 'catalog', db: 'local', identity: 'shop:5:1', name: 'shop', searchPath: ['public'], timeZone: null,
  columns: Object.entries(COLUMNS).map(([column, type], i) => ({ tableId: 20_000, schema: 'public', table: 'products', columnId: i + 1, column, type, primaryKey: column === 'id' })) };
const product = (i) => ({ id: `p${i}`, name: `Product ${i}`, price: `${i % 700}.${10 + (i % 90)}`, stock: i % 400,
  created_at: new Date(Date.UTC(2026, 0, 1) + (i % 360) * 86_400_000 + i * 61_000).toISOString() });
const page = (id, from) => [{ t: 'request', id, method: 'GET', path: '/products', at: 1 },
  { t: 'sql', via: null, db: 'local', tx: null, text: 'select * from products limit 20', params: [], requestId: id, site: { file: 'app/page.tsx', line: 3 }, at: 1,
    fields: Object.keys(COLUMNS).map((name, i) => ({ name, codeName: null, tableId: 20_000, columnId: i + 1 })), rowCount: 20, truncated: false, error: null,
    rows: Array.from({ length: 20 }, (_, i) => Object.values(product(from + i))) }];
const shown = (i) => {
  const { id, name, price, stock, created_at } = product(i);
  return [id, name, `$${price}`, String(stock), new Date(created_at).toLocaleString('en-US')];
};

test('300 texts against 100,000 cells: under 300 ms', async () => {
  const texts = Array.from({ length: 60 }, (_, i) => shown(i)).flat();
  const times = [];
  for (let round = 0; round < 5; round++) {
    const store = new HistoryStore();
    await store.add([catalog], 'run');
    for (let i = 0; i < 1_000; i++) await store.add(page(`r${i}`, (i * 20) % 12_000), 'run');
    const start = performance.now();
    const found = texts.map((text) => store.find(text, ['en-US', 'tr'], ['r0', 'r1', 'r2']));
    times.push(performance.now() - start);
    assert.ok(found.every(({ fed }) => fed.length > 0));
    assert.ok(found.some(({ older }) => older.length > 0));
  }
  const median = times.sort((a, b) => a - b)[2];
  assert.ok(median < allowed(300), `${times.map(Math.round)} ms`);
});

test('a route saves 33,000 rows one by one, more than the history holds: a batch of 500 takes less than a second', async () => {
  const store = new HistoryStore(), columns = ['id', 'name', 'price', 'stock'], text = `insert into products (${columns}) values ($1, $2, $3, $4)`;
  await store.add([catalog, { t: 'request', id: 'import', method: 'POST', path: '/api/import', at: 1 }], 'run');
  const insert = (i) => ({ t: 'sql', via: null, db: 'local', tx: null, text, params: columns.map((name) => product(i)[name]), requestId: 'import', site: { file: 'app/api/import/route.ts', line: 3 }, at: 2 + i,
    fields: [], rows: [], rowCount: 1, truncated: false, error: null });
  for (let i = 0; i < 33_000; i += 500) {
    const events = Array.from({ length: 500 }, (_, n) => insert(i + n)), start = performance.now();
    await store.add(events, 'run');
    const took = performance.now() - start;
    assert.ok(took < allowed(1_000), `${Math.round(took)} ms after ${i} rows. The app waits ten seconds for an answer`);
  }
  assert.equal(store.writes({ db: 'shop:5:1', schema: 'public', table: 'products', key: { id: 'p32999' }, column: 'stock' }).length, 1);
});

test('a counter with 30,000 writes: a card takes less than 200 ms, for the first value and for the last one', async () => {
  const store = new HistoryStore(), count = 30_000, sources = { store, root: () => null, readNow: async () => ({ stored: String(count) }) };
  const field = (name, columnId) => ({ name, codeName: null, tableId: 20_000, columnId });
  const query = (requestId, at, text, more) => ({ t: 'sql', via: null, db: 'local', tx: null, text, params: ['p1'], requestId, site: { file: 'app/page.tsx', line: 3 }, at, fields: [], rows: [], rowCount: 1, truncated: false, error: null, ...more });
  const load = (i, at) => [{ t: 'request', id: `page${i}`, method: 'GET', path: '/', at }, query(`page${i}`, at + 5, 'select id, stock from products', { fields: [field('id', 1), field('stock', 4)], rows: [['p1', i]] }), { t: 'response', id: `page${i}`, status: 200, at: at + 6 }];
  await store.add([catalog, ...load(0, 1), { t: 'request', id: 'import', method: 'POST', path: '/api/import', at: 900 }], 'run');
  for (let i = 1; i <= count; i += 500) await store.add(Array.from({ length: 500 }, (_, n) => {
    const at = 1_000 + (i + n) * 300, one = query('import', at, 'update products set stock = stock + 1 where id = $1');
    return (i + n) % 20 ? [one] : [one, ...load(i + n, at + 10)];
  }).flat(), 'run');
  assert.equal(store.writes({ db: 'shop:5:1', schema: 'public', table: 'products', key: { id: 'p1' }, column: 'stock' }).length, count);
  for (const value of [0, count]) {
    const times = [];
    for (let round = 0; round < 5; round++) {
      const start = performance.now(), shown = { text: String(value), locales: ['en-US'], evidence: [], rowHints: [], rival: false, literal: false, cut: false, origin: null };
      const card = await answerPage(sources, 'card', { requestIds: [`page${value}`], shown, label: null, page: '/', lang: 'en' });
      times.push(performance.now() - start);
      assert.deepEqual([card.writerSeen, card.writes.length, card.later.length], value ? [true, 10, 0] : [false, 0, 5]);
      assert.equal((value ? card.writes : card.later)[0].value, count, 'what the last write left');
    }
    assert.ok(times.sort((a, b) => a - b)[2] < allowed(200), `${times.map(Math.round)} ms for the value ${value}`);
  }
});

const LIST = { id: 'text', title: 'text', status: 'text', price: 'numeric', stock: 'int4', active: 'bool', created_at: 'timestamptz', updated_at: 'timestamptz', category: 'text', owner_id: 'int4' };
const PROFILE = { id: 'text', name: 'text', coins: 'int4' };
const both = { ...catalog, columns: [['orders', LIST], ['users', PROFILE]].flatMap(([table, columns], at) => Object.entries(columns).map(([column, type], i) =>
  ({ tableId: 20_000 + at, schema: 'public', table, columnId: i + 1, column, type, primaryKey: column === 'id' }))) };
const answer = (id, path, at, tableId, columns, rows) => [{ t: 'request', id, method: 'GET', path, at },
  { t: 'sql', via: null, db: 'local', tx: null, text: 'select', params: [], requestId: id, site: { file: 'app/page.tsx', line: tableId }, at, rowCount: rows.length, truncated: false, error: null, rows,
    fields: Object.keys(columns).map((name, i) => ({ name, codeName: null, tableId, columnId: i + 1 })) }, { t: 'response', id, status: 200, at }];
const day = (minute) => new Date(Date.UTC(2026, 11, 27, 9, minute));

/** Megabytes that are really in use. */
function heap() {
  setFlagsFromString('--expose-gc');
  runInNewContext('gc')();
  return process.memoryUsage().heapUsed / 2 ** 20;
}

test('an hour of polling, 50 rows with 10 columns every 2 s in two tabs: what each page read first and last is found, as fast as ever and in less than 100 MB', async () => {
  const before = heap(), store = new HistoryStore(), polls = 1_800;
  await store.add([both], 'run');
  for (const tab of [1, 2]) await store.add(answer(`page${tab}`, '/dashboard', tab, 20_001, PROFILE, [['u1', 'Ada', 7_770 + tab]]), 'run');
  for (let i = 0; i < polls; i++) for (const tab of [1, 2]) {
    // The stock of every order is new at every poll.
    const rows = Array.from({ length: 50 }, (_, n) => [`o${n}`, `Order ${n}`, n % 3 ? 'paid' : 'open', `${n}.50`, 100_000 + i * 50 + n, true, day(n).toISOString(), day(0).toISOString(), 'books', n % 7]);
    await store.add(answer(`poll${tab}.${i}`, '/api/orders', 1_000 + i * 2_000 + tab, 20_000, LIST, rows), 'run');
  }
  const used = heap() - before;
  assert.ok(used < 100, `${Math.round(used)} MB`);

  const texts = Array.from({ length: 50 }, (_, n) => [`Order ${n}`, `$${n}.50`, 'paid', 'books', String(100_000 + (polls - 1) * 50 + n), day(n).toLocaleString('en-US')]).flat();
  for (const tab of [1, 2]) {
    const page = [`page${tab}`, ...Array.from({ length: 300 }, (_, i) => `poll${tab}.${polls - 1 - i}`)];           // as many as a page remembers
    const times = Array.from({ length: 5 }, () => {
      const start = performance.now();
      for (const text of ['Ada', String(7_770 + tab), ...texts]) assert.ok(store.find(text, ['en-US', 'tr'], page).fed.length, text);
      return performance.now() - start;
    });
    assert.ok(times.sort((a, b) => a - b)[2] < allowed(300), `${times.map(Math.round)} ms`);
    assert.ok(page.every((id) => !store.request(id)?.truncated), 'nothing is missing');
  }
});
