import test, { beforeEach } from 'node:test';
import { allowed } from './support/speed.mjs';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { answerPage } from '../dist/collector/api.js';
import { pageOf } from '../dist/collector/diagnose.js';
import { HistoryStore } from '../dist/collector/store.js';
import { cardPrompt, cardView } from '../dist/shared/sentences.js';
import { texts } from '../dist/shared/text.js';
import { sameValue, sentByPython, unpacked } from '../dist/shared/value.js';

const NAMES = ['id', 'coins', 'name', 'seen_at', 'level'];
const TYPES = { id: 'text', coins: 'int4', name: 'text', seen_at: 'timestamptz', level: 'int4' };
/** Tables with the same columns. `columns`: how many of them the catalog knows. */
const catalogOf = ({ db = 'local', identity = 'shop:5:1', tables = ['users', 'orders'], columns = 4 } = {}) => ({
  t: 'catalog', db, identity, name: 'shop', searchPath: ['public'], timeZone: null,
  columns: tables.flatMap((table, at) => NAMES.slice(0, columns).map((column, i) =>
    ({ tableId: 20_000 + at, schema: 'public', table, columnId: i + 1, column, type: TYPES[column], primaryKey: column === 'id' }))),
});
const cellOf = (column = 'coins', id = 'u1', table = 'users', db = 'shop:5:1') => ({ db, schema: 'public', table, key: { id }, column });
const site = (line) => ({ file: 'app/api/buy/route.ts', line });

const request = (id, { at = 1, method = 'GET', path = '/' } = {}) => ({ t: 'request', id, method, path, at });
const response = (id, status = 200, at = 2) => ({ t: 'response', id, status, at });
const sql = (text, params, { requestId = 'r1', at = 1, line = 1, tx = null, db = 'local', ...more } = {}) => ({ t: 'sql', via: null, db, tx, text, params,
  fields: [], rows: [], truncated: false, rowCount: 1, error: null, requestId, site: site(line), at, ...more });
const write = (coins, { id = 'u1', ...more } = {}) => sql('update users set coins = $1 where id = $2', [coins, id], more);
const remove = (id, more) => sql('delete from users where id = $1', [id], more);
/** `rows`: values by column. */
const select = (rows, { table = 'users', names = {}, ...more } = {}) => sql(`select * from ${table}`, [], {
  fields: Object.keys(rows[0]).map((column) => ({ name: column, codeName: names[column] ?? null, tableId: table === 'users' ? 20_000 : 20_001, columnId: NAMES.indexOf(column) + 1 })),
  rows: rows.map((row) => Object.values(row)), rowCount: rows.length, ...more });
const tx = (state, at, { tx = 'tx1', savepoint = null } = {}) => ({ t: 'tx', tx, state, savepoint, at });
const click = (requestId, { tab = 'tab1', clickId = 'c1', label = 'Buy' } = {}) => ({ t: 'initiator', tab, requestId, clickId, label });

let store;
beforeEach(async () => {
  store = new HistoryStore();
  await store.add([catalogOf()], 'run1');
});
const stored = (cell = cellOf()) => store.writes(cell).map((one) => one.stored);
const values = (reads) => reads.map(({ cell, value }) => `${cell.table}.${cell.key?.id}.${cell.column}=${value}`).sort();

test('an uncommitted write is not visible', async () => {
  await store.add([request('r1', { method: 'POST' }), write(20, { tx: 'tx1' })], 'run1');
  assert.deepEqual(stored(), []);
  assert.equal(store.request('r1').writes, 0);
  await store.add([tx('commit', 9)], 'run1');
  assert.deepEqual(stored(), ['20']);
  assert.equal(store.request('r1').writes, 1);
});

test('add(write in tx1) and add(commit tx1) without await in between: the write counts', async () => {
  store.add([write(20, { tx: 'tx1' })], 'run1');
  store.add([tx('commit', 9)], 'run1');
  await store.add([]);
  assert.deepEqual(stored(), ['20']);
});

test('a write that ran at 5 and committed at 9 is newer than one at 7', async () => {
  await store.add([write(20, { tx: 'tx1', at: 5 }), write(50, { at: 7, requestId: 'r2' }), tx('commit', 9)], 'run1');
  assert.deepEqual(store.writes(cellOf()).map(({ stored, at, ranAt }) => ({ stored, at, ranAt })), [{ stored: '20', at: 9, ranAt: 5 }, { stored: '50', at: 7, ranAt: 7 }]);
});

test('two writes of one transaction: the last one is the newest', async () => {
  await store.add([write(20, { tx: 'tx1', at: 5 }), write(30, { tx: 'tx1', at: 6 }), tx('commit', 9)], 'run1');
  assert.deepEqual(stored(), ['30', '20']);
});

test('rollback and savepoint', async () => {
  const mark = (state, at) => tx(state, at, { savepoint: 'a' });
  await store.add([request('r1', { method: 'POST' }), write(1, { tx: 'tx1', at: 1, line: 1 }), tx('rollback', 2)], 'run1');
  assert.deepEqual(stored(), []);
  assert.deepEqual([store.request('r1').writes, store.request('r1').rolledBack], [0, site(1)]);

  // The last mark of a name counts, and it stays valid.
  await store.add([
    write(2, { tx: 'tx1', at: 3 }), mark('savepoint', 4), write(3, { tx: 'tx1', at: 5 }), mark('savepoint', 6), write(4, { tx: 'tx1', at: 7, line: 7 }),
    mark('rollback-to', 8), write(5, { tx: 'tx1', at: 9, line: 9 }), mark('rollback-to', 10), write(6, { tx: 'tx1', at: 11 }), tx('commit', 12),
  ], 'run1');
  assert.deepEqual(stored(), ['6', '3', '2']);
  assert.deepEqual([store.request('r1').writes, store.request('r1').rolledBack], [3, site(9)]);
});

test('release: the newest savepoint of that name goes, and those opened after it. What they hold stays with the transaction', async () => {
  const saved = async (...events) => {
    store = new HistoryStore();
    let no = 0;
    const inOrder = events.map((one) => typeof one === 'number' ? write(one, { tx: 'tx1', at: ++no }) : tx(one[0], ++no, { savepoint: one[1] }));
    await store.add([catalogOf(), request('r1', { method: 'POST' }), ...inOrder, tx('commit', ++no)], 'run1');
    return [stored().map(Number).reverse(), store.request('r1').writes, store.forgotWrites];
  };
  const [open, back, release] = ['savepoint', 'rollback-to', 'release'].map((state) => (name) => [state, name]);
  // Two `tx.transaction()` of Drizzle side by side both open `sp1`. The first one fails after the second one is done.
  assert.deepEqual(await saved(1, open('sp1'), 2, open('sp1'), 3, release('sp1'), back('sp1'), 4), [[1, 4], 2, false]);
  assert.deepEqual(await saved(1, open('sp1'), 2, release('sp1'), open('sp1'), 3, back('sp1'), 4), [[1, 2, 4], 3, false], 'one after the other');
  assert.deepEqual(await saved(1, open('b'), 2, open('a'), 3, open('b'), 4, release('a'), back('b'), 5), [[1, 5], 2, false], 'the inner b went with a');
  assert.deepEqual(await saved(1, open('a'), 2, open('b'), 3, release('b'), 4, release('a'), 5), [[1, 2, 3, 4, 5], 5, false]);
  // Another collector saw how `a` was opened, and before it another `b`.
  assert.deepEqual(await saved(1, open('b'), 2, release('a'), back('b'), 3), [[3], 1, true]);
});

test('going back to a savepoint that the history does not have takes away everything it has, and names no write as rolled back: it may have been saved', async () => {
  const back = [tx('rollback-to', 8, { savepoint: 'a' }), tx('commit', 9)];
  await store.add([request('r1', { method: 'POST' }), write(20, { tx: 'tx1', at: 5, line: 5 }), ...back], 'run1');       // another collector saw the mark
  assert.deepEqual([stored(), store.request('r1').writes, store.request('r1').rolledBack, store.forgotWrites], [[], 0, null, true]);

  store = new HistoryStore({ requests: 2_000, cells: 10 });  // the mark was dropped with the oldest writes of a long transaction
  await store.add([catalogOf(), request('r1', { method: 'POST' }), write(1, { tx: 'tx1' }), tx('savepoint', 2, { savepoint: 'a' }),
    ...Array.from({ length: 12 }, (_, i) => write(100 + i, { tx: 'tx1', at: 3 })), ...back], 'run1');
  assert.deepEqual([stored(), store.request('r1').writes, store.request('r1').rolledBack, store.forgotWrites], [[], 0, null, true]);

  store = new HistoryStore();                                // the whole transaction is taken back later
  await store.add([catalogOf(), request('r1', { method: 'POST' }), write(20, { tx: 'tx1', at: 5, line: 5 }), tx('rollback-to', 8, { savepoint: 'a' }), write(30, { tx: 'tx1', at: 9, line: 9 }), tx('rollback', 10)], 'run1');
  assert.deepEqual([stored(), store.request('r1').rolledBack], [[], site(9)]);
});

test('a request led to another one in a process that is late with what it tells: something is missing until it comes', async () => {
  const child = (parent, id) => ({ t: 'child', parent, id, at: 2 }), state = () => ['page', 'front'].map((id) => { const { incomplete, truncated } = store.request(id); return [incomplete, truncated]; });
  await store.add([request('page'), request('front'), child('page', 'front')], 'run1');
  assert.deepEqual(state(), [[false, false], [false, false]]);
  await store.add([child('front', 'api')], 'run1');
  assert.deepEqual(state(), [[true, true], [true, true]]);
  await store.add([request('api'), select([{ id: 'u1', coins: 5 }], { requestId: 'api' })], 'run1');
  assert.deepEqual(state(), [[false, false], [false, false]]);
  assert.deepEqual(store.reads(['page']).map(({ value }) => value), ['u1', 5]);
});

test('a child request was forgotten before its parent named it: nothing is missing, unless it had read something', async () => {
  const both = (id, path) => [request(id, { path }), response(id)], files = Array.from({ length: 400 }, (_, i) => both(`file${i}`, `/src/${i}.ts`)).flat();
  const child = (parent, id) => ({ t: 'child', parent, id, at: 3 });
  await store.add([request('page'), request('front'), ...both('flags', '/flags'), ...files], 'run1');
  await store.add([child('front', 'flags')], 'run1');
  assert.equal(store.request('front').incomplete, false, 'without a database');

  store = new HistoryStore({ requests: 4, cells: 1_000 });
  await store.add([catalogOf(), request('front'), ...both('me', '/me'), select([{ id: 'u1', coins: 5 }], { requestId: 'me' })], 'run1');
  for (let i = 0; i < 6; i++) await store.add([...both(`other${i}`, `/other/${i}`), select([{ id: 'u2', coins: i }], { requestId: `other${i}` })], 'run1');
  assert.equal(store.request('me'), undefined);
  await store.add([child('front', 'me')], 'run1');
  assert.equal(store.request('front').incomplete, true, 'what it had read is gone');
});

test('events of two processes are ordered by time', async () => {
  await store.add([write(3, { at: 30 })], 'run1');
  await store.add([write(1, { at: 10 }), write(2, { at: 20 })], 'run1');
  assert.deepEqual(stored(), ['3', '2', '1']);
});

test('two requests write a cell at the same moment: the first read after them tells which write was the last', async () => {
  const one = write(20, { requestId: 'one', at: 100 }), two = write(40, { requestId: 'two', at: 112 });
  const read = (coins, at) => select([{ id: 'u1', coins }], { requestId: 'page', at });
  const after = async (...events) => {
    store = new HistoryStore();
    for (const event of [catalogOf(), ...events]) await store.add([event], 'run1');
    const writes = store.writes(cellOf());
    assert.ok(writes.every(({ at }, i) => i === 0 || at <= writes[i - 1].at), 'the times have the same order');
    return stored();
  };
  assert.deepEqual(await after(one, two), ['40', '20']);
  assert.deepEqual(await after(one, two, read(20, 150)), ['20', '40']);
  assert.deepEqual(await after(one, two, read(40, 150)), ['40', '20']);
  assert.deepEqual(await after(two, read(20, 150), one), ['20', '40'], 'a process may be late with what it tells');
  assert.deepEqual(await after(one, read(40, 150), two, read(40, 160)), ['40', '20']);
  assert.deepEqual(await after(one, two, read(20, 150), write(60, { requestId: 'three', at: 300 }), read(60, 400)), ['60', '20', '40']);
  // In one transaction the writes stay together.
  assert.deepEqual(await after(write(10, { requestId: 'one', at: 90, tx: 'tx1' }), { ...one, tx: 'tx1' }, tx('commit', 101), two, read(20, 150)), ['20', '10', '40']);

  assert.deepEqual(await after(one, two, read(40, 150), read(20, 900)), ['40', '20'], 'somebody else set it back later');
  assert.deepEqual(await after(one, two, read(7, 150), read(20, 900)), ['40', '20'], 'somebody else wrote in between');
  // As a page does right after a click: this request began when both were written.
  assert.deepEqual(await after(one, two, request('page', { at: 113 }), read(20, 115)), ['20', '40']);
  assert.deepEqual(await after(two, request('page', { at: 113 }), read(20, 115), one), ['20', '40']);
  assert.deepEqual(await after(one, two, request('page', { at: 113 }), read(40, 115), read(20, 900)), ['40', '20']);
  // Two processes can write down the same millisecond.
  const sameTime = request('page', { at: 112 });
  assert.deepEqual(await after(one, two, sameTime, read(20, 113)), ['20', '40']);
  assert.deepEqual(await after(one, two, sameTime, read(20, 113), read(40, 900)), ['20', '40'], 'somebody else set it back later');
  assert.deepEqual(await after(one, two, request('page', { at: 105 }), read(20, 115)), ['40', '20'], 'this read may have seen the cell between the two');
  assert.deepEqual(await after(one, { ...two, at: 130 }, read(20, 170)), ['40', '20'], 'the times are far enough apart');
  assert.deepEqual(await after(one, { ...two, requestId: 'one' }, read(20, 150)), ['40', '20'], 'one request knows its own order');
});

test('two requests write a cell at the same moment: a read that may have seen something else does not decide which write was the last, the next one does', async () => {
  const one = write(20, { requestId: 'one', at: 100 }), two = write(40, { requestId: 'two', at: 112 }), began = request('page', { at: 60 });
  const read = (coins, at, more) => select([{ id: 'u1', coins }], { requestId: 'page', at, ...more });
  const third = { requestId: 'three', at: 201, tx: 'tx3' }, own = { ...read(20, 201, third), text: 'update users set coins = 20 where id = $1 returning id, coins', params: ['u1'] };
  const after = async (...events) => {
    store = new HistoryStore();
    for (const event of [catalogOf(), request('three', { method: 'POST', at: 200 }), ...events]) await store.add([event], 'run1');
    return stored();
  };
  const later = [request('later', { at: 500 }), read(20, 501, { requestId: 'later' })];
  for (const [what, ...events] of [
    ['a slow query that began before both', began, one, two, read(20, 360)],
    ['what an UPDATE gave back that did not stay', one, two, own, tx('rollback', 203, { tx: 'tx3' })],
    ['what a transaction read of its own write that did not stay', one, two, { ...write(20), ...third }, read(20, 202, third), tx('rollback', 203, { tx: 'tx3' })],
    ['a transaction that keeps seeing what was there at its start', one, two, read(20, 250, { tx: 'tx4' })],
  ]) {
    assert.deepEqual(await after(...events), ['40', '20'], what);
    assert.deepEqual(await after(...events, ...later), ['20', '40'], `${what}, then a page that shows 20`);
  }
  assert.deepEqual((await after(one, two, { ...own, tx: null })).slice(1), ['40', '20'], 'what an UPDATE gave back, and it stayed');
  // It is decided once. What such a read tells in between does not open the question again.
  const decided = [one, two, request('page', { at: 150 }), read(20, 152)];
  assert.deepEqual(await after(...decided, read(20, 260, { tx: 'tx4' }), request('later', { at: 500 }), read(40, 501, { requestId: 'later' })), ['20', '40'], 'somebody else set it back later');
  // The read that decides came first, the writes are reported late.
  assert.deepEqual(await after(two, request('page', { at: 150 }), read(20, 152), read(20, 260, { tx: 'tx4' }), one), ['20', '40']);
});

test('a query that arrives before its catalog is processed when the catalog comes', async () => {
  store = new HistoryStore();
  await store.add([request('r1'), select([{ id: 'u1', coins: 20 }]), write(30, { tx: 'tx1', at: 3 }), tx('commit', 4)], 'run1');
  await store.add([catalogOf()], 'run2');                    // the same name in another command is another database
  assert.deepEqual([store.reads(['r1']), stored()], [[], []]);
  assert.equal(store.request('r1').queries.length, 2);
  await store.add([catalogOf()], 'run1');
  assert.deepEqual([values(store.reads(['r1'])), stored()], [['users.u1.coins=20', 'users.u1.coins=30', 'users.u1.id=u1'], ['30']]);
});

const field = (name, column = name, kind = 'scalar', type = 'text') => ({ name, column, kind, type, labels: null });
const models = { t: 'models', db: 'local', models: {
  User: { schema: null, table: 'users', fields: [field('id'), field('balance', 'coins'), field('orders', 'orders', 'object', 'Order')] },
  Order: { schema: null, table: 'orders', fields: [field('id'), field('total', 'coins'), field('user', 'user', 'object', 'User')] } } };
const objects = (result, { via = 'prisma', model = 'User', action = 'findMany', requestId = 'r1', at = 1, line = 1, ...more } = {}) => ({ t: 'objects', via, db: 'local', tx: null, model, action,
  args: {}, result, truncated: false, error: null, requestId, site: site(line), at, ...more });

test('the first catalog is waited for, but one that never comes holds nothing up after five seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  store = new HistoryStore();
  await store.add([request('r1'), write(20)], 'run1');
  const done = [];
  const wait = (name) => store.settled().then(() => done.push(name));
  const turn = () => new Promise((resolve) => { setImmediate(resolve); });
  const first = wait('first');
  t.mock.timers.tick(4_999);
  await turn();
  assert.deepEqual(done, []);
  t.mock.timers.tick(1);
  await first;
  await wait('second');                                      // at once: nothing moves the clock any more
  assert.deepEqual([done, stored()], [['first', 'second'], []]);
});

test('an operation of an ORM waits for its models too, and what the same request did later waits behind it', async () => {
  await store.add([request('r1'), objects([{ id: 'u1', balance: 20 }]), write(30, { at: 2 }), write(40, { at: 3, requestId: 'r2' })], 'run1');
  assert.deepEqual([values(store.reads(['r1'])), stored()], [[], ['40']]);
  await store.add([models], 'run1');
  assert.deepEqual([values(store.reads(['r1'])), stored()], [['users.u1.coins=20', 'users.u1.coins=30', 'users.u1.id=u1'], ['40', '30']]);
  assert.deepEqual(store.reads(['r1']).map(({ codeName }) => codeName), ['id', 'balance', 'balance']);
});

test('a database whose catalog never comes holds up nothing of the others, and the request that read from it says that something is missing', async () => {
  const elsewhere = (more) => sql('insert into events (kind) values ($1) returning id', ['x'], { db: 'analytics', fields: [{ name: 'id', codeName: null, tableId: 1, columnId: 1 }], rows: [['7']], ...more });
  await store.add([request('r1', { method: 'POST' }), elsewhere({ at: 1 }), write(7, { at: 2 }), elsewhere({ requestId: null, at: 3 }), write(8, { requestId: null, at: 4 }),
    request('page'), { t: 'child', parent: 'page', id: 'r1', at: 5 }, request('r2'), select([{ id: 'u1' }], { requestId: 'r2', at: 6 })], 'run1');
  assert.deepEqual(stored(), ['8', '7']);
  const known = (id) => [store.request(id).writes, store.request(id).truncated && store.request(id).incomplete];
  assert.deepEqual([known('r1'), known('page'), known('r2')], [[1, true], [1, true], [0, false]]);
  await store.add([catalogOf({ db: 'analytics', identity: 'other:6:1' })], 'run1');
  assert.deepEqual([known('r1'), known('page')], [[2, false], [2, false]]);

  // What brings nothing back is missing in no page: a line that every request writes into a log.
  store = new HistoryStore({ requests: 2_000, cells: 100 });
  const log = (requestId) => sql('insert into events (kind) values ($1)', ['x'], { db: 'analytics', requestId });
  const many = { t: 'objects', via: 'prisma', db: 'analytics', tx: null, model: 'Event', action: 'createMany', args: { data: [{ kind: 'x' }] }, result: { count: 1 }, truncated: false, error: null, requestId: 'r2', site: site(2), at: 1 };
  await store.add([catalogOf(), request('r1'), log('r1'), request('r2'), many, request('r3'), { ...many, action: 'create', result: { id: 7, kind: 'x' }, requestId: 'r3' }], 'run1');
  assert.deepEqual([known('r1'), known('r2'), known('r3')], [[0, false], [0, false], [0, true]]);
  await store.add(Array.from({ length: 50 }, () => log(null)), 'run1');                                            // more than may wait
  assert.deepEqual([known('r1'), known('r2'), known('r3'), store.forgotWrites], [[0, false], [0, false], [0, true], true]);
});

test('a relational query of Drizzle comes twice: it is one query, and every read is listed once', async () => {
  const both = (at) => [select([{ id: 'u1', coins: 20 }], { via: 'drizzle', names: { id: 'id', coins: 'balance' }, at }),
    objects([{ id: 'u1', balance: 20, orders: [{ id: 'o1', total: 5 }] }], { via: 'drizzle', at: at + 1 })];
  await store.add([models, request('r1'), ...both(1)], 'run1');
  assert.deepEqual(values(store.reads(['r1'])), ['orders.o1.coins=5', 'orders.o1.id=o1', 'users.u1.coins=20', 'users.u1.id=u1']);
  assert.deepEqual(store.request('r1').queries, [site(1)]);
  assert.equal(store.find('20', ['en'], ['r1']).fed.length, 1);
});

test('a join that repeats a row lists its cells once', async () => {
  await store.add([select([{ id: 'u1', coins: 20 }, { id: 'u1', coins: 20 }, { id: 'u2', coins: 20 }])], 'run1');
  assert.deepEqual(values(store.reads(['r1'])), ['users.u1.coins=20', 'users.u1.id=u1', 'users.u2.coins=20', 'users.u2.id=u2']);
});

test('a column added while the app runs is found after one refresh', async () => {
  const asked = [];
  store.askCatalog = (run, db) => new Promise((resolve) => { asked.push({ run, db, resolve }); });
  await store.add([request('r1'), select([{ id: 'u1', level: 7 }]), sql('update users set level = $1 where id = $2', [8, 'u1'], { at: 2 }), select([{ coins: 5 }], { requestId: 'r2' })], 'run1');
  assert.deepEqual(asked.map(({ run, db }) => [run, db]), [['run1', 'local']]);
  assert.deepEqual([store.reads(['r1']), store.reads(['r2']).length], [[], 1]);       // only what needs the answer waits
  await store.add([catalogOf({ columns: 5 })], 'run1');
  assert.deepEqual([values(store.reads(['r1'])), stored(cellOf('level'))], [['users.u1.id=u1', 'users.u1.level=7', 'users.u1.level=8'], ['8']]);
  asked[0].resolve();
  await store.add([select([{ id: 'u2', level: 9 }], { at: 3 })], 'run1');
  assert.deepEqual([asked.length, store.reads(['r1']).length], [1, 5]);
});

test('what stays unknown waits for one answer and is asked for every five seconds at most', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  let asked = 0;
  store.askCatalog = async () => { asked++; };
  const unknown = (at) => sql('insert into logs (note) values ($1)', ['x'], { at });
  const seen = () => store.tableWrites(cellOf()).map(({ at, table }) => [at, table]);
  const settled = async (count) => { for (let i = 0; i < 100 && seen().length < count; i++) await new Promise((resolve) => setImmediate(resolve)); };
  await store.add([unknown(1)], 'run1');
  await settled(1);
  await store.add([unknown(2), unknown(3)], 'run1');
  assert.deepEqual([asked, seen()], [1, [[3, null], [2, null], [1, null]]]);
  t.mock.timers.tick(5_000);
  await store.add([unknown(4)], 'run1');
  await settled(4);
  assert.deepEqual([asked, seen().length], [2, 4]);
});

test('the names that ended processes gave a database are forgotten when a new one comes, their events stay', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  store = new HistoryStore();
  const start = async (no) => {
    const db = `prisma:${no}`;
    await store.add([catalogOf({ db }), { ...models, db }, write(no, { db, at: no })], 'run1', `process ${no}`);
    return { end: () => store.connected(`process ${no}`, false), last: () => store.add([write(no, { db, at: no + 0.5 })], 'run1', `process ${no}`) };
  };
  const names = () => [...store.databases.values()].map(({ db }) => db);
  const [one, two] = [await start(1), await start(2)];
  one.end();
  await start(3);
  await one.last();                                          // came late: it can still be read
  assert.deepEqual([names(), stored()], [['prisma:1', 'prisma:2', 'prisma:3'], ['3', '2', '1', '1']]);
  assert.deepEqual(store.known('shop:5:1').map(({ db }) => db), ['prisma:2', 'prisma:3']);
  t.mock.timers.tick(5_000);
  two.end();
  await start(4);
  assert.deepEqual(names(), ['prisma:2', 'prisma:3', 'prisma:4']);
  t.mock.timers.tick(5_000);
  store.connected('process 2', true);                        // only its connection had been lost
  await start(5);
  assert.deepEqual([names(), stored()], [['prisma:2', 'prisma:3', 'prisma:4', 'prisma:5'], ['5', '4', '3', '2', '1', '1']]);
});

test('a name that is gone: nobody is asked under it, what it has told stays, and it can come back', async () => {
  store = new HistoryStore();
  const asked = [];
  store.askCatalog = (_run, db) => { asked.push(db); return new Promise(() => {}); };
  const tell = (...events) => store.add(events.map((event) => ({ ...event, db: 'prisma:1' })), 'run1', 'process 1');
  const known = () => store.known('shop:5:1').map(({ db }) => db);
  await tell(catalogOf(), models, write(1));
  assert.deepEqual(known(), ['prisma:1']);
  await tell({ t: 'gone' });
  assert.deepEqual([known(), stored()], [[], ['1']]);

  // The client was still busy when it was let go. Nobody can tell what is new in the database by now.
  await tell(write(2, { at: 2 }), select([{ id: 'u1', level: 7 }], { at: 3, requestId: 'r2' }));
  assert.deepEqual([known(), stored(), values(store.reads(['r2'])), asked], [[], ['2', '1'], ['users.u1.id=u1'], []]);

  await tell(models);
  assert.deepEqual(known(), []);                             // not before its catalog: only then the app can answer
  await tell(catalogOf());
  assert.deepEqual(known(), ['prisma:1']);
});

test('a name goes while a query waits for its next catalog: the query is processed at once', async () => {
  store.askCatalog = () => new Promise(() => {});
  await store.add([select([{ id: 'u1', level: 7 }])], 'run1');
  assert.deepEqual(values(store.reads(['r1'])), []);
  await store.add([{ t: 'gone', db: 'local' }], 'run1');
  assert.deepEqual(values(store.reads(['r1'])), ['users.u1.id=u1']);
});

test('another database takes over a name: what waits for a newer catalog of the old one is processed at once, and what comes waits for the first one of the new', async () => {
  const asked = [];
  store.askCatalog = (_run, db) => { asked.push(db); return new Promise(() => {}); };
  await store.add([write(1, { requestId: 'r0' }), select([{ id: 'u1', level: 7 }], { at: 2 })], 'run1', 'process 1');
  assert.deepEqual([asked, values(store.reads(['r1']))], [['local'], []]);
  await store.forgetCatalog('run1', 'local');
  assert.deepEqual([values(store.reads(['r1'])), store.known('shop:5:1')], [['users.u1.id=u1'], []]);

  await store.add([write(2, { at: 3, requestId: 'r2' })], 'run1', 'process 2');
  assert.deepEqual(stored(), ['1']);
  await store.add([catalogOf({ identity: 'shop:6:1' })], 'run1', 'process 2');
  assert.deepEqual([stored(), stored(cellOf('coins', 'u1', 'users', 'shop:6:1')), store.forgotWrites], [['1'], ['2'], false]);
  store.connected('process 2', false);
  assert.equal(store.known('shop:6:1').length, 1, 'process 1 uses the name too, although it has said nothing since');
  await store.forgetCatalog('run1', 'nobody has told of this one');
});

test('nobody can be asked for a catalog: the query is processed at once', async () => {
  await store.add([select([{ id: 'u1', level: 7 }])], 'run1');
  assert.deepEqual(values(store.reads(['r1'])), ['users.u1.id=u1']);
});

test('a request names every table and line that it wrote, once and in order: nothing that was rolled back, failed or changed no row', async () => {
  await store.add([request('page', { method: 'POST' }), request('save', { method: 'POST', path: '/api/orders' }), { t: 'child', parent: 'page', id: 'save', at: 1 },
    write(20, { requestId: 'save', at: 2, line: 5 }), write(30, { requestId: 'save', at: 3, line: 5 }),
    sql('insert into orders (coins) values ($1)', [7], { requestId: 'save', at: 4, line: 6, tx: 'tx1' }), write(40, { requestId: 'save', at: 5, line: 7, tx: 'tx1' }), tx('commit', 6),
    write(1, { requestId: 'save', at: 7, line: 8, tx: 'tx2' }), tx('rollback', 8, { tx: 'tx2' }), write(2, { requestId: 'save', at: 9, line: 9, rowCount: 0 }),
    write(3, { requestId: 'save', at: 10, line: 10, error: { code: '23514', message: 'no' } }), sql('call close_day()', [], { requestId: 'save', at: 11, line: 11 }), select([{ id: 'u1' }], { requestId: 'save', at: 12, line: 12 })], 'run1');
  const said = (id) => store.request(id).wrote.map(({ table, site }) => `${table?.table ?? 'unknown'}:${site.line}`);
  assert.deepEqual(said('save'), ['users:5', 'orders:6', 'users:7', 'unknown:11']);
  assert.deepEqual(said('page'), said('save'), 'and so does the request that led to it');
});

test('a server without the tool answered a child request, or the connection broke: the request tells the two apart, and so does the one that led to it', async () => {
  await store.add([request('page'), request('api'), request('other'), { t: 'child', parent: 'page', id: 'api', at: 2 }, { t: 'child', parent: 'api', id: null, unwatched: true, at: 3 },
    { t: 'child', parent: 'other', id: null, at: 4 }], 'run1');
  const said = ['page', 'api', 'other'].map((id) => { const { unanswered, unwatched } = store.request(id); return [unanswered, unwatched]; });
  assert.deepEqual(said, [[true, true], [true, true], [true, false]]);
});

test('a request includes the reads and writes of its child requests; the label comes from the outermost one', async () => {
  await store.add([
    request('page', { at: 1, method: 'POST', path: '/buy' }), request('api', { at: 2, method: 'POST', path: '/api/buy' }), request('deep', { at: 3, method: 'POST', path: '/api/pay' }),
    select([{ id: 'u1', coins: 50 }], { requestId: 'api', at: 4, line: 4 }), write(20, { requestId: 'deep', at: 5, line: 5 }),
    sql('update users set coins = 1 where id = 2', [], { requestId: 'deep', at: 6, line: 6, error: { code: '23514', message: 'no' } }),
    write(0, { requestId: 'deep', at: 7, line: 7, rowCount: 0 }),
    { t: 'child', parent: 'api', id: 'deep', at: 8 }, { t: 'child', parent: 'page', id: 'api', at: 9 }, { t: 'child', parent: 'api', id: null, at: 9 },
    response('deep', 500), click('page'), click('api', { clickId: 'other', label: 'No' }),
  ], 'run1');
  const { tableWrites, ...page } = store.request('page');
  assert.deepEqual(page, { id: 'page', run: 'run1', method: 'POST', path: '/buy', status: null, at: 1, tab: 'tab1', clickId: 'c1', label: 'Buy', writes: 1, rolledBack: null,
    queries: [site(4), site(5), site(6), site(7)], errors: [{ code: '23514', message: 'no', site: site(6), write: true }], truncated: false, incomplete: false, unanswered: true, unwatched: false,
    wrote: [{ table: { db: 'shop:5:1', schema: 'public', table: 'users' }, site: site(5) }] });
  assert.deepEqual(tableWrites.map(({ rows, key, requestId }) => ({ rows, key, requestId })), [{ rows: 0, key: { id: 'u1' }, requestId: 'deep' }]);
  assert.deepEqual(values(store.reads(['page'])), ['users.u1.coins=20', 'users.u1.coins=50', 'users.u1.id=u1']);
  const { label, status, unanswered, writes } = store.request('deep');
  assert.deepEqual({ label, status, unanswered, writes }, { label: 'Buy', status: 500, unanswered: false, writes: 1 });
  assert.deepEqual(values(store.reads(['deep'])), ['users.u1.coins=20']);
});

test('a request that only an unwatched part of the app knows is not there', async () => {
  await store.add([click('r9')]);
  assert.equal(store.request('r9'), undefined);
  assert.deepEqual([store.reads(['r9']), store.action('tab1')], [[], []]);
});

test('what a request wrote itself is among its reads, under the name the code uses', async () => {
  await store.add([select([{ id: 'u1', coins: 50 }], { names: { coins: 'balance', id: 'userId' }, requestId: 'r0' }), write(20, { at: 2 }),
    sql('update users set coins = $1 where id = $2 returning coins', [30, 'u1'], { at: 3, fields: [{ name: 'coins', codeName: null, tableId: 20_000, columnId: 2 }], rows: [[30]] }),
    write(40, { tx: 'tx1', at: 4 }), sql('update users set coins = coins + 1 where id = $1', ['u1'], { at: 5 }), remove('u1', { at: 6 })], 'run1');
  assert.deepEqual(store.reads(['r1']).map(({ value, stored, codeName, keyNames, fromWrite, at }) => ({ value, stored, codeName, keyNames, fromWrite, at })), [
    { value: 20, stored: '20', codeName: 'balance', keyNames: { id: 'userId' }, fromWrite: true, at: 2 },
    { value: 30, stored: '30', codeName: 'coins', keyNames: { id: 'id' }, fromWrite: true, at: 3 },
  ]);
});

test('every read has a number of its own, in the order of arrival', async () => {
  await store.add([select([{ id: 'u1', coins: 1 }, { id: 'u2', coins: 2 }]), select([{ id: 'u1' }], { requestId: 'r2' })], 'run1');
  const numbers = store.reads(['r1', 'r2']).map(({ no }) => no);
  assert.deepEqual([new Set(numbers).size, [...numbers].sort((a, b) => a - b)], [5, numbers]);
});

test('request 2,001 drops the oldest with its cells; 2,500 requests without a query drop nothing', async () => {
  const asks = (i) => [request(`q${i}`, { at: i }), select([{ id: `u${i}`, coins: i }], { requestId: `q${i}`, at: i }), response(`q${i}`)];
  const files = Array.from({ length: 2_500 }, (_, i) => [request(`file${i}`, { at: 5_000 + i }), response(`file${i}`)]).flat();
  await store.add(Array.from({ length: 2_000 }, (_, i) => asks(i)).flat(), 'run1');
  await store.add(files, 'run1');
  assert.ok(store.request('q0'));
  assert.deepEqual([store.request('file2199'), store.request('file2200')?.id], [undefined, 'file2200']);
  await store.add(asks(2_000), 'run1');
  assert.deepEqual([store.request('q0'), store.reads(['q0']), store.rowsWithKey('u0'), store.find('0', ['en'], ['q1']).older], [undefined, [], [], []]);
  assert.ok(store.request('q1') && store.request('q2000'));
  assert.equal(store.forgotWrites, false);
});

test('a request without a query stays as long as it runs, was clicked or led to one with a query', async () => {
  await store.add([request('slow'), request('clicked', { method: 'POST' }), response('clicked'), click('clicked'), request('page'), response('page'), request('api'),
    { t: 'child', parent: 'page', id: 'api', at: 2 }, select([{ id: 'u1' }], { requestId: 'api' }), request('done'), response('done')], 'run1');
  await store.add(Array.from({ length: 400 }, (_, i) => [request(`file${i}`), response(`file${i}`)]).flat(), 'run1');
  assert.deepEqual(['slow', 'clicked', 'page', 'done'].map((id) => store.request(id)?.id), ['slow', 'clicked', 'page', undefined]);
});

test('polled lists fill the cell limit: an older write stays', async () => {
  store = new HistoryStore({ requests: 2_000, cells: 500 });
  await store.add([catalogOf(), request('buy', { method: 'POST' }), write(20, { requestId: 'buy' }), request('first'), select([{ id: 'u1', coins: 20 }], { requestId: 'first' })], 'run1');
  const list = Array.from({ length: 50 }, (_, i) => ({ id: `u${i}`, coins: 100 + i, name: `n${i}` }));
  for (let i = 0; i < 20; i++) await store.add([request(`poll${i}`, { at: 2 + i }), select(list, { requestId: `poll${i}`, at: 2 + i })], 'run1');
  assert.deepEqual([stored(), store.forgotWrites], [['20'], false]);
  const known = (id) => [store.reads([id]).length, store.request(id).truncated];
  assert.deepEqual([known('first'), known('poll0'), known('poll19')], [[1, false], [0, false], [150, false]]);
  assert.deepEqual(values(store.find('20', ['en'], ['first']).fed), ['users.u1.coins=20']);           // the polls read another value
  assert.equal(store.find('107', ['en'], ['poll19']).fed.length, 1);
});

/** Two tabs load a page, then both ask for the same list again and again, the second one also for older orders. One value is new every time. */
async function poll(times) {
  const list = (coins) => Array.from({ length: 20 }, (_, i) => ({ id: `u${i}`, coins: i ? 1_000 + i : coins, name: `n${i}` }));
  const ask = (id, path, at, rows, line) => [request(id, { path, at }), select(rows, { requestId: id, at, line }), response(id, 200, at)];
  for (const tab of [1, 2]) await store.add(ask(`page${tab}`, '/dashboard', tab, [{ id: 'me', name: 'Ada', coins: 5_000 + tab }], 3), 'run1');
  const older = { id: 'old', coins: 7, name: 'n19' };
  for (let i = 0; i < times; i++) for (const tab of [1, 2]) await store.add(ask(`poll${tab}.${i}`, '/api/orders', 10 * i + 10 + tab, [...list(20_000 + i), ...(tab === 2 ? [older] : [])], 9), 'run1');
  return [1, 2].map((tab) => [`page${tab}`, ...Array.from({ length: 30 }, (_, i) => `poll${tab}.${times - 1 - i}`)]);       // the page keeps its newest requests
}

for (const [what, limits] of [['cells', { requests: 2_000, cells: 1_500 }], ['requests', { requests: 60, cells: 100_000 }]]) {
  test(`two tabs ask for a list again and again until the ${what} run out: each page still finds what it read first and last`, async () => {
    store = new HistoryStore(limits);
    await store.add([catalogOf(), request('buy', { method: 'POST' }), write(20, { requestId: 'buy' })], 'run1');
    const pages = await poll(300);
    for (const [i, page] of pages.entries()) {
      const found = (text) => new Set(values(store.find(text, ['en'], page).fed));
      assert.deepEqual([found(String(5_001 + i)), found('Ada')], [new Set([`users.me.coins=${5_001 + i}`]), new Set(['users.me.name=Ada'])]);
      assert.deepEqual([found('20299'), found('1019')], [new Set(['users.u0.coins=20299']), new Set(['users.u19.coins=1019'])]);
      assert.deepEqual(found('n19'), new Set(['users.u19.name=n19', ...(i ? ['users.old.name=n19'] : [])]), 'not what only the other tab read');
      assert.ok(page.every((id) => !store.request(id)?.truncated), 'nothing is missing');
    }
    assert.deepEqual([stored(), store.forgotWrites], [['20'], false]);
  });
}

test('one tab loaded its list once, another one asks for it all the time: the first page did read what both have', async () => {
  store = new HistoryStore({ requests: 2_000, cells: 500 });
  const ask = (id, at, coins, tab) => [request(id, { path: '/api/orders', at }), ...(tab ? [click(id, { tab, clickId: id })] : []),
    select(Array.from({ length: 20 }, (_, i) => ({ id: `u${i}`, name: `n${i}`, coins: i ? i : coins })), { requestId: id, at })];
  await store.add([catalogOf(), ...ask('before', 1, 10), ...ask('once', 2, 20), ...ask('clicked', 3, 20, 'tab1')], 'run1');
  for (let i = 0; i < 50; i++) await store.add(ask(`poll${i}`, 10 + i, 30), 'run1');
  const find = (text, id) => Object.values(store.find(text, ['en'], [id])).map((reads) => new Set(values(reads)));
  assert.equal(store.reads(['once']).some(({ value }) => value === 'n7'), false);
  assert.deepEqual(find('n7', 'once'), [new Set(['users.u7.name=n7']), new Set()]);
  assert.deepEqual(find('20', 'once'), [new Set(['users.u0.coins=20']), new Set()]);
  assert.deepEqual(find('10', 'once')[0], new Set(['users.u10.coins=10']));     // not the older value of u0: only an earlier request read it
  assert.equal(store.reads(['clicked']).length, 60);         // another tab, as far as the history knows
});

/** A page and what it has read. `rows`: of `table`. */
const load = (id, path, at, rows = [{ id: 'u1', coins: at }], { table, method } = {}) =>
  [request(id, { method, path, at }), select(rows, { table, requestId: id, at }), response(id, 200, at)];
const others = (from, count) => Array.from({ length: count }, (_, i) => load(`other${from + i}`, `/orders/${from + i}`, from + i)).flat();

test('a request was forgotten after it had read something: the history says so, unless the page asked for the same again', async () => {
  store = new HistoryStore({ requests: 20, cells: 100_000 });
  await store.add([catalogOf(), ...load('page', '/dashboard', 1), request('outer', { path: '/server', at: 2 }), ...load('inner', '/api/me', 3), { t: 'child', parent: 'outer', id: 'inner', at: 3 },
    request('track', { method: 'POST', path: '/api/track', at: 4 }), click('track'), response('track', 200, 4)], 'run1');
  const known = () => ['page', 'outer', 'track', 'never'].map((id) => [store.request(id)?.id, store.forgot([id])]);
  assert.deepEqual(known(), [['page', false], ['outer', false], ['track', false], [undefined, false]]);
  await store.add(others(10, 20), 'run1');
  assert.deepEqual(known(), [[undefined, true], [undefined, true], [undefined, false], [undefined, false]], 'one that read nothing is not missed');
  await store.add(load('again', '/dashboard', 50), 'run1');
  assert.deepEqual([['page', 'again'], ['page', 'other29'], ['other29', 'again']].map((ids) => store.forgot(ids)), [false, true, false]);
  await store.add(others(60, 20), 'run1');
  assert.equal(store.forgot(['page', 'again']), true);
});

test('whether a request ever came here: the forgotten ones too, until there were too many of them', async () => {
  store = new HistoryStore({ requests: 20, cells: 100_000 });
  await store.add([click('named'), request('page'), response('page'), request('outer', { path: '/server' }), ...load('inner', '/api/me', 3), { t: 'child', parent: 'outer', id: 'inner', at: 3 }], 'run1');
  const heard = () => ['never', 'named', 'page', 'outer', 'inner'].map((id) => store.heardOf(id));
  assert.deepEqual(heard(), [false, false, true, true, true]);
  const files = (from, count, more) => Array.from({ length: count }, (_, i) => [{ ...request(`file${from + i}`, { path: `/${from + i}` }), ...more }, response(`file${from + i}`)]).flat();
  await store.add([...files(0, 1_000, { asset: true }), ...others(10, 40)], 'run1');           // no page knows the id of an asset
  assert.deepEqual([['page', 'outer', 'inner'].map((id) => store.request(id)), heard()], [[undefined, undefined, undefined], [false, false, true, true, true]]);
  await store.add(files(1_000, 600), 'run1');
  assert.deepEqual([store.heardOf('never'), store.heardOf('file1290')], [null, true], 'nobody can tell any more');
  assert.equal(pageOf(store, ['never']).older, false);
  assert.equal(pageOf(store, ['never']).incomplete, true);
});

test('a request of this command that did not come yet is on its way, one of an earlier command never came', async () => {
  const run = 'c0ffee00-1111-4222-8333-444455556666', id = (first) => `${first}-aaaa-4bbb-8ccc-ddddeeeeffff`;
  await store.add([request(id('c0ffee00'))], run);
  const other = id('c0ffee00').replace('aaaa', 'bbbb');
  assert.deepEqual([id('c0ffee00'), other, id('0badcafe')].map((one) => store.heardOf(one)), [true, null, false]);
  assert.deepEqual([other, id('0badcafe')].map((one) => { const { older, incomplete } = pageOf(store, [one]); return [older, incomplete]; }), [[false, true], [true, true]]);
});

test('one function sends every query, and that shows only after the first request was forgotten: the same request again still replaces it', async () => {
  store = new HistoryStore({ requests: 20, cells: 100_000 });
  const asks = (id, path, table, line) => [request(id, { path }), { ...select([{ id: 'u1', coins: 20 }], { table, requestId: id }),
    stack: [{ file: 'lib/db.ts', line: 3, spot: 'query' }, { file: `app${path}/route.ts`, line, spot: path }] }, response(id)];
  await store.add([catalogOf(), ...asks('page', '/api/me', 'users', 5), ...others(0, 40)], 'run1');
  assert.deepEqual([store.request('page'), store.forgot(['page'])], [undefined, true]);
  await store.add([...asks('orders', '/api/orders', 'orders', 7), ...asks('again', '/api/me', 'users', 5)], 'run1');
  assert.deepEqual(store.request('again').queries, [{ file: 'app/api/me/route.ts', line: 5 }]);
  assert.equal(store.forgot(['page', 'again']), false);
});

test('a request that led to a forgotten one says that something is missing', async () => {
  store = new HistoryStore({ requests: 20, cells: 100_000 });
  const inner = (i) => [...load(`inner${i}`, '/api/me', 2 + i), { t: 'child', parent: 'outer', id: `inner${i}`, at: 2 + i }];
  await store.add([catalogOf(), request('outer', { method: 'POST', path: '/server' }), write(5, { requestId: 'outer' }), ...inner(0)], 'run1');
  assert.equal(store.request('outer').incomplete, false);
  for (let i = 1; i < 30; i++) await store.add(inner(i), 'run1');
  assert.deepEqual([store.request('inner0'), store.request('outer').incomplete], [undefined, true]);
});

test('ten times as many forgotten requests are remembered as requests, and those that came again later go first', async () => {
  store = new HistoryStore({ requests: 20, cells: 100_000 });
  await store.add([catalogOf(), ...load('page1', '/dashboard', 1), ...load('page2', '/dashboard', 2), ...others(10, 40)], 'run1');
  const polls = Array.from({ length: 1_000 }, (_, i) => `poll${i}`), remembered = (ids) => ids.filter((id) => store.forgot([id])).length;
  for (const [i, id] of polls.entries()) await store.add(load(id, '/api/orders', 100 + i), 'run1');
  assert.deepEqual([store.forgot(['page1']), store.forgot(['page2']), store.forgot(['other10'])], [true, true, true]);
  assert.ok(remembered(polls) > 100 && remembered(polls) < 200, `${remembered(polls)} polls`);
  const ids = Array.from({ length: 1_000 }, (_, i) => `other${2_000 + i}`);
  await store.add(others(2_000, 1_000), 'run1');
  assert.ok(remembered(ids) >= 180 && remembered(ids) <= 200, `${remembered(ids)} others`);
});

/** The page shows "716", the coins of a user, written at line 7. An order has 716 too, written at line 99. What does the card say? */
async function about716(requestIds) {
  const shown = { text: '716', locales: ['en'], evidence: [], rowHints: [], rival: false, literal: false, cut: false, origin: null };
  const card = await answerPage({ store, readNow: async () => ({ stored: '716' }), root: () => null }, 'card', { requestIds, shown, label: 'Coins', page: '/dashboard', lang: 'en' });
  return [card.source.kind, card.writes.map(({ site: { line } }) => line), cardView(card, 'en').notes];
}
const BOTH = ['candidates', [], []], LACKING = ['missing', [], ['I do not have everything the page read.']];
const written = [catalogOf(), write(716, { requestId: null, at: 1, line: 7 }), sql('update orders set coins = $1 where id = $2', [716, 'o16'], { requestId: null, at: 2, line: 99 })];
const dashboard = (id, at) => load(id, '/dashboard', at, [{ id: 'u1', coins: 716 }]);
const orders = (id, at) => load(id, '/api/orders', at, Array.from({ length: 20 }, (_, n) => ({ id: `o${n}`, coins: 700 + n, name: `n${n}` })), { table: 'orders' });
const saves = (requestId, at) => write(at, { id: 'visit', requestId, at });

test('the tool was started after the page was opened: the card says so, and does not take a later answer for its source', async () => {
  const shown = { text: '716', locales: ['en'], evidence: [], rowHints: [], rival: false, literal: false, cut: false, origin: null };
  const ask = async (requestIds, lang = 'en', late = false) => {
    const card = await answerPage({ store, readNow: async () => ({ stored: '716' }), root: () => null }, 'card', { requestIds, shown, label: 'Coins', page: '/dashboard', lang }, late);
    return [...cardView(card, lang).lines.map(({ text }) => text), ...cardView(card, lang).notes, ...cardPrompt(card, lang).split('\n').filter((line) => /But Why|everything/.test(line))];
  };
  const reload = 'But Why was started after this page was opened. Reload the page.', reloadTr = 'But Why bu sayfa açıldıktan sonra başladı. Sayfayı yenile.';
  assert.deepEqual(await ask(['page', 'list']), [reload, `Source: ${reload}`]);
  assert.deepEqual(await ask(['page', 'list'], 'tr'), [reloadTr, `Kaynak: ${reloadTr}`]);
  await store.add([...written, ...orders('later', 20)], 'run1');
  assert.deepEqual(await ask(['page', 'list', 'later']), [reload, `Source: ${reload}`]);
  assert.deepEqual(await about716(['later']), ['weak', [99], []], 'a page that was opened later');
  const lacking = ['I did not find this value in what the page read.', 'I do not have everything the page read.', 'I do not have everything the page read.'];
  assert.deepEqual(await ask(['page', 'later'], 'en', true), lacking, 'its request may still be on the way');
  assert.deepEqual(await ask(['later', 'elsewhere']), lacking, 'the page asked a server that reports to another collector');

  // Vite sends hundreds of files after its page, which asks the database for nothing.
  await store.add([request('vite'), response('vite'), ...Array.from({ length: 400 }, (_, i) => [{ ...request(`file${i}`), asset: true }, response(`file${i}`)]).flat()], 'run1');
  assert.equal(store.request('vite'), undefined);
  assert.deepEqual(await ask(['vite']), ['I did not find this value in what the page read.']);
  assert.deepEqual(await about716(['vite', 'later']), ['weak', [99], []]);
});

test('every request saves something, and two tabs ask for a list again and again: what the page read first stays', async () => {
  store = new HistoryStore({ requests: 60, cells: 100_000 });
  await store.add([...written, ...dashboard('page1', 11), saves('page1', 11), ...dashboard('page2', 12), saves('page2', 12)], 'run1');
  for (let i = 0; i < 1_000; i++) for (const tab of [1, 2]) await store.add([...orders(`poll${tab}.${i}`, 20 + i), saves(`poll${tab}.${i}`, 20 + i)], 'run1');
  for (const tab of [1, 2]) assert.deepEqual(await about716([`page${tab}`, ...Array.from({ length: 30 }, (_, i) => `poll${tab}.${970 + i}`)]), BOTH);
});

test('the first request of a page was forgotten: a later one with the same number is not taken for its source', async () => {
  store = new HistoryStore({ requests: 60, cells: 100_000 });
  await store.add([...written, ...dashboard('page', 11)], 'run1');
  await store.add(orders('list', 12), 'run1');
  assert.deepEqual(await about716(['page', 'list']), BOTH);
  for (let i = 0; i < 80; i++) await store.add([request(`save${i}`, { method: 'POST', path: '/api/row', at: 20 + i }), saves(`save${i}`, 20 + i)], 'run1');
  await store.add(orders('later', 200), 'run1');
  assert.equal(store.request('page'), undefined);
  assert.deepEqual(await about716(['page', 'list', 'later']), LACKING);
  assert.deepEqual((await about716(['list', 'later'])).slice(0, 2), ['weak', [99]], 'a page that has read nothing else');
});

/** Two loads of a page, and an import that goes on until the "716" of the first one is kept only as that of the second one. `more`: also done by the first one. */
async function loadTwice(limits, ...more) {
  store = new HistoryStore(limits);
  const rows = [...Array.from({ length: 99 }, (_, n) => ({ id: `a${n}`, coins: n })), { id: 'u1', coins: 716 }];
  await store.add([...written, ...load('page1', '/dashboard', 11, rows), ...more, ...load('page2', '/dashboard', 12, rows), ...orders('list', 13), request('import', { method: 'POST', path: '/api/import', at: 14 })], 'run1');
  let row = 0;
  const has = (id) => store.reads([id]).some(({ value }) => value === 716);
  const saveUntilGone = async (id) => { while (has(id) && row < 3_000) await store.add([write(row, { id: `row${row++}`, requestId: 'import', at: 100 })], 'run1'); };
  await saveUntilGone('page1');
  assert.deepEqual([has('page1'), has('page2'), await about716(['page1', 'list'])], [false, true, BOTH]);
  return { has, saveUntilGone };
}

test('a later request stood in for an earlier one, and loses what both have read: neither page has everything', async () => {
  const { has, saveUntilGone } = await loadTwice({ requests: 2_000, cells: 1_000 });
  await saveUntilGone('page2');
  await store.add(orders('later', 200), 'run1');
  assert.equal(has('page2'), false);
  for (const page of ['page1', 'page2']) assert.deepEqual([store.request(page).incomplete, await about716([page, 'later'])], [true, LACKING]);
});

test('a later request stood in for an earlier one, and is forgotten: the page of the earlier one does not have everything', async () => {
  await loadTwice({ requests: 60, cells: 1_000 }, saves('page1', 11));
  await store.add(Array.from({ length: 60 }, (_, i) => load(`other${i}`, `/orders/${i}`, 100 + i, [{ id: `o${i}` }])).flat(), 'run1');
  await store.add(orders('later', 200), 'run1');
  assert.equal(store.request('page2'), undefined);
  assert.deepEqual([store.request('page1')?.incomplete, await about716(['page1', 'later'])], [true, LACKING]);
});

test('the request that led to a later one is forgotten: nothing stands in any more for what the earlier one has read', async () => {
  const rows = [...Array.from({ length: 99 }, (_, n) => ({ id: `a${n}`, coins: n })), { id: 'u1', coins: 716 }];
  const page = (n, at) => [...load(`page${n}`, '/dashboard', at, [{ id: 'me', coins: 1 }]), request(`inner${n}`, { path: '/api/me', at }), { t: 'child', parent: `page${n}`, id: `inner${n}`, at }, ...load(`inner${n}`, '/api/me', at, rows).slice(1)];
  store = new HistoryStore({ requests: 60, cells: 1_000 });
  await store.add([...written, ...page(1, 11), saves('page1', 11), saves('inner1', 11), ...page(2, 12), ...orders('list', 13)], 'run1');
  const has = (id) => store.reads([id]).some(({ value }) => value === 716);
  for (let i = 0; has('page1') && i < 3_000; i++) await store.add([write(i, { id: `row${i}`, requestId: null, at: 100 })], 'run1');
  assert.deepEqual([has('page2'), store.request('page1').incomplete, await about716(['page1', 'list'])], [true, false, BOTH]);
  for (let i = 0; store.request('page2'); i++) await store.add(load(`other${i}`, `/orders/${i}`, 100 + i, [{ id: `o${i}` }]), 'run1');
  assert.deepEqual([has('inner2'), store.request('page1')?.incomplete], [true, true]);
});

test('nothing was read twice: the oldest reads go, and their request says so. Rows that never came are something else', async () => {
  store = new HistoryStore({ requests: 2_000, cells: 100 });
  const page = (i) => [request(`q${i}`, { path: `/orders/${i}`, at: i }), select(Array.from({ length: 20 }, (_, n) => ({ id: `u${i}.${n}`, coins: n })), { requestId: `q${i}`, at: i, truncated: i === 2 })];
  await store.add([catalogOf(), ...page(0), ...page(1), ...page(2)], 'run1');
  const known = (id) => [store.reads([id]).length, store.request(id).truncated, store.request(id).incomplete];
  assert.deepEqual([known('q0'), known('q1'), known('q2')], [[10, true, true], [40, false, false], [40, true, false]]);

  const shown = { text: 'nowhere', locales: ['en'], evidence: [], rowHints: [], rival: false, literal: false, cut: false, origin: null };
  const card = await answerPage({ store, readNow: async () => ({ gone: true }), root: () => null }, 'card', { requestIds: ['q0'], shown, label: '', page: '/', lang: 'en' });
  const said = (lang, incomplete) => [cardView({ ...card, incomplete }, lang).notes, cardPrompt({ ...card, incomplete }, lang).split('\n')];
  for (const [lang, forgotten, cut] of [['en', 'I do not have everything the page read.', 'I could only look at the first 200 rows of the list.'],
    ['tr', 'Sayfanın okuduklarının hepsi bende yok.', 'Listenin yalnız ilk 200 satırına bakabildim.']]) {
    for (const [incomplete, sentence, other] of [[true, forgotten, cut], [false, cut, forgotten]]) for (const text of said(lang, incomplete)) assert.ok(text.includes(sentence) && !text.includes(other), text.join('\n'));
  }
});

test('what a request read of a cell before it wrote it stays, also when it does so again and again', async () => {
  store = new HistoryStore({ requests: 2_000, cells: 500 });
  await store.add([catalogOf()], 'run1');
  for (let i = 0; i < 120; i++) await store.add([request(`r${i}`, { method: 'POST', path: '/api/buy', at: i }), select([{ id: 'u1', coins: 50, name: 'Ada' }], { requestId: `r${i}`, at: i }),
    write(20, { requestId: `r${i}`, at: i })], 'run1');
  assert.deepEqual([values(store.reads(['r0'])), store.forgotWrites], [['users.u1.coins=20', 'users.u1.coins=50'], false]);
});

test('a request whose writes are forgotten before its reads: the reads go later', async () => {
  store = new HistoryStore({ requests: 2_000, cells: 100 });
  await store.add([catalogOf(), request('r1', { method: 'POST' }), write(20), select([{ id: 'u1', coins: 20 }]), ...Array.from({ length: 100 }, (_, i) => write(i, { id: `w${i}`, requestId: null, at: 2 }))], 'run1');
  assert.deepEqual([stored(), store.reads(['r1']).length], [[], 3], 'its reads are the newest');
  for (let i = 0; i < 20; i++) await store.add([request(`q${i}`, { path: `/${i}`, at: 3 }), select(Array.from({ length: 10 }, (_, n) => ({ id: `o${i}.${n}`, coins: n })), { table: 'orders', requestId: `q${i}`, at: 3 })], 'run1');
  assert.deepEqual([store.reads(['r1']).length, store.request('r1').incomplete], [0, true]);
});

test('only writes are left to forget: the oldest go, and the history says so', async () => {
  store = new HistoryStore({ requests: 2_000, cells: 10 });
  await store.add([catalogOf(), ...Array.from({ length: 12 }, (_, i) => write(i, { requestId: null, at: i }))], 'run1');
  assert.deepEqual([stored().length, stored().at(-1), store.forgotWrites], [10, '2', true]);
});

for (const [what, limits, idOf] of [
  ['one request', { requests: 2_000, cells: 1_000 }, () => 'import'],
  ['a script', { requests: 2_000, cells: 1_000 }, () => null],
  ['many requests', { requests: 100, cells: 100_000 }, (i) => `import${i}`],
]) {
  test(`${what} has filled the history with writes: it keeps what the next pages read, and the newest writes`, async () => {
    store = new HistoryStore(limits);
    await store.add([catalogOf(), ...Array.from({ length: 1_200 }, (_, i) => i).flatMap((i) => [...(idOf(i) ? [request(idOf(i), { method: 'POST' })] : []), write(i, { id: `u${i}`, requestId: idOf(i), at: 2 + i / 1_000 })])], 'run1');
    const coins = (i) => 5_000 + 100 * i, isThere = (i) => {
      assert.deepEqual(values(store.find(String(coins(i)), ['en'], [`page${i}`]).fed), [`orders.o${i}.0.coins=${coins(i)}`]);
      assert.equal(store.request(`page${i}`).incomplete, false);
    };
    for (let i = 0; i < 40; i++) {
      const rows = Array.from({ length: 30 }, (_, n) => ({ id: `o${i}.${n}`, coins: coins(i) + n }));
      await store.add([request(`page${i}`, { path: `/orders/${i}`, at: 10 + i }), select(rows, { table: 'orders', requestId: `page${i}`, at: 10 + i })], 'run1');
      for (const page of [i - 2, i - 1, i]) if (page >= 0) isThere(page);
    }
    assert.deepEqual([stored(cellOf('coins', 'u1199')), store.forgotWrites], [['1199'], true]);
  });
}

test('find: older has nothing from the run of another project', async () => {
  await store.add([catalogOf()], 'run2');
  await store.add([request('mine'), select([{ id: 'u1', coins: 20 }], { requestId: 'mine' }), select([{ id: 'u2', coins: 20 }], { requestId: 'before' }),
    select([{ id: 'u1', coins: 20 }], { requestId: 'before' }), select([{ id: 'u5', coins: 20 }], { requestId: null })], 'run1');
  await store.add([select([{ id: 'u3', coins: 20 }], { requestId: 'other' })], 'run2');
  const { fed, older } = store.find('20', ['en'], ['mine']);
  assert.deepEqual([values(fed), values(older)], [['users.u1.coins=20'], ['users.u2.coins=20', 'users.u5.coins=20']]);
  assert.deepEqual(store.find('20', ['en'], ['nobody']), { fed: [], older: [] });
});

test('a delete of 0 rows is fine only if the row was seen deleted', async () => {
  const none = (id, more) => remove(id, { rowCount: 0, ...more });
  await store.add([request('twice', { method: 'POST' }), none('u1', { requestId: 'twice', at: 5 }), request('wrong', { method: 'POST' }), none('u2', { requestId: 'wrong', at: 5 }),
    request('save', { method: 'POST' }), write(1, { requestId: 'save', at: 5, rowCount: 0 })], 'run1');
  const fine = (id) => store.request(id).tableWrites.map(({ zeroIsFine }) => zeroIsFine);
  assert.deepEqual([fine('twice'), fine('wrong'), fine('save')], [[false], [false], [false]]);
  await store.add([remove('u1', { requestId: 'first', at: 4 }), remove('u2', { requestId: 'later', at: 6 })], 'run1');       // the report of another process comes late
  assert.deepEqual([fine('twice'), fine('wrong'), fine('save')], [[true], [false], [false]]);
});

test('a delete of 0 rows is not fine if the row was there again', async () => {
  const twice = async (id, ...between) => {
    await store.add([remove(id, { requestId: 'first', at: 1 }), ...between, request(`not ${id}`, { method: 'POST' }), remove(id, { requestId: `not ${id}`, at: 9, rowCount: 0 })], 'run1');
    return store.request(`not ${id}`).tableWrites.map(({ zeroIsFine }) => zeroIsFine);
  };
  const create = (id, more) => sql('insert into users (id, coins) values ($1, $2)', [id, 5], { requestId: 'again', at: 3, ...more });
  assert.deepEqual(await twice('u1', create('u1')), [false]);
  assert.deepEqual(await twice('u2', write(7, { id: 'u2', at: 3 })), [false]);                   // nobody saw who created it, but it was changed
  assert.deepEqual(await twice('u3', remove('u3', { tx: 'tx1', at: 3 }), create('u3', { tx: 'tx1', at: 4 }), tx('commit', 5)), [false]);
  assert.deepEqual(await twice('u4', create('u4'), remove('u4', { requestId: 'second', at: 6 })), [true]);
});

test('rows are found by any part of their key, with the values last seen', async () => {
  const members = { ...catalogOf({ tables: ['members'] }) };
  members.columns = members.columns.map((column) => ({ ...column, primaryKey: ['id', 'name'].includes(column.column) }));
  await store.add([select([{ id: 'u1', coins: 50 }], { names: { coins: 'balance' }, at: 1 }), select([{ id: 'u1', coins: 40 }], { at: 3 }), select([{ id: 'u1', coins: 10 }], { at: 2 }),
    select([{ id: 'u1' }], { table: 'orders' })], 'run1');
  await store.add([members, select([{ id: 'u1', name: 'team', coins: 3 }])], 'run2');
  const rows = store.rowsWithKey('u1').map(({ table, key, values }) => ({ table: table.table, key, values }));
  assert.deepEqual(rows, [
    { table: 'users', key: { id: 'u1' }, values: { id: 'u1', balance: 40, coins: 40 } },
    { table: 'orders', key: { id: 'u1' }, values: { id: 'u1' } },
    { table: 'members', key: { id: 'u1', name: 'team' }, values: { id: 'u1', name: 'team', coins: 3 } },
  ]);
  assert.deepEqual([store.rowsWithKey('team').length, store.rowsWithKey('nobody')], [1, []]);
});

test('writes whose row is not known: by table, also those of an unknown table of the same database', async () => {
  await store.add([catalogOf({ db: 'second', identity: 'other:6:1' })], 'run1');
  await store.add([sql('update users set coins = 0', [], { at: 1, rowCount: 5 }), sql('update orders set coins = 0', [], { at: 2, rowCount: 5 }), sql('call daily()', [], { at: 3, rowCount: null }),
    sql('call daily()', [], { at: 4, rowCount: null, db: 'second' }), sql('update users set coins = 0', [], { at: 5, rowCount: 0 }),
    sql('update users set name = $1', ['x'], { at: 6, rowCount: 2, tx: 'tx1' }), sql('update users set coins = 1', [], { at: 7, rowCount: 5 }), tx('commit', 8)], 'run1');
  assert.deepEqual(store.tableWrites({ db: 'shop:5:1', schema: 'public', table: 'users' }).map(({ at, table, columns }) => [at, table?.table ?? null, columns]),
    [[8, 'users', ['name']], [7, 'users', ['coins']], [3, null, null], [1, 'users', ['coins']]]);
});

test('the last action: every request of the newest click that sent something', async () => {
  const ids = () => store.action('tab1').map(({ id }) => id);
  await store.add([request('auto', { at: 1, method: 'POST' }), click('auto', { clickId: null, label: null }), request('auto2', { at: 2, method: 'PUT' }), click('auto2', { clickId: null, label: null })], 'run1');
  assert.deepEqual(ids(), ['auto2']);
  await store.add([request('buy', { at: 3, method: 'POST' }), click('buy'), request('log', { at: 4, method: 'POST' }), click('log'), request('list', { at: 5 }), click('list'),
    request('open', { at: 6 }), click('open', { clickId: 'c2' }), request('auto3', { at: 7, method: 'POST' }), click('auto3', { clickId: null }),
    request('else', { at: 8, method: 'POST' }), click('else', { tab: 'tab2', clickId: 'c3' })], 'run1');
  assert.deepEqual(ids(), ['buy', 'log', 'list']);
  assert.deepEqual(store.action('nobody'), []);
});

test('an event that cannot be read does not stop the ones after it', async (t) => {
  t.mock.method(process, 'emitWarning', () => {});
  await store.add([request('r1'), { ...select([{ id: 'u1' }]), rows: null }, write(20)], 'run1');
  assert.deepEqual([stored(), store.request('r1').truncated], [['20'], true]);
});

test('a key that ignores case names the row that was met before in these letters, but not after it may be gone and back in other ones', async () => {
  const blind = catalogOf();
  for (const column of blind.columns) if (column.column === 'id') column.type = 'citext';
  const met = select([{ id: 'u1', coins: 5 }], { at: 10 }), later = (more) => write(7, { at: 30, ...more });
  const again = (more) => sql("insert into users (id, coins) values ('U1', 1)", [], { at: 21, ...more });
  const told = async (...events) => {
    store = new HistoryStore();
    await store.add([blind, request('r1', { method: 'POST' }), ...events], 'run1');
    return stored();
  };
  assert.deepEqual(await told(later()), [], 'never met');
  assert.deepEqual(await told(met, later()), ['7']);
  assert.deepEqual(await told(met, sql('delete from users where coins < 9', [], { at: 20 }), met, later()), [], 'the first look was before');
  assert.deepEqual(await told(met, sql('delete from users where coins < 9', [], { at: 20 }), request('r2', { at: 24 }), { ...met, requestId: 'r2', at: 25 }, later()), ['7'], 'seen again');
  assert.deepEqual(await told(met, remove('u1', { at: 20 }), again(), later()), [undefined], 'its own end');
  assert.deepEqual(await told(met, sql('delete from orders', [], { at: 20 }), later()), ['7'], 'another table');
  assert.deepEqual(await told(met, sql('delete from users', [], { at: 20, rowCount: 3 }), again(), later()), [], 'all rows');
  assert.deepEqual(await told(met, sql('truncate users', [], { at: 20, rowCount: null }), again(), later()), [], 'truncate');
  assert.deepEqual(await told(met, sql('update users set id = upper(id)', [], { at: 20, rowCount: 3 }), later()), [], 'other keys');
  assert.deepEqual(await told(met, sql('update users set coins = 0', [], { at: 20, rowCount: 3 }), later()), ['7'], 'a write that takes no row away');
  const inside = { tx: 'tx1' };
  assert.deepEqual(await told(met, sql('delete from users', [], { at: 20, rowCount: 3, ...inside }), again(inside), later(inside), tx('commit', 40)), [], 'in a transaction that is still open');
  assert.deepEqual(await told(sql("insert into users (id, coins) values ('u1', 1)", [], { at: 5, ...inside }), select([{ id: 'u1', coins: 1 }], { at: 6, ...inside }), tx('rollback', 8), again(), later()), [], 'it was never saved');
});

test('a key that ignores case: a row that was read inside a transaction is met too, as drivers of Python begin one before every query', async () => {
  const blind = catalogOf();
  for (const column of blind.columns) if (column.column === 'id') column.type = 'citext';
  const read = (more) => select([{ id: 'u1', coins: 5 }], { at: 10, tx: 'tx1', ...more }), gone = sql('delete from users where coins < 9', [], { at: 20 }), later = write(7, { at: 30 });
  const told = async (...events) => {
    store = new HistoryStore();
    await store.add([blind, request('r1', { method: 'POST' }), ...events], 'run1');
    return stored();
  };
  assert.deepEqual(await told(read(), tx('rollback', 11), later), ['7'], 'the transaction only read');
  assert.deepEqual(await told(read(), { ...later, tx: 'tx2' }, tx('commit', 31, { tx: 'tx2' })), ['7'], 'it is still open');
  assert.deepEqual(await told(read(), tx('rollback', 11), gone, later), [], 'the row may be gone since');
  assert.deepEqual(await told(read(), gone, read({ at: 25 }), later), [], 'its transaction still sees what was there when it began');
  assert.deepEqual(await told(read(), tx('commit', 11), gone, request('r2', { at: 24 }), read({ requestId: 'r2', at: 25, tx: 'tx2' }), later), ['7'], 'seen again in a new one');
  assert.deepEqual(await told(sql("insert into users (id, coins) values ('u1', 1)", [], { at: 5, tx: 'tx1' }), read(), tx('rollback', 11), later), [], 'it can be a row of its own that was never saved');
});

/** Which row the last write, `where id = 'u1'`, is told to have changed, in a column that ignores case. Each event is of a request `r1`, unless it names another. */
async function named(...events) {
  const blind = catalogOf();
  for (const column of blind.columns) if (column.column === 'id') column.type = 'citext';
  store = new HistoryStore();
  await store.add([blind, request('r1'), request('r2', { at: 20 }), request('r3', { at: 40 }), ...events, write(7, { at: 50, requestId: 'r3', tx: 'last' }), tx('commit', 51, { tx: 'last' })], 'run1');
  return ['u1', 'U1'].filter((id) => stored(cellOf('coins', id)).includes('7')).join() || null;
}
const seen = (at, more) => select([{ id: 'u1', coins: 5 }], { at, tx: 'tx1', ...more });
const added = (at, more) => sql("insert into users (id, coins) values ('u1', 5)", [], { at, tx: 'tx1', ...more });
const upper = (at, more) => sql('update users set id = upper(id)', [], { at, ...more });
const respelled = (at, more) => sql("update users set id = 'U1' where id = 'u1'", [], { at, ...more });
const end = (state, at, name = 'tx1') => tx(state, at, { tx: name });

test('a key that ignores case: a row whose key was written in other letters is no longer the one that was met', async () => {
  assert.equal(await named(seen(10), end('rollback', 11), respelled(21, { requestId: 'r2', tx: 'b' }), end('commit', 22, 'b')), null, 'by its key');
  assert.equal(await named(seen(10, { tx: null }), respelled(21, { requestId: 'r2' })), null, 'without a transaction');
  assert.equal(await named(seen(10), end('rollback', 11), respelled(21, { requestId: 'r2', tx: 'b' }), end('rollback', 22, 'b')), 'u1', 'but that was taken back');

  // Every write of a transaction gets the time of its COMMIT.
  const both = [write(6, { at: 21, requestId: 'r2', tx: 'b' }), upper(22, { requestId: 'r2', tx: 'b' })];
  assert.equal(await named(seen(10), end('rollback', 11), ...both, end('commit', 23, 'b')), null, 'after a write to it in the same transaction');
  assert.equal(await named(seen(10), end('rollback', 11), upper(21, { requestId: 'r2', tx: 'b' }), sql("update users set id = 'u1'", [], { at: 22, requestId: 'r2', tx: 'b' }),
    added(23, { requestId: 'r2', tx: 'b' }), end('commit', 24, 'b')), 'u1', 'and there again');
});

test('a key that ignores case: what a transaction did to the row counts for it more than what others still see', async () => {
  const mine = { requestId: 'r1', tx: 'last' }, other = [seen(25, { requestId: 'r2', tx: 'b' }), end('rollback', 26, 'b')];
  assert.equal(await named(upper(5, mine), ...other), null);
  assert.equal(await named(upper(5, mine), seen(25, { requestId: 'r2', tx: null })), null, 'nor without a transaction');
  assert.equal(await named(respelled(5, mine), ...other), null, 'by its key');
  assert.equal(await named(end('savepoint', 4, 'last'), upper(5, mine), tx('rollback-to', 6, { tx: 'last' }), ...other), 'u1', 'taken back');
});

test('a key that ignores case: a read that is told after the end of its transaction, or after a later query of it', async () => {
  // Python tells a read when its rows are used up, or when the app lets go of its cursor.
  assert.equal(await named(added(5), end('rollback', 8), seen(6)), null, 'a row that was never saved');
  assert.equal(await named(seen(6), added(5), end('rollback', 8)), null, 'its insert is told after it');
  assert.equal(await named(seen(4), added(5), end('rollback', 8)), 'u1', 'a read before the insert');
  assert.equal(await named(seen(5), upper(12), end('commit', 22), seen(21, { requestId: 'r2' })), null, 'an old state, read in a later request');
  assert.equal(await named(upper(12), seen(21, { requestId: 'r2' }), seen(5)), null, 'an old state, whose first read is told last');
});

test('a key that ignores case: a transaction that was forgotten among a thousand others is not a new one', async () => {
  const others = (query) => Array.from({ length: 1000 }, (_, i) => query({ tx: `x${i}`, at: 15 }));
  const reads = others((more) => sql('select 1', [], more)), writes = others((more) => write(1, { id: 'zz', ...more }));
  assert.equal(await named(seen(5), upper(12), ...reads, seen(21, { requestId: 'r2' })), null, 'it sees an old state');
  assert.equal(await named(added(5), ...writes, seen(16), end('rollback', 17)), null, 'it has written the row itself');
  assert.equal(await named(sql('select 1', [], { at: 5, tx: 'tx1' }), ...reads.slice(1), sql('select 1', [], { at: 16, tx: 'tx1' }), ...reads.slice(0, 1), seen(17)), 'u1', 'the one that was used last stays');
});

test('a key that ignores case: a transaction may have written in ways that no text names', async () => {
  assert.equal(await named(sql("select add_user('u1')", [], { at: 5, tx: 'tx1', calls: true }), seen(6), end('rollback', 8)), null, 'a function');
  const half = sql("insert into users (id, coins) values ('u1', 5); insert into nope values (1)", [], { at: 5, tx: 'tx1', rowCount: null, error: { code: '1146', message: 'no table' } });
  assert.equal(await named(half, seen(6), end('rollback', 8)), null, 'the first half of a text that failed');
  assert.equal(await named(end('savepoint', 4), seen(6), end('commit', 8)), 'u1', 'a mark is no write');
});

test('a key that ignores case: a read in an old transaction may find the row in the letters it had then', async () => {
  const old = (more) => sql("select coins from users where id = 'U1'", [], { fields: [{ name: 'coins', codeName: null, tableId: 20_000, columnId: 2 }], rows: [[5]], at: 30, line: 9, ...more });
  const changed = [seen(5), sql('delete from users where coins < 9', [], { at: 21, requestId: 'r2' }), select([{ id: 'U1', coins: 50 }], { at: 41, requestId: 'r3', tx: 'c' }), end('rollback', 42, 'c')];
  const keys = async (more) => {
    await named(...changed, old(more));
    return store.reads([more.requestId]).filter((read) => read.site.line === 9).map(({ cell }) => cell.key);
  };
  assert.deepEqual(await keys({ requestId: 'r1', tx: 'tx1' }), [null]);
  assert.deepEqual(await keys({ requestId: 'r3', tx: 'd' }), [{ id: 'U1' }], 'a new one');
});

test('a read in a transaction that an earlier request began may show what was there then', async () => {
  const read = (requestId, at, more) => select([{ id: 'u1', coins: 50 }], { requestId, at, tx: 'tx1', ...more }), since = (coins) => coins.map((look) => look.since);
  const looks = async (...events) => {
    store = new HistoryStore();
    await store.add([catalogOf(), ...events], 'run1');
    return since(store.looks({ db: 'shop:5:1', schema: 'public', table: 'users', key: { id: 'u1' }, column: 'coins' }));
  };
  assert.deepEqual(await looks(request('r1', { at: 10 }), read('r1', 11), request('r2', { at: 2000 }), read('r2', 2001)), [10, 10]);
  assert.deepEqual(await looks(request('r1', { at: 10 }), read('r1', 11), tx('rollback', 12), request('r2', { at: 2000 }), read('r2', 2001, { tx: 'tx2' })), [10, 2000], 'a new one');
  assert.deepEqual(await looks(request('r1', { at: 10 }), read('r1', 11), request('r2', { at: 2000 }), tx('commit', 2002), read('r2', 2001)), [10, 10], 'told after the end');
  assert.deepEqual(await looks(request('r1', { at: 10 }), request('r2', { at: 2000 }), read('r2', 2001), read('r1', 11)), [10, 10], 'the first one is told last');
  assert.deepEqual(await looks(request('r1', { at: 10 }), read('r1', 30, { tx: null, ranAt: 25 }), read('r1', 40, { tx: null, ranAt: 20 }), read('r1', 50, { tx: null })), [10, 10, 25], 'a line that ran twice, and its first rows were taken last');
  const ended = Array.from({ length: 10_100 }, (_, i) => [sql('select 1', [], { tx: `x${i}`, at: 100 }), tx('commit', 101, { tx: `x${i}` })]).flat();
  assert.deepEqual(await looks(request('r1', { at: 10 }), read('r1', 11), ...ended, request('r2', { at: 2000 }), read('r2', 2001)), [10, 10], 'it stays open while ten thousand others end');
  assert.equal((await looks(request('r1', { at: 10 }), request('r2', { at: 2000 }), read('r2', 2001), read('r1', 3000)))[0], 2000, 'a request that began before it only used it later');
});

test('a query whose rows were taken later: a read is as old as its run, and so is a write', async () => {
  // Outside of a request nothing else tells when the query began.
  const job = { requestId: null }, slow = (more) => seen(45, { ...job, ...more });
  assert.equal(await named(slow(), upper(12, job)), 'u1', 'without the time of the run');
  assert.equal(await named(slow({ ranAt: 5 }), upper(12, job)), null, 'the change came while the rows were read');
  assert.equal(await named(slow({ ranAt: 5, tx: null }), upper(12, job)), null, 'without a transaction');
  assert.equal(await named(upper(2, job), slow({ ranAt: 30 })), 'u1', 'the change came before');

  // `INSERT ... RETURNING`, whose row is fetched after another query of its transaction.
  assert.equal(await named(seen(6), added(7), end('rollback', 8)), 'u1', 'without the time of the run');
  assert.equal(await named(seen(6), added(7, { ranAt: 5 }), end('rollback', 8)), null, 'the insert ran first');
  assert.equal(await named(seen(4), added(7, { ranAt: 5 }), end('rollback', 8)), 'u1', 'the read ran first');

  const both = [write(7, { at: 20, requestId: null }), write(8, { at: 30, ranAt: 10 })], sqlite = { ...catalogOf(), dialect: 'sqlite' };
  store = new HistoryStore();
  await store.add([catalogOf(), request('r1'), ...both], 'run1');
  assert.deepEqual(stored(), ['7', '8'], 'Postgres saves a write before the app takes its rows');
  store = new HistoryStore();
  await store.add([sqlite, request('r1'), ...both], 'run1');
  assert.deepEqual(stored(), ['8', '7'], 'SQLite saves it with the last one');

  store = new HistoryStore();
  await store.add([catalogOf(), request('r1'), select([{ id: 'u1', coins: 5 }], { at: 9, ranAt: 3 }), write(7, { at: 12, ranAt: 10 }), sql('delete from orders where coins < 9', [], { at: 15, ranAt: 14 })], 'run1');
  assert.deepEqual(store.reads(['r1']).filter(({ cell }) => cell.column === 'coins').map(({ stored, at }) => [stored, at]).sort(), [['5', 3], ['7', 10]]);
  assert.deepEqual([...store.writes(cellOf()), ...store.tableWrites(cellOf('coins', 'u1', 'orders'))].map(({ at, ranAt }) => [at, ranAt]), [[10, 10], [14, 14]]);
});

test('the time of a run that no clock gave, or that is later than the last row, is not taken', async () => {
  for (const [ranAt, at] of [[5, 5], [99, 9], [null, 9], ['5', 9], ['x', 9], [{}, 9], [NaN, 9], [-Infinity, 9]]) {
    store = new HistoryStore();
    await store.add([catalogOf(), request('r1'), select([{ id: 'u1', coins: 5 }], { at: 9, ranAt })], 'run1');
    assert.equal(store.reads(['r1'])[0].at, at, String(ranAt));
  }
});

/** The key of the row that a query `where id = '…'` in line 9 is told to have read, in a column that ignores case. */
async function readAs(id, more, ...events) {
  await named(...events, sql('select coins from users where id = $1', [id], { fields: [{ name: 'coins', codeName: null, tableId: 20_000, columnId: 2 }], rows: [[5]], line: 9, ...more }));
  return [...store.reads(['r1']), ...store.reads(['r2']), ...store.reads(['r3'])].find((read) => read.site.line === 9).cell.key?.id ?? null;
}
const met = (id, at) => [select([{ id, coins: 5 }], { at, requestId: 'r3', tx: `met${at}` }), end('rollback', at + 1, `met${at}`)];

test('a key that ignores case: a read that is told late is not judged by what came after it', async () => {
  const late = { requestId: 'r1', ranAt: 5, at: 45 };
  assert.equal(await readAs('U1', late, upper(12), ...met('U1', 42)), null, 'the row got these letters after it');
  assert.equal(await readAs('U1', late, seen(2, { tx: null }), respelled(12), ...met('U1', 42)), null, 'by its key');
  assert.equal(await readAs('U1', { ...late, ranAt: 44 }, upper(12), ...met('U1', 42)), 'U1', 'it ran after that');

  // Its own transaction had changed the letters, and nobody saved that.
  const mine = { requestId: 'r1', tx: 'tx1' }, before = [seen(2, { tx: null }), upper(5, mine)];
  assert.equal(await readAs('u1', { ...mine, at: 6 }, ...before, end('rollback', 8)), null, 'told after the end');
  assert.equal(await readAs('u1', { ...mine, at: 6 }, seen(2, { tx: null }), tx('savepoint', 4), upper(5, mine), tx('rollback-to', 8)), null, 'told after the way back to a mark');
  assert.equal(await readAs('u1', { ...mine, at: 9 }, seen(2, { tx: null }), tx('savepoint', 4), upper(5, mine), tx('rollback-to', 8)), 'u1', 'it ran after the way back');
  assert.equal(await readAs('u1', { ...mine, at: 6 }, seen(2, { tx: null }), write(6, { ...mine, at: 7 }), end('commit', 8)), 'u1', 'a transaction that changed no key');
});

test('a key that ignores case: a transaction is as old as its first query, not as the request', async () => {
  const gone = sql('delete from users where coins < 9', [], { at: 12 });
  assert.equal(await readAs('u1', { requestId: 'r1', tx: 'new', at: 47 }, gone, ...met('u1', 42)), 'u1', 'it began after the change');
  assert.equal(await readAs('u1', { requestId: 'r1', tx: 'old', at: 47 }, sql('select 1', [], { at: 5, tx: 'old' }), gone, ...met('u1', 42)), null, 'an earlier query of it');
  assert.equal(await readAs('U1', { requestId: 'r1', tx: 'old', at: 47 }, sql('select 1', [], { at: 5, tx: 'old' }), respelled(12), ...met('U1', 42)), null, 'the letters were others then');
});

test("a key that ignores case: the queries of one's own transaction count in the order they ran", async () => {
  const mine = { requestId: 'r1', tx: 'tx1' };
  assert.equal(await readAs('u1', { ...mine, at: 10 }, added(9, { ranAt: 5 }), upper(7, mine)), null);
  assert.equal(await readAs('u1', { ...mine, at: 10 }, upper(5, mine), added(9, { ranAt: 7 })), 'u1');
});

test('a key that ignores case: an open transaction is not forgotten among those that have ended', async () => {
  const lower = sql('update users set id = lower(id)', [], { at: 5, tx: 'tx1' });
  const ended = Array.from({ length: 10_100 }, (_, i) => [sql('select 1', [], { tx: `x${i}`, at: 15 }), end('commit', 15, `x${i}`)]).flat();
  assert.equal(await named(lower, ...ended, seen(16), end('rollback', 17)), null, 'it has written the letters itself');
  const open = Array.from({ length: 1000 }, (_, i) => write(1, { id: 'zz', tx: `x${i}`, at: 15 })), mine = { requestId: 'r1', tx: 'tx1' };
  assert.equal(await readAs('u1', { ...mine, at: 18 }, seen(2, { tx: null }), upper(5, mine), end('savepoint', 6), write(6, { ...mine, id: 'zz', at: 7 }), ...open, end('rollback-to', 17)), null,
    'when what it wrote is forgotten, a way back to a mark does not tell it');
});

/** A query of SQLite whose driver only gives the names of the columns. */
const unread = (text, rows, more) => sql(text, [], { dialect: 'sqlite', unread: true, fields: Object.keys(rows[0]).map((name) => ({ name, codeName: null, tableId: 0, columnId: 0 })), rows: rows.map((row) => Object.values(row)), ...more });
const sqlite = (more) => {
  const catalog = catalogOf(more);
  return { ...catalog, dialect: 'sqlite', searchPath: ['temp', 'main'], columns: catalog.columns.map((column) => ({ ...column, schema: 'main', modifier: -1, generated: null, view: false, triggered: 0 })) };
};
const inMain = (reads) => reads.map(({ cell, codeName, value }) => `${cell.schema}.${cell.table}.${cell.key?.id}.${cell.column}=${value}${codeName === cell.column ? '' : ` as ${codeName}`}`).sort();

test('a driver that names no column: a count beside them is no reason to doubt what was found, a column that nobody knows is', async () => {
  const shown = { text: '716', locales: ['en'], evidence: [], rowHints: ['u1'], rival: false, literal: false, cut: false, origin: null };
  const cardFor = async (...events) => {
    store = new HistoryStore();
    await store.add([sqlite(), request('r1'), ...events, response('r1')], 'run1');
    const card = await answerPage({ store, readNow: async () => ({ stored: '716' }), root: () => null }, 'card', { requestIds: ['r1'], shown, label: 'Coins', page: '/', lang: 'en' });
    return [card.source.kind, store.request('r1').blind];
  };
  const coins = unread('select id, coins as c from users', [{ id: 'u1', c: 716 }]);
  assert.deepEqual(await cardFor(coins), ['weak', undefined]);
  assert.deepEqual(inMain(store.reads(['r1'])), ['main.users.u1.coins=716 as c', 'main.users.u1.id=u1']);
  assert.deepEqual(await cardFor(coins, unread('select count(*) as n from orders', [{ n: 716 }])), ['weak', undefined]);
  assert.deepEqual(await cardFor(coins, unread('select n from (select coins as n from orders)', [{ n: 716 }])), ['missing', true]);
  assert.deepEqual(await cardFor(coins, { ...unread('select n from (select coins as n from orders)', [{ n: 716 }]), rows: [] }), ['weak', undefined], 'no row, so no value');
});

test('a driver that names no column: the query waits once for a newer catalog and is then read anew, and before that nobody calls it blind', async () => {
  const asked = [];
  store = new HistoryStore();
  store.askCatalog = (_run, db) => { asked.push(db); return new Promise(() => {}); };
  await store.add([sqlite(), request('r1'), unread('select * from users', [{ id: 'u1', coins: 5, name: 'Ada', seen_at: null, level: 7 }])], 'run1');
  assert.deepEqual([asked, store.reads(['r1']), store.request('r1').blind], [['local'], [], undefined]);
  await store.add([sqlite({ columns: 5 })], 'run1');
  assert.deepEqual([inMain(store.reads(['r1'])), store.request('r1').blind], [['main.users.u1.coins=5', 'main.users.u1.id=u1', 'main.users.u1.level=7', 'main.users.u1.name=Ada', 'main.users.u1.seen_at=null'], undefined]);

  await store.add([request('r2'), unread('select id, colour from users', [{ id: 'u2', colour: 'red' }], { requestId: 'r2' })], 'run1');
  assert.deepEqual([asked.length, inMain(store.reads(['r2'])), store.request('r2').blind], [1, ['main.users.u2.id=u2'], true], 'it was asked a moment ago');
});

test('a driver that names no column: what it leaves out of a secret column under another name is a secret', async () => {
  const codes = async (more) => {
    store = new HistoryStore();
    const catalog = sqlite();
    for (const column of catalog.columns) if (column.column === 'name') column.column = 'recovery_codes';
    await store.add([catalog, request('r1'), unread('select u.recovery_codes list from users u', [{ list: { omitted: true } }], more)], 'run1');
    return store.hasMoreSecrets(['r1']);
  };
  assert.equal(await codes({ text: 'select * from users', fields: ['id', 'coins', 'recovery_codes', 'seen_at'].map((name) => ({ name, codeName: 'x', tableId: 0, columnId: 0 })), rows: [['u1', 1, 'a', null]] }), false);
  assert.equal(await codes(), true);
  const from = { schema: 'main', table: 'users', column: 'recovery_codes' };
  assert.equal(await codes({ unread: undefined, fields: [{ name: 'list', codeName: null, tableId: 0, columnId: 0, from }] }), false, 'who names the column has told its secrets');
});

/** The secrets that the store knows after one row with an id and this value, and whether there are more. */
async function hidden(text, { name = 'note', value = 'hunter two', catalog = { columns: 5 }, ...more } = {}) {
  store = new HistoryStore();
  const known = sqlite(catalog);
  for (const column of known.columns) if (column.column === 'level') column.column = 'password';
  await store.add([known, request('r1'), unread(text, [{ id: 'u1', [name]: value }], more)], 'run1');
  return [store.secrets(['r1']), store.hasMoreSecrets(['r1'])];
}

test('a driver that names no column: a secret out of JSON is a secret under any name', async () => {
  const both = ["json_extract(config, '$.smtp.password')", "config->>'$.password'", "config -> '$.clientSecret'", "upper(json_extract(config, '$.api_token'))"];
  const forms = { sqlite: [...both, "config ->> 'password'"], mysql: [...both, 'config->>"$.password"', "json_unquote(json_extract(config, '$.password'))", "json_value(config, '$.client_secret')"] };
  for (const [dialect, all] of Object.entries(forms)) for (const form of all) for (const text of [`select id, ${form} as note from users`, `select id, ${form} note from users`, `select id, t.note from (select id, ${form} as note from users) t`,
    `select id, t.note from (select id, ${form} note from users) t`]) assert.deepEqual(await hidden(text, { dialect }), [['hunter two'], false], `${dialect}: ${text}`);
  // A text is no secret by what the query calls it, nor is another field of the same JSON.
  for (const text of ["select id, json_extract(config, '$.theme') as note from users", "select id, config->>'$.theme' note from users where config->>'$.password' = 'a'", "select id, name 'note' from users"])
    for (const dialect of ['sqlite', 'mysql']) assert.deepEqual(await hidden(text, { dialect }), [[], false], `${dialect}: ${text}`);
  assert.deepEqual(await hidden("select id, json_extract(config, '$.passwords') as note from users", { value: { omitted: true } }), [[], false], 'the app has looked into the JSON');
  assert.deepEqual(await hidden('select api_keys.id, api_keys.value as note from api_keys'), [['hunter two'], false], 'the table says it');
});

test('a driver that names no column: a secret out of JSON that a parameter asks for', async () => {
  // As they came from Django 6.1 and 5.2 with `.values('config__password')` and `.annotate(x=KT('config__smtp__password'))`, and from SQLAlchemy 2.1 with `users.c.config['password']`.
  const django = (as, around = (value) => value) => `SELECT "users"."id" AS "id", ${around(`(CASE WHEN JSON_TYPE("users"."config", ?) IN ('null','false','true') THEN JSON_TYPE("users"."config", ?) ELSE JSON_EXTRACT("users"."config", ?) END)`)} AS "${as}" FROM "users"`;
  const thrice = (path) => [path, path, path], password = '$."password"', quoted = '"hunter two"', mysql = 'mysql';
  const came = [
    [django('config__password'), thrice(password), 'config__password'], [django('x'), thrice('$."smtp"."password"'), 'x'], [django('x', (value) => `UPPER(${value})`), thrice(password), 'x'],
    ['SELECT users.id, JSON_QUOTE(JSON_EXTRACT(users.config, ?)) AS anon_1 \nFROM users', [password], 'anon_1', { value: quoted }],
    ['SELECT users.id, CAST(JSON_EXTRACT(users.config, ?) AS VARCHAR) AS x \nFROM users', ['$."smtp"."password"'], 'x'],
    ['SELECT anon_1.x \nFROM (SELECT users.id AS id, CAST(JSON_EXTRACT(users.config, ?) AS VARCHAR) AS x \nFROM users) AS anon_1', [password], 'x'],
    ['SELECT `users`.`id` AS `id`, JSON_EXTRACT(`users`.`config`, ?) AS `config__password` FROM `users`', [password], 'config__password', { dialect: mysql, value: quoted }],
    ['SELECT `users`.`id` AS `id`, (`users`.`config` ->> ?) AS `x` FROM `users`', ['$."smtp"."password"'], 'x', { dialect: mysql }],
    ['SELECT JSON_EXTRACT(users.config, ?) AS anon_1 \nFROM users', [password], 'anon_1', { dialect: mysql, value: quoted }],
    ["SELECT users.id, CASE JSON_EXTRACT(users.config, ?) WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(users.config, ?)) END AS x \nFROM users", [password, password], 'x', { dialect: mysql }],
    // Written by hand.
    ['select id, json_extract(config, ?) x from users', ['$.password'], 'x'], ['select id, config ->> :path as x from users where id = :id', ['u1', 'password'], 'x', { names: ['id', 'path'] }], ['select id, config ->> ?2 as x from users where id = ?1', ['u1', 'password'], 'x'],
    ['select id, json_extract(config, ?) as x from users', ['$."api-key"'], 'x'], ['select id, case when id = ? then password end as x from users', ['u1'], 'x'], ['select id, json_extract(config, ?) as x from users where (', [password], 'x'],
  ];
  for (const [text, params, name, more] of came) assert.deepEqual(await hidden(text, { params, name, ...more }), [['hunter two'], false], text);
  // What only WHERE, or the question of a CASE, asks for is not what the result shows.
  const filter = ' WHERE JSON_EXTRACT("users"."config", ?) = JSON_EXTRACT(?, \'$\')', theme = '$."theme"';
  for (const [text, params, more] of [[django('x') + filter, [...thrice(theme), password, quoted]], ['SELECT users.id, CAST(JSON_EXTRACT(users.config, ?) AS VARCHAR) AS x \nFROM users \nWHERE CAST(JSON_EXTRACT(users.config, ?) AS VARCHAR) = ?', [theme, password, 'hunter two']],
    ['SELECT `users`.`id` AS `id`, (`users`.`config` ->> ?) AS `x` FROM `users` WHERE JSON_EXTRACT(`users`.`config`, ?) = JSON_EXTRACT(?, \'$\')', [theme, password, quoted], { dialect: mysql }],
    ['select id, case when json_extract(config, ?) = 1 then name else ? end as x from users', [password, 'password is set']],
    ["select id, case json_extract(config, ?) when 1 then 'no password' else 'a password' end x from users", [password]], ['select id, case when password is null then name end x from users', []]])
    assert.deepEqual(await hidden(text, { params, name: 'x', value: 'dark', ...more }), [[], false], text);
});

const V = 'hunter two', JSON_OF_V = { omitted: true, was: [V] }, PASSWORD = '$."password"', PATH = { omitted: true, was: ['smtp', 'password'] };
/** What the store knows after one row with an id and this value, in an event of a Python process as the collector takes it. */
async function fromPython(text, params, { name = 'x', value = V, ...more } = {}) {
  store = new HistoryStore();
  const fields = ['id', name].map((one, i) => ({ name: one, codeName: null, tableId: i || more.dialect ? 0 : 20_000, columnId: i || more.dialect ? 0 : 1 }));
  await store.add([catalogOf(), request('r1'), unpacked(sql(text, params, { fields, rows: [['u1', value]], packed: true, ...more }))], 'run1');
  return [store.secrets(['r1']), store.hasMoreSecrets(['r1'])];
}

test('Python: a secret out of JSON that a parameter asks for, in every database', async () => {
  const django = (operator, as = 'x') => `SELECT "users"."id" AS "id", ("users"."config" ${operator} $1) AS "${as}" FROM "users"`, mysql = { dialect: 'mysql' };
  const came = [                                             // as they came from psycopg 3.3, psycopg2 2.9 and PyMySQL 1.2, under Django 5.2 and SQLAlchemy 2.1
    [django('->', 'config__password'), ['password'], { name: 'config__password', value: JSON_OF_V }], [django('->>'), ['password']], [django('#>>'), [PATH]], [django('->'), ['password'], { value: JSON_OF_V }],
    ['SELECT users.id, users.config[$1::TEXT] AS anon_1 \nFROM users', ['password'], { name: 'anon_1', value: JSON_OF_V }], ['SELECT users.id, users.config[$1] AS anon_1 \nFROM users', ['password'], { name: 'anon_1', value: JSON_OF_V }],
    ['SELECT users.id, CAST(users.config ->> $1::TEXT AS VARCHAR) AS x \nFROM users', ['password']], ['SELECT users.id, CAST(users.config #>> $1 AS VARCHAR) AS x \nFROM users', ['{smtp, password}']],
    ['SELECT `users`.`id` AS `id`, JSON_EXTRACT(`users`.`config`, ?) AS `x` FROM `users`', [PASSWORD], { ...mysql, value: JSON_OF_V }],
    ["SELECT users.id, CASE JSON_EXTRACT(users.config, ?) WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(users.config, ?)) END AS x \nFROM users", [PASSWORD, PASSWORD], mysql],
    ['SELECT `users`.`id` AS `id`, (`users`.`config` ->> ?) AS `x` FROM `users`', ['$."smtp"."password"'], mysql], ['select id, json_extract(config, ?) x from users', [PASSWORD], { dialect: 'sqlite', unread: true }],
  ];
  // The names that Postgres itself gives to what has none.
  const named = { '?column?': ['config ->> $1', '(config ->> $1) collate "C"', '(select config ->> $1 from users limit 1)', "config #>> array['smtp', $1]"], jsonb_extract_path_text: ['jsonb_extract_path_text(config, $1)'], config: ['config[$1]'],
    varchar: ['cast(config ->> $1 as varchar(50))'], text: ['(config ->> $1)::text', 'cast(case when id = 1 then config ->> $1 end as text)'], coalesce: ['coalesce(config ->> $1, name)'], case: ['case when id = 1 then config ->> $1 end'],
    name: ['case when id = 1 then config ->> $1 else name end'], greatest: ['greatest(config ->> $1, name)'], least: ['least(config ->> $1, name)'], nullif: ['nullif(config ->> $1, name)'], upper: ['upper(config ->> $1)'], array: ['array[config ->> $1]', 'array(select config ->> $1 from users)'] };
  for (const [name, all] of Object.entries(named)) for (const one of all) came.push([`select id, ${one} from users`, ['password'], { name }], [`select id, ${one} x from users`, ['password']], [`select * from (select id, ${one} from users) t`, ['password'], { name }]);
  // psycopg2 can put the values into the text. And the other places where a name begins.
  for (const text of ["select id, config ->> 'password' x from users", "select id, config['password'] x from users", "select id, config #>> '{smtp,api-key}' x from users", "select id, config #>> array['smtp','password'] x from users", "select id, jsonb_extract_path_text(config, 'password') x from users",
    "select id, case when id = '1' then config ->> 'password' end x from users", 'select id, password x from users, (select 1) t']) came.push([text, []]);
  for (const text of ['select t.id, t.x from (select id, config ->> $1 x from users) t', 'with w as (select id, config ->> $1 y from users) select id, y x from w', 'with w (id, x) as (select id, config ->> $1 from users) select * from w', 'select id, name x from orders union select id, config ->> $1 from users',
    'select id, x from (select id, config ->> $1 from users) t (id, x)', 'update users set coins = 1 returning id, config ->> $1 x', 'insert into users (id) values (1) returning id, config ->> $1 x', 'with w as (delete from users returning id, config ->> $1 x) select * from w',
    'select id, config ->> $1 x from users where (']) came.push([text, ['password']]);
  // In a text that cannot be read, a name with a `-` counts too. And a path that the process could not tell may be one of a secret.
  came.push(['select id, config #>> $1 x from users where (', [{ omitted: true, was: ['smtp', 'api-key'] }]], ['update users set coins = 1 returning id, config ->> $1 x', [{ omitted: true }]], ['select id, json_extract(config, ?) x from users', [{ omitted: true }], mysql]);
  for (const [text, params, more] of came) assert.deepEqual(await fromPython(text, params, more), [[V], false], `${text} ${more?.name ?? ''}`);
  assert.deepEqual(await fromPython('select id, config -> $1 as x from users', ['recovery_codes'], { value: { omitted: true, was: ['k-11111111', 'k-22222222'] } }), [['k-11111111', 'k-22222222'], false]);
  assert.deepEqual(await fromPython('select id, config -> $1 as x from users', ['password'], { value: { omitted: true } }), [[], true], 'a value that the process could not tell');
});

test('Python: a secret that Postgres puts into a row, a list or JSON, or that comes out of a function or a UNION', async () => {
  const was = (value) => ({ omitted: true, was: value }), inner = 'select id, config ->> $1 p from users';
  for (const [text, params, value = V] of [
    ['select id, x from users, jsonb_path_query(config, $1) x', ['$.password']], ['select id, value x from users, jsonb_array_elements_text(config -> $1)', ['recovery_codes']], ['select * from (values (1, (select config ->> $1 from users))) t (id, x)', ['password']],
    ['select id, name x from orders union select * from (select id, config ->> $1 from users) t', ['password']], [`select * from orders union select * from (${inner}) t`, ['password']], [`select id, name x from orders union ${inner}`, ['password']],
    [`select u.id, t.p x from users u left join (${inner}) t on t.id = u.id`, ['password']], [`select id, x from (${inner}) t (id, x)`, ['password']], [`with w (id, x) as (${inner}) select * from w`, ['password']],
    ['with recursive w (id, x) as (select id, config ->> $1 from users union all select id, x from w) select id, x from w', ['password']], ['select u.id, (select t.y from (select u.config ->> $1 y) t) x from users u', ['password']],
    ['merge into users u using (select config ->> $1 p from orders) o on true when matched then update set name = o.p returning u.id, o.p x', ['password']],
    ['select id, jsonb_build_object($1::text, config ->> $2) x from users', ['p', 'password'], was({ p: V })], [`select 1 id, json_agg(t) x from (${inner}) t`, ['password'], was([{ id: 1, p: V }])], [`with t as (${inner}) select id, to_jsonb(t) x from t`, ['password'], was({ id: 1, p: V })],
  ]) assert.deepEqual(await fromPython(text, params, { value }), [[V], false], text);
  // What has the name of a secret in there is found by it, and what stands beside it stays visible.
  const both = was({ password: V, theme: 'dark' });
  for (const text of ['select id, jsonb_build_object($1::text, password, $2::text, theme) x from users', 'select id, to_jsonb(t) x from (select id, password, theme from users) t']) assert.deepEqual(await fromPython(text, ['password', 'theme'], { value: both }), [[V], false], text);
  assert.deepEqual(await fromPython('select id, config -> $1 as x from users', ['tokens'], { value: was({ used: 48213 }) }), [[], false], 'a number of tokens');
  for (const [text, params] of [['select id, coalesce(name, $1) x from users', ['no password']], ['select id, string_agg(name, $1 order by config ->> $2) x from users', [',', 'password']]]) assert.deepEqual(await fromPython(text, params, { value: 'Ada' }), [[], false], text);
});

test('Python: nothing holds on to what the process had sent once the history has it, also outside of a request', async () => {
  for (const requestId of ['r1', null]) {
    const event = unpacked(sql('select config -> $1 as x from users', ['password'], { fields: [{ name: 'x', codeName: null, tableId: 0, columnId: 0 }], rows: [[JSON_OF_V]], packed: true, requestId }));
    await store.add([request('r1'), event], 'run1');
    assert.equal(sentByPython(event), undefined);
    assert.ok(!JSON.stringify(event).includes(V));
  }
});

test('Python: long texts for Postgres are read fast, and one that is too deep hides what it may hold', async () => {
  const many = (count, one) => Array.from({ length: count }, (_, i) => one(i)).join('');
  for (const text of [`select id, ${many(4_000, (i) => `lower(c${i}) as n${i}, `)}config ->> $1 x from users`, `${'select * from ('.repeat(150)}select id, config ->> $1 x from users${') t'.repeat(150)}`,
    `${'select id, name x from orders union all '.repeat(1_000)}select id, config ->> $1 from users`, `${`select id, name x${many(8, (i) => `, c${i}`)} from orders union all `.repeat(4_000)}select id, config ->> $1${', 1'.repeat(8)} from users`, ...[2_000, 3_500, 5_000, 6_500].map((count) => `select id, ${'name || '.repeat(count)}(config ->> $1) x from users`)]) {
    const start = performance.now();
    assert.deepEqual(await fromPython(text, ['password']), [[V], false], text.slice(0, 60));
    assert.ok(performance.now() - start < allowed(1_000), `${text.slice(0, 60)}: ${performance.now() - start} ms`);
  }
});

test('Python: SQLite names a column without AS by its text, where a path that is a parameter does not stand', async () => {
  const db = new Database(':memory:');
  db.exec('create table users (id text primary key, name text, theme text, config text); create table orders (id text, name text)');
  /** What the store hides of a row that has the secret, or the text, in the column at this place, under the names that SQLite gives. */
  const told = async (text, { params = ['$.password'], at = 1, value = V, cut = (name) => name } = {}) => {
    const names = db.prepare(text).columns().map(({ name }) => cut(name));
    store = new HistoryStore();
    await store.add([request('r1'), unpacked(sql(text, params, { dialect: 'sqlite', unread: true, packed: true, ...(/[:$]path/.test(text) && { names: ['path'] }), fields: names.map((name) => ({ name, codeName: null, tableId: 0, columnId: 0 })), rows: [names.map((_, i) => (i === at ? value : 7))] }))], 'run1');
    return store.secrets(['r1']);
  };
  const forms = ['json_extract(config, ?)', 'config ->> ?', 'upper(config ->> ?1)', '(select json_extract(config, ?))', 'json_extract(config,\n  ?) collate nocase', 'json_extract(config, :path)', 'config ->> $path', "case when id = '1' then config ->> ? end", 'max(config ->> ?)'];
  for (const form of forms) for (const text of [`select id, ${form} from users`, `select * from (select id, ${form} from users)`, `with w as (select id, ${form} from users) select * from w`, `select id, ${form} from users union select id, name from orders`,
    ...form.startsWith('max') ? [] : [`update users set name = 'B' returning id, ${form}`]]) assert.deepEqual(await told(text), [V], text);
  // Python's sqlite3 can take a type off the name, and what stands behind the bracket with it: PARSE_COLNAMES.
  for (const text of ["select id, json_extract(json_extract(config, '$.a[0]'), ?) from users", 'select id, [config] ->> ? from users', 'select id, coalesce([config] ->> ?, name) from users', 'select id, coalesce(null, [config] ->> ?) from users']) assert.deepEqual(await told(text, { cut: (name) => name.replace(/ ?\[[^]*$/, '') }), [V], text);
  // Here the columns are called column1 and column2.
  for (const text of ['values (1, (select json_extract(config, ?) from users))', 'select * from (values (1, 2), (3, (select json_extract(config, ?) from users)))', "with v as (values (1, (select config ->> '$.password' from users))) select * from v"]) assert.deepEqual(await told(text), [V], text);
  // What stands beside it stays visible: a column, a name, another path in the text, and what only WHERE asks for.
  for (const text of ['select theme, json_extract(config, ?) from users', 'select upper(name), json_extract(config, ?) from users', "select json_extract(config, '$.theme'), json_extract(config, ?) from users", 'select u.theme as x, u.config ->> ? from users u',
    'select upper(name) from users where json_extract(config, ?) = 1', 'select name from users where exists (select json_extract(config, ?) from orders)', "select * from (values ('password'), ('theme'))"]) assert.deepEqual(await told(text, { at: 0, value: 'dark' }), [], text);
  for (const text of ['select id, json_extract(config, ?) from users', 'select lower(config), json_extract(config, ?), lower(password) from (select config, name as password from users)']) assert.deepEqual(await told(text, { params: ['$.theme'], value: 'dark' }), [], text);
  assert.deepEqual(await told('select id, ? from users', { params: ['password'], value: 'password' }), [], 'the app gave it');
  db.close();
});

test('Python: a secret behind a star that gets other names, or the ones of the first half of a UNION', async () => {
  for (const dialect of ['sqlite', 'mysql']) for (const form of ['json_extract(config, ?)', "json_extract(config, '$.password')", 'password']) {
    const inner = `select id, ${form} as y from users`, params = form.includes('?') ? [PASSWORD] : [];
    for (const text of [`with t (id, x) as (select * from (${inner}) q) select id, x from t`, `with w as (${inner}), t (id, x) as (select * from w) select id, x from t`, `select id, name as x from orders union all select * from (${inner}) q`,
      `with w as (${inner}) select id, name x from orders union select * from w`, `select * from orders union select * from (${inner}) q`]) assert.deepEqual(await fromPython(text, params, { dialect, unread: true }), [[V], false], `${dialect}: ${text}`);
  }
  // The same where the column inside has no name of its own.
  for (const dialect of ['sqlite', 'mysql']) for (const form of ["json_extract(config, '$.password')", 'upper(password)', 'json_extract(config, ?)']) for (const text of [`select id, name as x from orders union all select * from (select id, ${form} from users) q`,
    `with t (id, x) as (select * from (select id, ${form} from users) q) select id, x from t`, `with w as (select id, ${form} from users) select id, name x from orders union select * from w`])
    assert.deepEqual(await fromPython(text, form.includes('?') ? [PASSWORD] : [], { dialect, unread: true }), [[V], false], `${dialect}: ${text}`);
  assert.deepEqual(await fromPython('select * from (select id, name as "a b", password as "a b" from users)', [], { dialect: 'sqlite', unread: true, name: 'a b:1' }), [[V], false], 'SQLite counts a name that is there twice');
  for (const text of ['select id, name x from orders union select * from users', 'with t (id, x) as (select * from orders) select id, x from t']) assert.deepEqual(await fromPython(text, [], { dialect: 'sqlite', unread: true, value: 'Ada' }), [[], false], text);
});

test('Python: a path in JSON is judged as a path: two names can be one, and a name can have a space', async () => {
  const wrap = (path) => [`select id, ${path} as x from users`, `select id, y as x from (select id, upper(${path}) as y from users) q`, `with t (id, x) as (select id, ${path} from users) select id, x from t`];
  const other = [["config ->> '$.security.answer'"], ['config ->> ?', '$.security.answer'], ['json_extract(config, ?)', '$."security"."answer"'], ["config -> 'security' ->> 'answer'"], ['config -> ? ->> ?', 'security', 'answer'], ["config -> ? ->> 'answer'", 'security'], ['config ->> ?', '$."api key"'], ['config ->> ?', 'api key'],
    ['json_extract(config, ?)', '$.card[0].number']];
  const postgres = [["config -> 'security' ->> 'answer'"], ['(config -> $1)::jsonb ->> $2', 'security', 'answer'], ["config #>> '{security,answer}'"], ['config #>> $1', { omitted: true, was: ['security', 'answer'] }], ['config #>> $1', '{security,answer}'], ['config #>> array[$1, $2]', 'security', 'answer'],
    ["config #>> array['security', 'answer']::text[]"], ['jsonb_extract_path_text(config, $1, $2)', 'security', 'answer'], ["jsonb_path_query_first(config, 'strict $.security.answer') #>> '{}'"], ["config['security']['answer'] #>> '{}'"], ["config -> 'security' #>> '{answer}'"], ["(config -> 'security')['answer'] #>> '{}'"], ['config ->> $1', 'api key']];
  for (const [forms, dialects] of [[other, ['sqlite', 'mysql']], [postgres, [undefined]]]) for (const [path, ...params] of forms) for (const text of wrap(path)) for (const dialect of dialects)
    assert.deepEqual(await fromPython(text, params, dialect && { dialect, unread: true }), [[V], false], `${dialect}: ${text} ${params}`);
  // SQLite makes the name of the text, and there the parameter has no word.
  for (const [path, ...params] of other) assert.deepEqual(await fromPython(`select id, ${path} from users`, params, { dialect: 'sqlite', unread: true, name: path }), [[V], false], `${path} ${params}`);
  // These two do not follow each other, or are no path.
  for (const [text, ...params] of [["select id, concat(config ->> 'security', config ->> 'answer') as x from users"], ['select id, concat(config ->> $1, config ->> $2) as x from users', 'security', 'answer'], ['select id, concat(name, $1) as x from users', 'your security, answer'], ['select id, config #>> $1 as x from users', '{security,level}'],
    ["select id, config -> 'file' ->> 'key' as x from users"], ['select id, concat(name, $1) as x from users', '$5 off, security answer'], ['select id, length(config -> $1 ->> $2) as x from users', 'security', 'answer'], ['select id, config ->> $1 as x from users', '$."cache_key"'], ["select id, config -> 'security' ->> 'level' as x from users where config ->> 'answer' = 'b'"]])
    for (const more of text.includes('#>>') ? [{}] : [{}, { dialect: 'sqlite', unread: true }]) assert.deepEqual(await fromPython(more.dialect ? text.replaceAll(/\$\d/g, '?') : text, params, more), [[], false], text);
});

test('Python: a result without a source that is JSON says itself what is in it', async () => {
  const json = { token: V, on: true, level: 'dark' };
  for (const [text, params, value, more] of [["select id, config -> '$.auth' as x from users", [], JSON.stringify(json), { dialect: 'sqlite', unread: true }], ['select id, json_extract(config, ?) as x from users', ['$.auth'], JSON.stringify([json]), { dialect: 'mysql', unread: true }], ['select id, upper(config) as x from users', [], JSON.stringify({ A: { PASSWORD: V } }), { dialect: 'sqlite', unread: true }],
    ['select id, config -> $1 as x from users', ['auth'], { omitted: true, was: json }], ["select id, config -> 'security' as x from users", [], { omitted: true, was: { answer: V } }]])
    assert.deepEqual(await fromPython(text, params, { value, ...more }), [[V], false], text);
  assert.deepEqual(await fromPython('select id, config as x from users', [], { value: JSON.stringify({ level: V, name: 'dark' }), dialect: 'sqlite', unread: true }), [[], false]);
});

test('Python: the key of a setting is no secret, also before the catalog has come, and another key is one', async () => {
  const keys = async (text, fields, rows, more) => {
    store = new HistoryStore();
    await store.add([request('r1'), unpacked(sql(text, [], { fields: fields.map((name) => ({ name, codeName: null, tableId: 0, columnId: 0 })), rows, packed: true, dialect: 'sqlite', unread: true, ...more }))], 'run1');
    return store.secrets(['r1']);
  };
  const LIVE = 'sk_live_51Hq8ZbXyzAbCdEf', rows = [['site_name', 'Ada and friends'], ['smtp_password', V], ['theme.dark', 'on'], [LIVE, 'x']];
  for (const text of ['select key, value from settings order by key', "select key, value from ayarlar where key <> 'session'", 'select s.key, s.value from settings s join sites on sites.id = s.site']) assert.deepEqual(await keys(text, ['key', 'value'], rows), [LIVE], text);
  assert.deepEqual(await keys('select key, label from features', ['key', 'label'], [['checkout', 'The new one'], ['K7P2QX9M', 'x']]), ['K7P2QX9M']);
  // The table has keys in it, the query asks for the key under another name, or a Node app has told it.
  for (const [text, more] of [['select key, value from api_keys'], ['select key, value from invites'], ['select api_key as key, value from users'], ['select key, value from settings', { packed: false }]]) {
    store = new HistoryStore();
    const event = sql(text, [], { fields: ['key', 'value'].map((name) => ({ name, codeName: null, tableId: 0, columnId: 0 })), rows: [['quiet', 'x']], dialect: 'sqlite', ...more });
    await store.add([request('r1'), more ? event : unpacked({ ...event, packed: true, unread: true })], 'run1');
    assert.deepEqual(store.secrets(['r1']), ['quiet'], text);
  }
  // Out of JSON it is what the query asks for, also where only a parameter says it. One that is only compared says nothing.
  const sqlite = { dialect: 'sqlite', unread: true }, mysql = { dialect: 'mysql', unread: true };
  for (const [text, params, more] of [['select id, json_extract(config, ?) as "key" from users', ['$."smtp"."password"'], sqlite], ['select id, json_unquote(json_extract(config, ?)) as `key` from users', ['$.password'], mysql], ['select id, config ->> $1 as key from users', ['password']],
    ['select id, config #>> $1 as key from users', [PATH]], ['select id, config -> ? ->> ? as key from users', ['security', 'answer'], sqlite], ['select id, y as key from (select id, json_extract(config, ?) as y from users) q', ['$.password'], sqlite]])
    for (const value of ['hunter', 'correct-horse-battery']) assert.deepEqual(await fromPython(text, params, { name: 'key', value, ...more }), [[value], false], text);
  for (const value of [{ omitted: true, was: ['hunter'] }, { omitted: true, was: { a: 'hunter' } }]) assert.deepEqual(await fromPython('select id, jsonb_path_query_array(config, $1) as key from users', ['$.smtp.password'], { name: 'key', value }), [['hunter'], false]);
  assert.deepEqual(await fromPython('select array_agg(key) as key from settings where key <> $1', ['smtp_password'], { name: 'key', value: { omitted: true, was: ['site_name'] } }), [[], false]);
  for (const [text, more] of [['select id, key from settings where key in (?, ?)', sqlite], ['select id, `key` from settings where `key` in (?, ?)', mysql], ['select id, key from settings where key in ($1, $2)']])
    assert.deepEqual(await fromPython(text, ['site_name', 'smtp_password'], { name: 'key', value: 'site_name', ...more }), [[], false], text);
});

test('Python: a message of the database does not quote a secret that a parameter asked for', async () => {
  const number = `invalid input syntax for type integer: "${V}"`, truncated = `Truncated incorrect INTEGER value: '${V}'`, wrong = `Incorrect integer value: '${V}' for column 'n' at row 1`, mysql = 'mysql';
  const messageOf = async (text, params, code, message, more) => {
    store = new HistoryStore();
    await store.add([request('r1'), unpacked(sql(text, params, { rowCount: null, error: { code, message }, packed: true, ...more }))], 'run1');
    return store.request('r1').errors[0].message;
  };
  for (const [text, params, code, message, dialect] of [      // as they came from psycopg, psycopg2, PyMySQL and mysqlclient
    ['select id, (config ->> $1)::int x from users', ['password'], '22P02', number], ['select id, (config #>> $1)::int x from users', [PATH], '22P02', number], ['select id, (config #>> $1)::int x from users', ['{smtp,api-key}'], '22P02', number], ['select id, (config #>> $1)::int x from users', ['{security,answer}'], '22P02', number], ["select id, (config -> 'security' ->> 'answer')::int x from users", [], '22P02', number],
    ['select id, (config ->> $1)::date x from users', ['api-key'], '22007', `invalid input syntax for type date: "${V}"`], ['update users set n = (config ->> $1)::int where id = $2', [{ omitted: true }, { omitted: true }], '22P02', number],      // psycopg's executemany
    ['update users set n = cast(json_unquote(json_extract(config, ?)) as signed)', ['$.password'], 'ER_TRUNCATED_WRONG_VALUE', truncated, mysql], ['update users set n = json_unquote(json_extract(config, ?))', ['$.smtp."api-key"'], 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', wrong, mysql],
  ]) assert.doesNotMatch(await messageOf(text, params, code, message, dialect && { dialect }), /hunter/, `${text} ${JSON.stringify(params)}`);
  // These can quote a value of a parameter too: `'%s'` and `"%s"` where the driver writes the value into the text, and what SQLite and Postgres read out of a search.
  const near = (piece) => `You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near '${piece}' at line 1`, title = 'How to reset your password';
  const quoting = [
    ["select title from posts where title = 'x%s' and id = $1 and title = $2\n\\", [1, title, V], '42601', 'syntax error at or near "hunter"'], ['select "%s" from posts where title = $1\n\\', [title, V], '42703', `column "'${V}'" does not exist`],
    ['select to_tsquery($1)', [`password & ${V}`], '42601', `syntax error in tsquery: "password & ${V}"`], ['select * from docs where docs match ?', ['password-hunter'], 'SQLITE_ERROR', 'no such column: hunter', 'sqlite'],
    ["select title from posts where title = 'x%s' and id = ? and title = ?\n\\", [1, title, V], 'ER_PARSE_ERROR', near(`${V}'' and id = 1 and title = '${title}'`), mysql], ['select `%s` from posts where title = ?\n\\', [title, V], 'ER_BAD_FIELD_ERROR', `Unknown column ''${V}'' in 'field list'`, mysql],
  ];
  for (const [text, params, code, message, dialect] of quoting) assert.doesNotMatch(await messageOf(text, params, code, message, dialect && { dialect }), /hunter/, `${text} ${code}`);
  // A text in the statement is no name, and beside the name of a secret or an untold one a name can be the value.
  for (const [text, code, message, more] of [["select fill('hunter', $1)", '42703', 'column "hunter" does not exist'], ['select fill("hunter", ?)', 'ER_BAD_FIELD_ERROR', "Unknown column 'hunter' in 'field list'", { dialect: mysql }],
    ['update users set name = ? where password = "hunter"', 'SQLITE_ERROR', 'no such column: "hunter" - should this be a string literal in single-quotes?', { dialect: 'sqlite' }], ['update users set name = $1, password = hunter two', '42601', 'syntax error at or near "hunter"'],
    ['select hunter from posts where title = ?', 'SQLITE_ERROR', 'no such column: hunter', { dialect: 'sqlite', moreSecrets: true }]]) assert.doesNotMatch(await messageOf(text, [title], code, message, more), /hunter/, text);
  // But a word of the statement itself is what the developer has to see, whatever stands in the parameters.
  const where = 'update posts set title = $1 where idd = $2', whereMy = where.replaceAll(/\$\d/g, '?');
  for (const [text, code, message, dialect, wanted = message] of [
    [where, '42703', 'column "idd" does not exist'], ['update posts set title = $1 where posts.idd = $2', '42703', 'column posts.idd does not exist'], ['update posts set title = $1 where Idd = $2', '42703', 'column "idd" does not exist'], ['update posts set title = $1 whre id = $2', '42601', 'syntax error at or near "whre"'],
    [whereMy, 'SQLITE_ERROR', 'no such column: idd', 'sqlite'], ['update posts set title = ? where "posts"."idd" = ?', 'SQLITE_ERROR', 'no such column: posts.idd', 'sqlite'], ['update posts sett title = ? where id = ?', 'SQLITE_ERROR', 'near "sett": syntax error', 'sqlite'],
    ['update posts set title = ? where "idd" = ?', 'SQLITE_ERROR', 'no such column: "idd" - should this be a string literal in single-quotes?', 'sqlite'],
    [whereMy, 'ER_BAD_FIELD_ERROR', "Unknown column 'idd' in 'where clause'", mysql], ['update posts set title = ? where `posts`.`idd` = ?', 'ER_BAD_FIELD_ERROR', "Unknown column 'posts.idd' in 'where clause'", mysql],
    ['update posts sett title = ? where id = ?', 'ER_PARSE_ERROR', near(`title = '${title}' where id = 1`), mysql, near('title = •••')], ['update posts set title = ? whre id = ?', 'ER_PARSE_ERROR', near('whre id = 1'), mysql, near('whre id = •••')],
  ]) assert.equal(await messageOf(text, [title, 1], code, message, dialect && { dialect }), wanted, text);
  // psycopg's `executemany` tells no parameter of a set that failed. Without a path in the text that is no reason to hide a value.
  assert.equal(await messageOf('insert into users (coins) values ($1)', [{ omitted: true }], '22P02', 'invalid input syntax for type integer: "abc"'), 'invalid input syntax for type integer: "abc"');
  // Without a secret word, and for a Node app, the message stays as it is.
  assert.equal(await messageOf('select id, (config ->> $1)::int x from users', ['theme'], '22P02', number), number);
  assert.equal(await messageOf('update users set n = json_unquote(json_extract(config, ?))', ['$.theme'], 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', wrong, { dialect: mysql }), wrong);
  store = new HistoryStore();
  await store.add([request('r1'), sql('select id, (config ->> $1)::int x from users', ['password'], { rowCount: null, error: { code: '22P02', message: number } })], 'run1');
  assert.equal(store.request('r1').errors[0].message, number);
  // An article in double quotes, which SQLite takes for the name of a column. What is that long is no name, and is not looked at.
  const unread = { dialect: 'sqlite', unread: true }, hidden = 'no such column: •••';
  assert.equal(await messageOf(`update posts set body = "${'so '.repeat(300)}" where id = ?`, [title], 'SQLITE_ERROR', `no such column: ${'so '.repeat(300)}`, unread), `no such column: ${'so '.repeat(300)}`);
  for (const piece of ['so ', '(', '$.', 'x()']) {
    const article = piece.repeat(100_000 / piece.length), start = performance.now();
    assert.equal(await messageOf(`update posts set body = "${article}" where id = ?`, [title], 'SQLITE_ERROR', `no such column: ${article}`, unread), hidden, piece);
    assert.ok(performance.now() - start < allowed(300), `${piece}: ${performance.now() - start} ms`);
  }
  for (const quote of ['\\"', "\\'"]) {                     // never closed
    const start = performance.now();
    assert.equal(await messageOf(`update posts sett title = ? ${quote.repeat(50_000)}`, [title], 'ER_PARSE_ERROR', near('title = ?'), { dialect: mysql }), near('title = ?'));
    assert.ok(performance.now() - start < allowed(300), `${quote}: ${performance.now() - start} ms`);
  }
});

test('a path in JSON with a name that is never closed is read fast, and the name counts', async () => {
  const long = `{${'\\"'.repeat(50_000)}}`, start = performance.now();
  assert.deepEqual(await fromPython('select id, config #>> $1 as x from users', [{ omitted: true, was: long }]), [[], false]);
  await store.add([sql(`select id, config #>> '${long}' as x from users`, [], { fields: ['id', 'x'].map((name) => ({ name, codeName: null, tableId: 0, columnId: 0 })), rows: [['1', V]] })], 'run1');
  assert.deepEqual(store.secrets(['r1']), []);
  assert.ok(performance.now() - start < allowed(500), `${performance.now() - start} ms`);
  for (const path of ['{smtp,"password}', '{"smtp, password}', '{"a\\", tokens}', '{security,"answer}', '{"security","answer, b}']) assert.deepEqual(await fromPython('select id, config #>> $1 as x from users', [path]), [[V], false], path);
});

test('Python: what a parameter asks for in WHERE hides nothing, and neither does an ordinary path', async () => {
  const shown = async (text, params, more) => assert.deepEqual(await fromPython(text, params, { value: 'dark', ...more }), [[], false], `${text} ${params}`);
  await shown('SELECT "users"."id" AS "id", ("users"."config" ->> $1) AS "x" FROM "users" WHERE ("users"."config" -> $2) = $3', ['theme', 'password', { omitted: true, was: ['hunter'] }]);
  await shown('SELECT `users`.`id` AS `id`, JSON_EXTRACT(`users`.`config`, ?) AS `x` FROM `users` WHERE JSON_EXTRACT(`users`.`config`, ?) = JSON_EXTRACT(?, \'$\')', ['$."theme"', PASSWORD, '"hunter"'], { dialect: 'mysql', value: { omitted: true, was: ['dark'] } });
  for (const text of ['select id, name x from users where config ->> $1 = $2', 'select id, name x from users u join orders o on o.config ->> $1 = u.name order by u.config ->> $1', "select id, case when config ->> $1 = $2 then name else 'password is set' end x from users",
    'select id, case config ->> $1 when $2 then $1 end x from users', 'select id, (select name from orders where config ->> $1 = $2) x from users', 'select id, name x from users where id in (select id from orders where config ->> $1 = $2)',
    'select id, count(config ->> $1) x from users', 'select id, concat(name, $2 in (select config ->> $1 from users)) x from users', 'select id, config ->> $1 is not null x from users', 'select api_keys.id, api_keys.name x from api_keys']) await shown(text, ['password', 'hunter']);
  for (const path of ['theme', 'title', 'tokens']) for (const text of ['select id, config ->> $1 as x from users', 'select id, config #>> array[$1] from users']) await shown(text, [path], { value: '48213', name: /as x/.test(text) ? 'x' : '?column?' });
  assert.deepEqual(await fromPython('select id, config ->> $1 as x from users', ['tokens']), [[V], false], 'a token is no number');
  // A parameter that the process could not tell, as a `timedelta`, asks for no secret where the text takes no path. As they came from Django and SQLAlchemy over psycopg.
  for (const [text, more] of [['SELECT "posts"."id" AS "id", ("posts"."created" + $1) AS "x" FROM "posts"'], ['SELECT posts.id, posts.created + $1 AS x \nFROM posts'], ['select id, date_add(?, interval 1 day) as x from posts', { dialect: 'mysql' }]])
    await shown(text, [{ omitted: true }], { ...more, value: '2027-01-08 10:00:00' });
  // The process cannot say itself that it is one of Python. What a Node app tells is read as before.
  for (const more of [{}, { packed: false }, { params: ['password'] }]) {
    store = new HistoryStore();
    await store.add([catalogOf(), request('r1'), sql('select config ->> $1 as x from users', ['password'], { fields: [{ name: 'x', codeName: null, tableId: 0, columnId: 0 }], rows: [[V]], ...more })], 'run1');
    assert.deepEqual([store.secrets(['r1']), store.hasMoreSecrets(['r1'])], [[], false]);
  }
});

test('a driver that names no column: a number of tokens is no secret, a token is', async () => {
  const counted = [["select id, data->>'$.tokens' as note from users", []], ['select id, cast(sum(tokens) as char) note from users', []], ['select id, t.note from (select id, tokens note from users) t', []], ['select id, data ->> ? as note from users', ['$."tokens"']]];
  for (const dialect of ['sqlite', 'mysql']) for (const [text, params] of counted) {
    for (const value of ['48213', '1,200.50']) assert.deepEqual(await hidden(text, { dialect, params, value }), [[], false], text);
    assert.deepEqual(await hidden(text, { dialect, params }), [['hunter two'], false], text);
  }
  assert.deepEqual(await hidden('select id, t.note from (select id, pin note from users) t', { value: '48213' }), [['48213'], false], 'a secret can be a number');
  assert.deepEqual(await hidden('select id, tokens note from users union select id, pin from users', { value: '48213' }), [['48213'], false], 'one of them may be one');
});

test('a driver that names no column: a secret under another name is a secret too where nobody can say which column it is', async () => {
  for (const text of ['select users.id, password note from users, (select 1 x) t', 'with w as (select * from users) select id, password note from w', 'with w (id, note) as (select id, password from users) select id, note from w',
    'with w (id, note) as (select id, name from users union select id, password from users) select id, note from w',
    'select id, password note from (select * from users) t', 'select id, password note from users union select id, password from users', 'select id, name note from orders union select id, password from users',
    'select t.id, t.note from (select id, password note from users) t', 'select id, password note from users; select 1', 'select id, password note from users where (',
    'with b as (select id, x y from a), a as (select id, password x from users) select id, y note from b', 'select id, lower(password) note from users', 'select id, password as "note [text]" from (select * from users) t',
    "insert into users (password) values ('x') returning id, password note"]) assert.deepEqual(await hidden(text), [['hunter two'], false], text);
  assert.deepEqual(await hidden('select u.id, u.password note from users u', { ownPath: true }), [['hunter two'], false]);
  assert.deepEqual(await hidden('select u.id, u.password note from users u', { catalog: {} }), [['hunter two'], false], 'the catalog does not have it yet');
  assert.deepEqual(await hidden('select id, password note from (select * from users) t', { value: { omitted: true } }), [[], true]);
  assert.deepEqual(await hidden('select * from (select id, name note, password note from users)', { name: 'note:1' }), [['hunter two'], false], 'SQLite counts a name that is there twice');
  assert.deepEqual(await hidden('select id, lower(x) from (select id, password x from users) t', { name: 'lower(x)' }), [['hunter two'], false], 'without a name, the text is one');
  // What is no secret stays on the card, also beside one.
  assert.deepEqual(await hidden('select u.id, u.name note from users u, (select 1 x) t where u.password = 5'), [[], false]);
  assert.deepEqual(await hidden('select u.id, u.name note from users u where u.password = 5', { ownPath: true }), [[], false]);
  assert.deepEqual(await hidden('select t.id, t.note from (select id, name note from users) t'), [[], false]);
  assert.deepEqual(await hidden('select api_keys.id, api_keys.note from api_keys'), [[], false], 'a table in front is no secret');
  assert.deepEqual(await hidden('select id, count(password) note from users'), [[], false]);
  assert.deepEqual(await hidden('select id, password note from users', { unread: undefined }), [[], false], 'a driver that names the columns has its own way');
});

// ---- A column that is declared decimal: SQLite keeps a float there, and the app rounds it

/** A history in which one request has read these prices. `python`: a process of Python has reported. `dialect`: null for Postgres. `isLate`: the catalog comes last. */
async function priced(prices, declared = { type: 'any', decimal: true }, { python = true, before = [], limits = undefined, dialect = 'sqlite', isLate = false } = {}) {
  const history = new HistoryStore(limits);
  const columns = ['id', 'price'].map((column, i) => ({ tableId: 1, schema: 'main', table: 'beans', columnId: i + 1, column, type: 'any', modifier: -1, primaryKey: column === 'id', ...(column === 'price' && declared) }));
  const read = (requestId, rows) => sql('select id, price from beans', [], { requestId, db: 'shop', ...(dialect && { dialect }), rows, rowCount: rows.length,
    fields: columns.map(({ column, columnId }) => ({ name: column, codeName: column, tableId: 1, columnId })) });
  const catalog = { t: 'catalog', db: 'shop', identity: 'shop:file', name: 'shop', searchPath: ['main'], ...(dialect && { dialect }), timeZone: null, columns };
  const events = [request('r0'), read('r0', before.map((price, i) => [100 + i, price])), request('r1'), read('r1', prices.map((price, i) => [i + 1, price]))];
  await history.add(isLate ? [...events, catalog] : [catalog, ...events], 'run1');
  if (python) history.reported('run1');
  const found = (text) => history.find(text, ['en'], ['r1']).fed.map(({ cell }) => `${cell.key.id}.${cell.column}`);
  return Object.assign(found, { history, read });
}

test('the number on screen is a decimal of the database rounded to the decimals that are shown', async () => {
  const found = await priced([58.638, 12.5]);
  assert.deepEqual(found('58.64'), ['1.price']);
  assert.deepEqual(found('58.63'), []);
  assert.deepEqual(found('59'), []);
});

test('rounding joins no two values: one that is written as it stands wins, and of two that round to the same text neither counts', async () => {
  const exact = await priced([58.638, 58.64]);
  assert.deepEqual(exact('58.64'), ['2.price']);
  const both = await priced([58.638, 58.6401]);
  assert.deepEqual(both('58.64'), []);
  assert.deepEqual(both('58.638'), ['1.price']);
  const same = await priced([58.638, 58.638]);
  assert.deepEqual(same('58.64').sort(), ['1.price', '2.price']);
});

test('a column that is not declared decimal is not rounded', async () => {
  const found = await priced([58.638], { type: 'float8' });
  assert.deepEqual(found('58.64'), []);
});

test('only a number with two decimals is looked for rounded: 4.5 stars beside a price of 4.52 are no price', async () => {
  const found = await priced([4.52, 12.46]);
  assert.deepEqual(found('4.5'), []);
  assert.deepEqual(found('12.5'), []);
  assert.deepEqual(found('4.52'), ['1.price']);
});

test('what an earlier request has exactly counts more than a rounded value of this one', async () => {
  const found = await priced([58.638], undefined, { before: [58.64] });
  assert.deepEqual(found('58.64'), []);
  assert.deepEqual(found.history.find('58.64', ['en'], ['r1']).older.map(({ value }) => value), [58.64]);
});

test('without Python no decimal is rounded, so a Node app gets the answers it had', async () => {
  const found = await priced([58.638], undefined, { python: false });
  assert.deepEqual(found('58.64'), []);
  assert.deepEqual(found('58.638'), ['1.price']);
});

const asShown = (text) => ({ text, locales: ['en'], evidence: [], rowHints: [], rival: false, literal: false, cut: false, origin: null });
const cardOf = (history, text, stored) => answerPage({ store: history, readNow: async () => ({ stored }), root: () => null }, 'card', { requestIds: ['r1'], shown: asShown(text), label: null, page: '/', lang: 'en' });

test('a process of Python counts for its own run, not for another one in the same folder', async () => {
  const { history } = await priced([58.638], undefined, { python: false });
  history.reported('run2');
  assert.equal((await cardOf(history, '58.64', '58.638')).source.kind, 'missing');
  history.reported('run1');
  assert.equal((await cardOf(history, '58.64', '58.638')).source.kind, 'weak');
});

test('a card says that the screen shows a number rounded, with the value that was read, also where a float only has a rest', async () => {
  const note = (card) => viewOf(card).notes.filter((one) => one.includes('rounded'));
  const viewOf = (card) => cardView(card, 'en', 10);
  for (const [read, text, said] of [[4.496, '4.50', '4.496'], [107.69000000000001, '107.69', '107.69000000000001'], [12.9, '12.90', null], [58.638, '58.638', null]]) {
    const { history } = await priced([read]);
    const card = await cardOf(history, text, String(read));
    assert.equal(card.source.kind, 'weak', text);
    assert.deepEqual(note(card), said === null ? [] : [texts.en.card.rounded(said)], text);
    assert.equal(card.prompt.includes(texts.en.card.rounded(said)), said !== null, text);
  }
  assert.notEqual(texts.tr.card.rounded('1'), texts.en.card.rounded('1'));
});

test('the zone that Django shows times in is kept for its run, and what is no zone is refused', async () => {
  const history = new HistoryStore(), columns = [['id', 'int4'], ['at', 'timestamptz']].map(([column, type], i) => ({ tableId: 1, schema: 'public', table: 'visits', columnId: i + 1, column, type, modifier: -1, primaryKey: column === 'id' }));
  const moment = '2027-07-15T03:00:00+00:00', shown = 'July 15, 2027, 8:30 a.m.';
  await history.add([{ t: 'catalog', db: 'shop', identity: 'shop:1', name: 'shop', searchPath: ['public'], timeZone: null, columns }, request('r1'),
    sql('select id, at from visits', [], { db: 'shop', fields: columns.map(({ column, columnId }) => ({ name: column, codeName: column, tableId: 1, columnId })), rows: [[1, moment]] })], 'run1');
  const found = () => history.find(shown, ['en'], ['r1']).fed.length;
  const local = sameValue(shown, moment, ['en']) ? 1 : 0;
  for (const junk of ['Mars/Base', '', 5, null, {}]) history.reported('run1', junk);
  assert.equal(found(), local);
  history.reported('run2', 'Asia/Kolkata');
  assert.equal(found(), local);
  history.reported('run1', 'Asia/Kolkata');
  assert.equal(found(), 1);
});

// ---- A TIME of MySQL: Python reads it as a length of time, which prints itself in its own way

const MYSQL = { dialect: 'mysql' };
const LENGTHS = [['08:30:00', '8:30:00'], ['08:00:00.5', '8:00:00.500000'], ['23:59:59.000', '23:59:59'], ['00:00:00', '0:00:00'], ['10:00:00', '10:00:00']];

test('a time is found as Python prints it, and as it stands', async () => {
  for (const isLate of [false, true]) {
    const found = await priced(LENGTHS.map(([time]) => time), { type: 'time' }, { ...MYSQL, isLate });
    for (const [i, [time, text]] of LENGTHS.entries()) assert.deepEqual([found(text), found(time)], [[`${i + 1}.price`], [`${i + 1}.price`]], text);
  }
  const found = await priced(LENGTHS.map(([time]) => time), { type: 'time' }, MYSQL);
  for (const text of ['8:30', '8:30:01', '08:00:00.500000', '30:00', ':30:00']) assert.deepEqual(found(text), [], text);
});

test('only a time of MySQL is looked for so, and only in an app of Python: of Postgres Python gets one that it prints with the zero', async () => {
  for (const [type, options] of [['varchar', MYSQL], ['time', { ...MYSQL, python: false }], ['time', { dialect: null }], ['time', { dialect: 'sqlite' }]]) {
    const found = await priced(['08:30:00', '00:00:00'], { type }, options);
    assert.deepEqual([found('8:30:00'), found('0:00:00'), found('08:30:00')], [[], [], ['1.price']], `${type} ${JSON.stringify(options)}`);
  }
});

test('a time that the history has forgotten is not found as Python prints it either', async () => {
  const { history, read } = await priced(['08:30:00'], { type: 'time' }, { ...MYSQL, limits: { requests: 4, cells: 100 } }), older = (text) => history.find(text, ['en'], ['r2']).older.length;
  await history.add([request('r2'), read('r2', [[2, '09:15:00']])], 'run1');
  assert.deepEqual([older('08:30:00'), older('8:30:00')], [1, 1]);
  await history.add(Array.from({ length: 9 }, (_, i) => [request(`x${i}`), read(`x${i}`, [[3 + i, '10:00:00']])]).flat(), 'run1');
  assert.deepEqual([older('08:30:00'), older('8:30:00')], [0, 0]);
});

test('300 texts that are nowhere take no time beside 5,000 decimals', async () => {
  const found = await priced(Array.from({ length: 5_000 }, (_, i) => i + 0.001));
  found('1.00');
  const from = performance.now();
  for (let i = 0; i < 300; i++) found(`${200_000 + i}.37`);
  assert.ok(performance.now() - from < allowed(100), `${performance.now() - from} ms`);         // it took 2 before decimals were rounded
});

test('the note that the screen shows a number rounded stands before what is said of the value now', async () => {
  const { history } = await priced([58.638]);
  const card = await cardOf(history, '58.64', '7.25');
  const note = texts.en.card.rounded('58.638');
  assert.equal(card.unseen !== 'no', true, card.unseen);
  assert.equal(cardView(card, 'en', 10).notes[0], note);
  const lines = card.prompt.split('\n'), at = lines.indexOf(note);
  assert.ok(at >= 0 && lines.findIndex((line) => line.includes('7.25')) > at, card.prompt);
  assert.equal(cardView(card, 'tr', 10).notes[0], texts.tr.card.rounded('58.638'));
});

test('a run keeps every zone that its projects of Django have told', async () => {
  const history = new HistoryStore(), columns = [['id', 'int4'], ['at', 'timestamptz']].map(([column, type], i) => ({ tableId: 1, schema: 'public', table: 'visits', columnId: i + 1, column, type, modifier: -1, primaryKey: column === 'id' }));
  await history.add([{ t: 'catalog', db: 'shop', identity: 'shop:1', name: 'shop', searchPath: ['public'], timeZone: null, columns }, request('r1'),
    sql('select id, at from visits', [], { db: 'shop', fields: columns.map(({ column, columnId }) => ({ name: column, codeName: column, tableId: 1, columnId })), rows: [[1, '2027-07-15T03:00:00+00:00'], [2, '2027-07-15T12:30:00+00:00']] })], 'run1');
  const ids = () => history.find('July 15, 2027, 8:30 a.m.', ['en'], ['r1']).fed.map(({ cell }) => cell.key.id).sort();
  history.reported('run1', 'Asia/Kolkata');                  // 03:00 UTC is 8:30 there
  history.reported('run1', 'America/New_York');              // and 12:30 UTC is 8:30 there
  history.reported('run1');
  assert.deepEqual(ids(), ['1', '2'], 'both fit: more than one cell');
  assert.deepEqual(history.zonesOf('r1'), ['Asia/Kolkata', 'America/New_York']);
});

test('a run keeps the newest four zones', () => {
  const history = new HistoryStore();
  history.add([request('r1')], 'run1');
  return history.settled().then(() => {
    for (const zone of ['Europe/Istanbul', 'Asia/Kolkata', 'Europe/Paris', 'Asia/Tokyo', 'Europe/London', 'Asia/Kolkata', 'America/New_York']) history.reported('run1', zone);
    assert.deepEqual(history.zonesOf('r1'), ['Asia/Tokyo', 'Europe/London', 'Asia/Kolkata', 'America/New_York']);
  });
});

test('two projects of Django in one run on MySQL: a length of time and a moment in either zone are found, and after a change the old one is stale until the page has the new one', async () => {
  const history = new HistoryStore(), more = { db: 'shop', dialect: 'mysql' };
  const columns = [['id', 'int4'], ['opens', 'time'], ['seen', 'timestamp']].map(([column, type], i) => ({ tableId: 1, schema: 'shop', table: 'shops', columnId: i + 1, column, type, modifier: -1, primaryKey: column === 'id' }));
  const fields = columns.map(({ column, columnId }) => ({ name: column, codeName: column, tableId: 1, columnId }));
  await history.add([{ t: 'catalog', db: 'shop', dialect: 'mysql', identity: 'shop:1', name: 'shop', searchPath: ['shop'], timeZone: 'UTC', columns }, request('r1', { at: 10 }),
    sql('select id, opens, seen from shops', [], { ...more, at: 20, fields, rows: [[1, '08:30:00', '2027-07-15T03:00:00+00:00']] }), request('save', { at: 30, method: 'POST' }),
    sql('update shops set opens = ?, seen = ? where id = ?', ['09:15:00', '2027-07-15 14:00:00', 1], { ...more, requestId: 'save', at: 40 })], 'run1');
  for (const zone of ['Asia/Kolkata', 'America/New_York']) history.reported('run1', zone);
  const stored = { opens: ['08:30:00', '09:15:00'], seen: ['2027-07-15 03:00:00.000', '2027-07-15 14:00:00.000'] };
  const causes = async (text, column, held, isChanged = true) => {
    const shown = { ...asShown(text), origin: 'server', single: false, held }, readNow = async () => ({ stored: stored[column][Number(isChanged)] });
    const { source, diagnoses } = await answerPage({ store: history, readNow, root: () => null }, 'card', { requestIds: ['r1'], shown, label: null, page: '/', lang: 'en' });
    assert.equal(source.read?.cell.column, column, text);
    return diagnoses.map(({ kind, writer }) => `${kind} ${writer?.requestId}`);
  };
  // 03:00 UTC is 8:30 in Kolkata, and 11 in the evening before in New York. 14:00 UTC is 19:30 and 10:00.
  const inKolkata = 'July 15, 2027, 8:30 a.m.', inNewYork = 'July 14, 2027, 11 p.m.', newInKolkata = 'July 15, 2027, 7:30 p.m.', newInNewYork = 'July 15, 2027, 10 a.m.';
  for (const [text, column, fresh] of [['8:30:00', 'opens', ['9:15:00', '09:15:00']], [inKolkata, 'seen', [newInKolkata, newInNewYork]], [inNewYork, 'seen', [newInKolkata, newInNewYork]]]) {
    assert.deepEqual(await causes(text, column, []), ['stale save'], text);
    assert.deepEqual(await causes(text, column, [], false), [], `${text}, not changed`);
    for (const held of fresh) assert.deepEqual(await causes(text, column, [held]), [], `${text}, the page holds ${held}`);
    assert.deepEqual(await causes(text, column, ['10:45:00', 'July 15, 2027, 9:15 a.m.']), ['stale save'], `${text}, the page holds something else`);
  }
});

test('a database that got another one under its name: who waited for the first catalog of the old one waits no more', async () => {
  const own = new HistoryStore();
  await own.add([write('1')], 'run1', 'process1');
  const began = performance.now(), waited = own.settled();
  await new Promise((resolve) => setImmediate(resolve));       // `settled` has begun to wait
  await own.forgetCatalog('run1', 'local');
  await waited;
  assert.ok(performance.now() - began < allowed(2_000), 'and not the five seconds that a first catalog may take');
});
