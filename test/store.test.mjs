import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { answerPage } from '../dist/collector/api.js';
import { pageOf } from '../dist/collector/diagnose.js';
import { HistoryStore } from '../dist/collector/store.js';
import { cardPrompt, cardView } from '../dist/shared/sentences.js';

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
