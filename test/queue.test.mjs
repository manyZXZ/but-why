import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HistoryStore } from '../dist/collector/store.js';
import { Queue } from '../dist/preload/queue.js';

const LONG = 'x'.repeat(100);
const rowsOf = (count) => Array.from({ length: count }, (_, i) => [i, LONG]);
const sql = (requestId, text, rows = 0, more) => ({ t: 'sql', requestId, text, rows: rowsOf(rows), truncated: false, error: null, ...more });
const list = (requestId, name) => sql(requestId, `select * from ${name}`, 100);                                 // about 11 KB
const request = (id) => ({ t: 'request', id, method: 'GET', path: '/', at: 1 }), response = (id) => ({ t: 'response', id, status: 200, at: 2 });
const commit = { t: 'tx', tx: 'a', state: 'commit', savepoint: null, at: 3 };

/** Everything that waits, as the collector gets it. */
function all(queue) {
  const batches = [];
  while (queue.length) batches.push(queue.take());
  return batches.flatMap(({ body }) => (body ? JSON.parse(body) : []));
}
/** One word per event: `r1 a 100` is a read of `a` with its 100 rows. */
const said = (events) => events.map((event) => {
  const { t, requestId, id, text, action, rows, result, truncated, tx, db } = event;
  if (t === 'dropped') return requestId === null ? 'a write is missing' : `${requestId} is incomplete`;
  if (t === 'sql') return `${requestId} ${text.replace('select * from ', '')} ${rows.length}${truncated ? ' cut' : ''}`;
  if (t === 'objects') return `${requestId} ${action} ${result && result.length}${truncated ? ' cut' : ''}`;
  return [t, id ?? tx ?? db ?? event.name].join(' ');
});
const filled = (most, ...events) => {
  const queue = new Queue(most);
  for (const event of events) queue.push(event);
  return queue;
};

test('what waits goes out in order, in batches of 500 events or about 128 KB', () => {
  const small = Array.from({ length: 1_200 }, (_, n) => response(`r${n}`)), queue = filled(undefined, ...small), sizes = [];
  const got = [];
  while (queue.length) {
    const events = JSON.parse(queue.take().body);
    sizes.push(events.length);
    got.push(...events);
  }
  assert.deepEqual([sizes, got], [[500, 500, 200], small]);

  const large = Array.from({ length: 40 }, (_, n) => sql(`r${n}`, 'select 1', n === 20 ? 9_000 : 100, { params: ['ışığ', '"€"\u2028'] })), other = filled(undefined, ...large);
  const batches = [];
  while (other.length) batches.push(other.take().body);
  assert.deepEqual(batches.flatMap((body) => JSON.parse(body)), large);
  const lengths = batches.map((body) => body.length), one = Buffer.byteLength(JSON.stringify(large[0]));
  assert.equal(lengths.filter((length) => length > 2 ** 17 + one).length, 1, `only the one that is large by itself: ${lengths}`);
  assert.ok(lengths.length >= 4 && lengths.length <= 6, `${lengths}`);
});

test('a function goes with the batch that has the last event before it', () => {
  const queue = new Queue(), called = [];
  const step = (name) => () => called.push(name);
  queue.push(step('first'));
  for (let n = 0; n < 500; n++) queue.push(response(`r${n}`));
  queue.push(step('second'));
  queue.push(response('last'));
  queue.push(step('third'));
  const run = ({ items }) => { for (const item of items) if (typeof item === 'function') item(); };
  run(queue.take());
  assert.deepEqual([called, queue.length], [['first', 'second'], 2]);
  run(queue.take());
  assert.deepEqual([called, queue.length], [['first', 'second', 'third'], 0]);
  queue.push(step('alone'));
  assert.equal(queue.take().body, null);
});

test('above the limit the rows of the oldest reads go, and their requests are told. Writes, transactions and the newest reads stay', () => {
  const written = sql('r1', 'update a set b = 1 returning *', 100, { tx: 'a' });
  const events = [request('r1'), list('r1', 'a'), written, list('r1', 'b'), commit, response('r1'), request('r2'), list('r2', 'c'), response('r2'), request('r3'), list('r3', 'd')];
  assert.deepEqual(all(filled(200_000, ...events)), events);
  const queue = filled(200_000, ...events);
  queue.dropReads(45_000);
  assert.deepEqual(said(all(queue)), ['request r1', 'r1 a 0 cut', 'r1 is incomplete', 'r1 update a set b = 1 returning * 100', 'r1 b 0 cut', 'tx a',
    'response r1', 'request r2', 'r2 c 100', 'response r2', 'request r3', 'r3 d 100']);
});

test('which queries are reads', () => {
  const texts = { read: ['select 1', '-- a list\nSELECT * from "updates"', '(select a from b) union select last_update from c', 'with a as (select 1) select * from a', 'table a', 'show all'],
    other: ['insert into a values (1) returning *', 'with a as (delete from b returning *) select * from a', 'select 1; Update a set b = 1', 'select * from a for update', 'call a()'] };
  const kept = (event) => said(all(filled(20_000, request('r1'), event, list('r2', 'b'))))[1];
  for (const text of texts.read) assert.match(kept(sql('r1', text, 100)), / 0 cut$/, text);
  for (const text of texts.other) assert.match(kept(sql('r1', text, 100)), / 100$/, text);
  const objects = (action, error = null) => ({ t: 'objects', requestId: 'r1', action, args: {}, result: rowsOf(100), truncated: false, error });
  for (const action of ['findMany', 'findFirst', 'findUniqueOrThrow', 'groupBy', 'aggregate', 'count']) assert.equal(kept(objects(action)), `r1 ${action} null cut`);
  for (const action of ['createManyAndReturn', 'updateMany', 'upsert', 'delete', 'queryRaw', 'executeRaw']) assert.equal(kept(objects(action)), `r1 ${action} 100`);
  assert.equal(kept(objects('findMany', { code: null, message: 'no' })), 'r1 findMany 100');                     // an error is worth more than rows
});

test('a read goes as a whole when it is little more than its rows, when it lost them before, and outside of every request', () => {
  const few = Array.from({ length: 30 }, (_, n) => sql(`r${n % 3}`, `select * from a${n}`, 1, { params: [LONG] })), some = said(all(filled(12_000, ...few)));
  assert.deepEqual([some.slice(0, 3), some.at(-1)], [['r0 is incomplete', 'r1 is incomplete', 'r2 is incomplete'], 'r2 a29 1']);
  assert.ok(some.length > 10 && some.slice(3).every((one) => one.endsWith(' 1')), some.join());

  const outside = said(all(filled(40_000, ...Array.from({ length: 9 }, (_, n) => list(null, `a${n}`)))));
  assert.ok(outside.length > 1 && outside.length < 9 && outside.at(-1) === 'null a8 100' && outside.every((one) => one.endsWith(' 100')), outside.join());

  const many = said(all(filled(40_000, ...Array.from({ length: 300 }, (_, n) => list('r1', `a${n}`)))));
  assert.equal(many.at(-1), 'r1 a299 100');
  assert.ok(many.filter((one) => one.endsWith(' 100')).length >= 2, many.join());                                 // the old ones do not push out the new ones
  assert.equal(many[0], 'r1 is incomplete');
});

test('when writes alone are too much, the oldest go too, and that is told. A request keeps its name', () => {
  const events = [request('r1'), ...Array.from({ length: 300 }, (_, n) => sql('r1', `insert into a values (${n})`)), commit, response('r1')];
  const got = said(all(filled(60_000, ...events)));
  assert.deepEqual([got[0], new Set(got.slice(1, 3)), got.slice(-3)], ['request r1', new Set(['r1 is incomplete', 'a write is missing']),
    ['r1 insert into a values (299) 0', 'tx a', 'response r1']]);
  assert.ok(got.length > 40, got.join());
  assert.equal(new Set(got).size, got.length, 'it is told once');
});

test('when the process ends only reads go, however much is left', () => {
  const writes = Array.from({ length: 50 }, (_, n) => sql('r1', `insert into a values (${n})`)), queue = filled(undefined, request('r1'), list('r1', 'a'), ...writes, list('r2', 'b'));
  queue.dropReads(20_000);
  assert.deepEqual(said(all(queue)), ['request r1', 'r1 is incomplete', ...writes.map((_, n) => `r1 insert into a values (${n}) 0`), 'r2 is incomplete']);
});

test('when requests alone are too much, the oldest go. What a new collector needs always stays', () => {
  const queue = new Queue(50_000), catalog = { t: 'catalog', db: 'a', columns: rowsOf(1_000) };
  queue.push(catalog, true);
  for (let n = 0; n < 1_000; n++) queue.push(request(`r${n}`));
  const got = said(all(queue));
  assert.deepEqual([got[0], got.at(-1)], ['catalog a', 'request r999']);
  assert.ok(got.length > 30 && got.length < 200, `${got.length} events`);

  const words = new Queue(20_000);
  for (let n = 0; n < 1_000; n++) for (const event of [request(`r${n}`), sql(`r${n}`, 'select 1', 1)]) words.push(event);
  assert.ok(JSON.stringify(all(words)).length < 20_000);     // every request here has lost a read, so each has a word for that
});

test('a new collector gets what it needs before everything else, and what the one before did not answer', () => {
  const queue = new Queue(), catalog = (name) => ({ t: 'catalog', db: 'a', name });
  queue.push(catalog('old'), true);
  queue.push(request('r1'));
  const { items } = queue.take();
  queue.push(request('r2'));
  queue.push(catalog('new'), true);
  queue.push(request('r3'));
  queue.putBack(items);
  queue.greet([catalog('new'), { t: 'watching', name: 'pg' }]);
  assert.deepEqual(all(queue).map((event) => event.name ?? event.id), ['new', 'pg', 'r1', 'r2', 'r3']);

  const small = new Queue(40_000), names = Array.from({ length: 50 }, (_, n) => ({ t: 'watching', name: `library ${n}` }));
  for (let n = 0; n < 5; n++) small.greet(names);
  small.push(list('r1', 'a'));
  assert.deepEqual(said(all(small)).at(-1), 'r1 a 100', 'the old ones do not count any more');
});

test('emptied, nothing stays but the word that a write is missing', () => {
  const queue = filled(30_000, request('r1'), list('r1', 'a'), list('r1', 'b'), response('r1'));
  queue.push(() => assert.fail('it has not arrived'));
  queue.clear();
  assert.equal(queue.length, 0);
  for (const name of ['c', 'd']) queue.push(list('r2', name));
  assert.deepEqual(said(all(queue)), ['r2 c 100', 'r2 d 100'], 'there is room again');
  for (const event of [request('r1'), sql('r1', 'delete from a'), response('r1')]) queue.push(event);
  queue.clear();
  queue.clear();                                             // nobody has heard of it yet
  assert.deepEqual(said(all(queue)), ['a write is missing']);
  queue.clear();
  assert.equal(queue.length, 0);
});

/** The same numbers on every run. */
const random = (seed) => (most) => { seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31; return Math.floor(seed / 2 ** 31 * most); };

test('whatever an app does, the limit holds, the order stays and nothing is dropped without a word', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const next = random(seed), most = 300_000 + next(300_000), queue = new Queue(most), given = [], got = [], what = `seed ${seed}, ${most} bytes`;
    const push = (event) => { given.push(event); queue.push(event); };
    const take = () => {
      let batch = queue.take();
      while (next(3) === 0) {                                // the collector is gone, and another one comes
        queue.putBack(batch.items);
        batch = queue.take();
      }
      got.push(...JSON.parse(batch.body));
      return batch.body.length;
    };
    const takeAll = () => { let size = 0; while (queue.length) size += take(); assert.ok(size <= most, `${what}: ${size}`); };
    for (let n = 0; n < 600; n++) {
      const id = next(8) ? `r${n - next(Math.min(n, 9) + 1)}` : null, text = `/* ${n} */ `;
      push(request(`r${n}`));
      const what = next(10);
      if (what < 6) push(sql(id, `${text}select 1`, [1, 5, 100, 200][next(4)]));
      else if (what < 8) push(sql(id, `${text}insert into a values (1)`, next(3)));
      else push({ ...commit, tx: `t${n}` });
      if (next(30) === 0) take();
      if (n === 599 || next(200) === 0) takeAll();
    }

    const nameOf = ({ t, id, tx, text }) => id ?? tx ?? text ?? t, order = new Map(given.map((event, i) => [nameOf(event), i]));
    const arrived = new Map(got.filter(({ t }) => t !== 'dropped').map((event) => [nameOf(event), event]));
    const places = [...arrived.keys()].map((name) => order.get(name));
    assert.deepEqual(places, places.toSorted((a, b) => a - b), what);
    const told = new Set(got.filter(({ t }) => t === 'dropped').map(({ requestId }) => requestId));
    for (const event of given) {
      const one = arrived.get(nameOf(event)), isWhole = one && (!one.truncated || event.truncated);
      if (event.t === 'request' || isWhole) continue;
      if (event.t === 'tx' || /insert/.test(event.text)) assert.ok(told.has(null), `${what}: a write is missing`);
      if (event.requestId) assert.ok(told.has(event.requestId), `${what}: ${event.requestId} is incomplete`);
    }
  }
});

test('the history knows which requests are incomplete, and that a write is missing', async () => {
  const catalog = { t: 'catalog', db: 'app', identity: 'i', name: 'shop', searchPath: ['public'], timeZone: null, columns: ['id', 'title'].map((column, i) => (
    { tableId: 7, schema: 'public', table: 'items', columnId: i + 1, column, type: i ? 'text' : 'int4', primaryKey: !i, modifier: -1, generated: null, view: false, triggered: 0 })) };
  const query = (requestId, text, rows, rowCount = rows) => ({ ...sql(requestId, text, rows), site: { file: 'a.ts', line: 1 }, at: 5, via: null, db: 'app', tx: null, params: [], rowCount,
    fields: ['id', 'title'].map((name, i) => ({ name, codeName: null, tableId: 7, columnId: i + 1 })) });
  const known = async (most, ...events) => {
    const queue = new Queue(most), store = new HistoryStore();
    queue.push(catalog, true);
    for (const event of events) queue.push(event);
    await store.add(all(queue), 'run', 'process');
    return [...['r1', 'r2'].map((id) => { const { incomplete, truncated, queries } = store.request(id); return [store.reads([id]).length, incomplete, truncated, queries.length]; }), store.forgotWrites];
  };
  const pages = ['r1', 'r2'].flatMap((id) => [request(id), query(id, 'select id, title from items', 100), response(id)]);
  assert.deepEqual(await known(200_000, ...pages), [[200, false, false, 1], [200, false, false, 1], false]);
  assert.deepEqual(await known(20_000, ...pages), [[0, true, true, 1], [200, false, false, 1], false]);
  const writes = Array.from({ length: 100 }, (_, n) => query('r1', `insert into items values (${n}, 'a')`, 0, 1));
  assert.deepEqual((await known(20_000, request('r1'), request('r2'), ...writes)).at(-1), true);
});

const wrote = (collection, row = null, more) => ({ t: 'docs', requestId: 'r1', collection, writes: [{ row }], docs: [], error: null, ...more });

test('an event that still learns something keeps its place, and everything behind it waits', () => {
  const queue = filled(undefined, request('r1')), settle = queue.hold(wrote('users'));
  queue.push(response('r1'));
  assert.deepEqual([queue.length, queue.isHeld], [1, true]);
  assert.deepEqual(all(queue), [request('r1')]);
  assert.deepEqual([queue.length, queue.take().body], [0, null]);
  settle(wrote('users', 5));
  settle(wrote('users', 6));
  assert.equal(queue.isHeld, false);
  assert.deepEqual(all(queue), [wrote('users', 5), response('r1')], 'the first answer counts');
});

test('two such events: the second is known first', () => {
  const queue = new Queue(), first = queue.hold(wrote('a')), second = queue.hold(wrote('b'));
  second(wrote('b', 2));
  assert.equal(queue.length, 0);
  first();
  assert.deepEqual(all(queue), [wrote('a'), wrote('b', 2)], 'without an answer it goes out as it was');
});

test('at the end nobody waits any more', () => {
  const queue = new Queue(), settle = queue.hold(wrote('a'));
  queue.push(response('r1'));
  queue.release();
  settle(wrote('a', 1));
  assert.deepEqual([queue.isHeld, all(queue)], [false, [wrote('a'), response('r1')]]);
});

test('an event that was dropped while it waited holds nobody up', () => {
  const cleared = new Queue(), settle = cleared.hold(wrote('a'));
  cleared.clear();
  cleared.push(response('r1'));
  assert.equal(cleared.length, 2);
  assert.deepEqual(said(all(cleared)), ['a write is missing', 'response r1']);
  settle(wrote('a', 1));
  assert.deepEqual([cleared.length, cleared.isHeld], [0, false]);

  const full = new Queue(3_000), late = full.hold(wrote('a', LONG.repeat(20)));
  for (let n = 0; n < 5; n++) full.push(wrote('b', LONG.repeat(5)));
  full.push(response('r1'));
  assert.ok(full.length > 0 && full.length <= 7, String(full.length));
  late(wrote('a', 1));
  assert.ok(all(full).every(({ collection }) => collection !== 'a'));
});

test('documents that were read are cut before a write is lost', () => {
  const queue = filled(4_000, { ...wrote('users'), writes: [], docs: Array.from({ length: 50 }, () => LONG), truncated: false }, wrote('users', 1));
  assert.deepEqual(all(queue).map(({ t, docs, writes, truncated }) => (t === 'docs' ? [docs.length, writes.length, truncated] : t)), [[0, 0, true], 'dropped', [0, 1, undefined]]);
});
