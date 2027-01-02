// A value that a transaction of the app wrote itself and that was never saved: the record did not change after the page read it, so that is not said.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { answerPage } from '../dist/collector/api.js';
import { diagnoseValue, pageOf } from '../dist/collector/diagnose.js';
import { findSource } from '../dist/collector/match.js';
import { HistoryStore } from '../dist/collector/store.js';
import { cardPrompt, cardView } from '../dist/shared/sentences.js';
import { texts } from '../dist/shared/text.js';
import { shownAs } from './support/history.mjs';
import { allowed } from './support/speed.mjs';

const COLUMNS = ['id', 'coins'];
const catalog = { t: 'catalog', db: 'local', identity: 'shop:5:1', name: 'shop', searchPath: ['public'], timeZone: null,
  columns: COLUMNS.map((column, i) => ({ tableId: 20_000, schema: 'public', table: 'users', columnId: i + 1, column, type: i ? 'int4' : 'text', primaryKey: !i })) };

/** Events of one app, in the order in which they are told. Each happens ten milliseconds after the one before. */
function app() {
  let at = 0;
  const events = [catalog];
  const add = (event) => (events.push(event), steps);
  const sql = (requestId, text, params, more) => add({ t: 'sql', via: null, db: 'local', tx: null, text, params, fields: [], rows: [], truncated: false, rowCount: 1, error: null,
    requestId, site: { file: 'app.py', line: 3 }, at: at += 10, ...more });
  const steps = {
    returning: (id, text, params, coins) => sql(id, text, params, { tx: 'tx1', fields: COLUMNS.map((name, i) => ({ name, codeName: null, tableId: 20_000, columnId: i + 1 })), rows: [['u1', coins]] }),
    request: (id, method = 'GET') => add({ t: 'request', id, method, path: '/coins', at: at += 10 }),
    write: (id, coins, tx = null) => sql(id, 'update users set coins = $1 where id = $2', [coins, 'u1'], { tx }),
    writeAll: (id, coins, tx = null) => sql(id, 'update users set coins = $1', [coins], { tx }),
    /** `late`: the app tells it only now, as Python does when the rows are used up; it ran at this time. */
    read: (id, coins, tx = null, late) => sql(id, 'select id, coins from users', [], { tx, fields: COLUMNS.map((name, i) => ({ name, codeName: null, tableId: 20_000, columnId: i + 1 })),
      rows: [['u1', coins]], ...(late !== undefined && { ranAt: late }) }),
    end: (state, tx = 'tx1', savepoint = null) => add({ t: 'tx', tx, state, savepoint, at: at += 10 }),
    now: () => at,
    events, sql, fields: COLUMNS.map((name, i) => ({ name, codeName: null, tableId: 20_000, columnId: i + 1 })),
  };
  return steps;
}

/** What the card of the page that request `id` drew says about `shown`, with `now` in the database. */
async function ask(steps, shown, now, id = 'page') {
  const store = new HistoryStore();
  await store.add(steps.events, 'run1');
  const sources = { store, root: () => null, readNow: async () => (now === null ? { error: 'timeout' } : now === 'gone' ? { gone: true } : { stored: String(now) }) };
  const card = await answerPage(sources, 'card', { requestIds: [id], shown: shownAs(String(shown)), label: null, page: '/coins', lang: 'en' });
  const page = pageOf(store, [id]), { fed, older } = store.find(String(shown), ['en'], [id]);
  const source = findSource(shownAs(String(shown)), fed, older, [id], store, false);
  return { card, causes: card.diagnoses.map(({ kind }) => kind), asked: diagnoseValue(page, shownAs(String(shown)), source, null).map(({ kind }) => kind), store };
}

const saved = () => app().request('first', 'POST').write('first', 50);
const open = () => saved().request('page', 'POST').write('page', 20, 'tx1').read('page', 20, 'tx1');

for (const [name, steps] of [
  ['a forgotten commit', open],
  ['a transaction that was rolled back', () => open().end('rollback')],
  ['an update without a condition', () => saved().request('page', 'POST').writeAll('page', 20, 'tx1').read('page', 20, 'tx1').end('rollback')],
  ['a read that is told after the rollback', () => { const steps = saved().request('page', 'POST').write('page', 20, 'tx1'), ran = steps.now() + 1; return steps.end('rollback').read('page', 20, 'tx1', ran); }],
  ['a later request on a connection that stayed open', () => saved().request('post', 'POST').write('post', 20, 'tx1').request('page').read('page', 20, 'tx1')],
  ['a savepoint that took back what the page shows', () => saved().request('page', 'POST').write('page', 30, 'tx1').end('savepoint', 'tx1', 'a').write('page', 20, 'tx1')
    .read('page', 20, 'tx1').end('rollback-to', 'tx1', 'a').end('commit')],
]) {
  test(`${name}: the record did not change, so the card does not say that it did`, async () => {
    const { card, causes, asked } = await ask(steps(), 20, 50);
    assert.equal(card.source.read?.value, 20);
    assert.deepEqual([causes, asked], [[], []]);
    assert.ok(!/stale|changed to/.test(card.prompt), card.prompt);
  });
}

for (const [name, steps] of [
  ['the value was saved and changed later', () => open().end('commit').request('other', 'POST').write('other', 99)],
  ['a savepoint was rolled back, the value was written before it', () => saved().request('page', 'POST').write('page', 20, 'tx1').end('savepoint', 'tx1', 'a').write('page', 30, 'tx1')
    .end('rollback-to', 'tx1', 'a').read('page', 20, 'tx1').end('commit').request('other', 'POST').write('other', 99)],
  ['a savepoint was rolled back, the value was read before it', () => open().end('savepoint', 'tx1', 'a').write('page', 30, 'tx1').end('rollback-to', 'tx1', 'a').end('commit')
    .request('other', 'POST').write('other', 99)],
  ['a savepoint was rolled back, the value was written after it', () => saved().request('page', 'POST').end('savepoint', 'tx1', 'a').write('page', 30, 'tx1').end('rollback-to', 'tx1', 'a')
    .write('page', 20, 'tx1').read('page', 20, 'tx1').end('commit').request('other', 'POST').write('other', 99)],
  ['the transaction read before it wrote', () => app().request('page', 'POST').read('page', 20, 'tx1').write('page', 30, 'tx1').end('rollback').request('other', 'POST').write('other', 99)],
  ['another request saved the same value', () => open().end('rollback').request('other', 'POST').write('other', 20).request('third', 'POST').write('third', 99)],
  ['the value was there before', () => app().request('first').read('first', 20).request('page', 'POST').write('page', 20, 'tx1').read('page', 20, 'tx1').end('rollback')
    .request('other', 'POST').write('other', 99)],
]) {
  test(`a stale screen stays one: ${name}`, async () => {
    const { causes, asked } = await ask(steps(), 20, 99);
    assert.deepEqual([causes, asked], [['stale'], ['stale']]);
  });
}

// A savepoint that was never seen: nobody knows what its rollback has taken back.
const unknown = () => open().end('rollback-to', 'tx1', 'unseen').end('commit');

test('an end that is not known is no rollback', async () => {
  assert.deepEqual((await ask(unknown(), 20, 99)).causes, ['stale']);
});

test('an end that is not known, and the database holds what it held before: the value was never saved', async () => {
  assert.deepEqual((await ask(unknown(), 20, 50)).causes, []);
});

const UPDATE = 'update users set coins = $1 where id = $2 returning id, coins', INSERT = 'insert into users (coins) values ($1)';
const posted = () => saved().request('page', 'POST'), fresh = () => app().request('page', 'POST');

for (const [name, steps, now] of [
  ['an update that gives back what it wrote', () => posted().returning('page', UPDATE, [20, 'u1'], 20).end('rollback'), 50],
  ['an insert that gives back the row', () => fresh().returning('page', INSERT + ' returning id, coins', [20], 20), 'gone'],
  ['an insert whose key is not known, then a list', () => fresh().sql('page', INSERT, [20], { tx: 'tx1' }).read('page', 20, 'tx1').end('rollback'), 'gone'],
  ['several inserts of one text, then a list', () => fresh().sql('page', INSERT, [20], { tx: 'tx1', even: true, rowCount: null }).sql('page', INSERT, [30], { tx: 'tx1', even: true, rowCount: null }).read('page', 20, 'tx1'), 'gone'],
  ['the record had this value long ago', () => app().request('a', 'POST').write('a', 20).request('b', 'POST').write('b', 50).request('page', 'POST').write('page', 20, 'tx1').read('page', 20, 'tx1').end('rollback'), 50],
  ['a hundred and more writes after its own', () => {
    const steps = posted().write('page', 20, 'tx1');
    for (let i = 0; i < 150; i++) steps.sql('page', 'update users set coins = $1 where id = $2', [i, 'x' + i], { tx: 'tx1' });
    return steps.read('page', 20, 'tx1');
  }, 50],
]) {
  test(`${name}: nothing was saved, so nothing is said to have changed`, async () => {
    const { card, causes, asked } = await ask(steps(), 20, now);
    assert.equal(card.source.read?.value, 20);
    assert.deepEqual([causes, asked], [[], []]);
  });
}

for (const [name, steps, now] of [
  ['a delete of other rows by a condition', () => app().request('page', 'POST').sql('page', 'delete from users where coins = $1', [7], { tx: 'tx1' }).read('page', 50, 'tx1').end('rollback').request('other', 'POST').write('other', 99), 99],
  ['an end that is not known, then another request puts the old value back', () => unknown().request('other', 'POST').write('other', 50), 50],
]) {
  test(`a stale screen stays one: ${name}`, async () => {
    assert.deepEqual((await ask(steps(), name.startsWith('a delete') ? 50 : 20, now)).causes, ['stale']);
  });
}

const NAMES = ['id', 'coins', ...Array.from({ length: 10 }, (_, i) => 'c' + i)];
const wide = { ...catalog, columns: NAMES.map((column, i) => ({ tableId: 20_000, schema: 'public', table: 'users', columnId: i + 1, column, type: 'text', primaryKey: !i })) };
const rowsOf = (count, from = 0) => Array.from({ length: count }, (_, i) => NAMES.map((_, c) => (c ? `v${c}-${i + from}` : `u${i + from}`)));
const insertOf = (rows, more) => ({ t: 'sql', via: null, db: 'local', tx: 'tx1', text: `insert into users (${NAMES.join()}) values ${rows.map((row, i) => `(${row.map((_, c) => `$${i * NAMES.length + c + 1}`).join()})`).join()}`,
  params: rows.flat(), fields: [], rows: [], truncated: false, rowCount: rows.length, error: null, requestId: 'r', site: { file: 'a.py', line: 3 }, at: 1, ...more });
const listOf = (count, more) => ({ ...insertOf([], more), text: 'select * from users', params: [], rows: rowsOf(count), rowCount: count, fields: NAMES.map((name, i) => ({ name, codeName: null, tableId: 20_000, columnId: i + 1 })), at: 2 });

test('many writes of a transaction do not slow down what it reads afterwards', async () => {
  const history = new HistoryStore();
  await history.add([wide, { t: 'request', id: 'r', method: 'GET', path: '/', at: 0 }], 'run1');
  const events = [...Array.from({ length: 20 }, (_, i) => insertOf(rowsOf(200, i * 200))), ...Array.from({ length: 10 }, () => listOf(200))];
  const from = performance.now();
  await history.add(events, 'run1');
  assert.ok(performance.now() - from < allowed(3_000), `${performance.now() - from} ms`);
});

setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc');
const heap = () => (collect(), collect(), process.memoryUsage().heapUsed / 1e6);

test('transactions that were rolled back hold no memory once their requests are forgotten', async () => {
  const history = new HistoryStore({ requests: 20, cells: 1_000 });
  await history.add([wide], 'run1');
  const transaction = (n) => history.add([{ t: 'request', id: 'r' + n, method: 'POST', path: '/p', at: n }, insertOf(rowsOf(100, n * 100), { requestId: 'r' + n, tx: 'tx' + n }), { t: 'tx', tx: 'tx' + n, state: 'rollback', savepoint: null, at: n },
    { t: 'response', id: 'r' + n, status: 200, at: n }], 'run1');
  for (let n = 0; n < 100; n++) await transaction(n);
  const before = heap();
  for (let n = 100; n < 1_100; n++) await transaction(n);
  assert.ok(heap() - before < 40, `${heap() - before} MB`);
});

// SQLite gives a new id again after a rollback, so two requests may each have inserted the row `u1`: one with its key, one without.
const inserted = (steps, id, keyed) => steps.request(id, 'POST').sql(id, keyed ? 'insert into users (id, coins) values ($1, $2)' : INSERT, keyed ? ['u1', 20] : [20], { tx: id })
  .read(id, 20, id).end('rollback', id);

for (const [first, second] of [[false, true], [true, false]]) {
  test(`two inserts that were never saved, ${first ? 'the first' : 'the second'} with its key: neither card says that the record was deleted`, async () => {
    for (const ids of [['page', 'other'], ['other', 'page']]) {
      const steps = inserted(inserted(app(), ids[0], first), ids[1], second);
      assert.deepEqual((await ask(steps, 20, 'gone')).causes, [], ids.join());
    }
  });
}

/** Transactions of 100 rows that are told to have written 100 more after their end, each ended `ends` times. */
async function writtenAfterTheEnd(ends) {
  const history = new HistoryStore({ requests: 20, cells: 1_000 });
  await history.add([wide], 'run1');
  return [history, (n) => {
    const more = { requestId: 'r' + n, tx: 'tx' + n }, end = { t: 'tx', tx: 'tx' + n, state: 'rollback', savepoint: null, at: n };
    return history.add([{ t: 'request', id: 'r' + n, method: 'POST', path: '/p', at: n }, insertOf(rowsOf(100, n * 200), more), end, insertOf(rowsOf(100, n * 200 + 100), more), ...(ends > 1 ? [end] : []),
      { t: 'response', id: 'r' + n, status: 200, at: n }], 'run1');
  }];
}

test('what is written after the end of transactions does not keep older ones from being given up', async () => {
  const [, transaction] = await writtenAfterTheEnd(1);
  for (let n = 0; n < 100; n++) await transaction(n);
  const before = heap();
  for (let n = 100; n < 1_100; n++) await transaction(n);
  assert.ok(heap() - before < 40, `${heap() - before} MB`);
});

test('after transactions that ended twice, a read that is told after the end is still known', async () => {
  const [history, transaction] = await writtenAfterTheEnd(2);
  for (let n = 0; n < 100; n++) await transaction(n);
  const steps = saved().request('page', 'POST').write('page', 20, 'last'), ran = steps.now() + 1;
  steps.end('rollback', 'last').read('page', 20, 'last', ran);
  await history.add(steps.events, 'run1');
  assert.equal(history.writtenBefore(history.reads(['page']).at(-1)), 'undone');
});

// ---- The same rule for the history of the card and for a lost update

test('what was never saved is nothing that the record held before, also if another request of its transaction has read it', async () => {
  for (const end of [[], ['rollback']]) {
    const steps = saved().request('post', 'POST').write('post', 20, 'tx1').request('page').read('page', 20, 'tx1');
    for (const state of end) steps.end(state);
    const { card } = await ask(steps.request('last', 'POST').write('last', 70).request('see').read('see', 70), 70, 70, 'see');
    assert.equal(card.before.value, 50, `${end}`);
  }
});

/** What the card of the page and the text for an AI say of the current value, in both languages. */
const nowLines = (card) => ['en', 'tr'].flatMap((lang) => [cardView(card, lang).notes, cardPrompt(card, lang).split('\n')].map((lines) => lines.filter((line) => /^(?:Current value|Şimdiki değer|This row|Bu satır)/.test(line))));
const inBoth = (lineOf) => ['en', 'tr'].flatMap((lang) => [[lineOf(texts[lang].card)], [lineOf(texts[lang].card)]]);

const NOT_SEEN = /I did not see this change/, INSERT_BACK = INSERT + ' returning id, coins';

for (const [name, steps, now] of [
  ['a forgotten commit', open, 50],
  ['a rollback', () => open().end('rollback'), 50],
  ['a later request on a connection that stayed open', () => saved().request('post', 'POST').write('post', 20, 'tx1').request('page').read('page', 20, 'tx1'), 50],
  ['a forgotten commit, and nobody has seen the record before', () => fresh().write('page', 20, 'tx1').read('page', 20, 'tx1'), 50],
  ['a rollback, and nobody has seen the record before', () => fresh().write('page', 20, 'tx1').read('page', 20, 'tx1').end('rollback'), 50],
  ['a rollback, and the transaction had read the record before it wrote', () => fresh().read('page', 50, 'tx1').write('page', 20, 'tx1').read('page', 20, 'tx1').end('rollback'), 50],
  ['a new row', () => fresh().returning('page', INSERT_BACK, [20], 20), 'gone'],
  ['an end that is not known, and the database holds what it held before', unknown, 50],
]) {
  test(`${name}: the database holds what it has held all the time, so the card says what that is, and tells of no change that it did not see`, async () => {
    const { card } = await ask(steps(), 20, now);
    assert.equal(card.unseen, 'no');
    assert.deepEqual(nowLines(card), inBoth((t) => (now === 'gone' ? t.gone : t.current('50'))));
    assert.doesNotMatch(card.prompt, NOT_SEEN);
  });
}

test('of a value that was never saved the card says nothing twice: not what the database holds if that is on the screen, or at the top of the history', async () => {
  assert.deepEqual(nowLines((await ask(fresh().write('page', 20, 'tx1').read('page', 20, 'tx1').end('rollback'), 20, 20)).card), [[], [], [], []]);
  assert.deepEqual(nowLines((await ask(open().end('rollback').request('other', 'POST').write('other', 99), 20, 99)).card), [[], [], [], []]);
  assert.deepEqual(nowLines((await ask(open().end('commit').request('other', 'POST').write('other', 99), 20, 99)).card), [[], [], [], []], 'a saved one');
});

for (const [name, steps] of [
  ['after a forgotten commit', open],
  ['after a rollback', () => open().end('rollback')],
  ['after a rollback, and another request had read the record before', () => app().request('first').read('first', 50).request('page', 'POST').write('page', 20, 'tx1').read('page', 20, 'tx1').end('rollback')],
  ['after a rollback, and another request saved the same value', () => open().end('rollback').request('other', 'POST').write('other', 20)],
  ['after a rollback, and only its own transaction had read the record before it wrote', () => fresh().read('page', 50, 'tx1').write('page', 20, 'tx1').read('page', 20, 'tx1').end('rollback')],
  ['after a forgotten commit, and only its own transaction had read the record before it wrote', () => fresh().read('page', 50, 'tx1').write('page', 20, 'tx1').read('page', 20, 'tx1')],
  ['after a commit', () => open().end('commit')],
  ['after an end that is not known', unknown],
]) {
  test(`a change that nobody told of is still one: ${name}`, async () => {
    const { card } = await ask(steps(), 20, 99);
    assert.equal(card.unseen, 'yes');
    assert.match(card.prompt, NOT_SEEN);
  });
}

test('a lost update is built on what the request has read, not on what it had written itself and lost', async () => {
  const lost = async (steps) => (await ask(steps.end('rollback').request('other', 'POST').write('other', 35).write('page', 20), 20, 20)).card.diagnoses.map(({ kind, readBefore }) => [kind, readBefore?.value]);
  assert.deepEqual(await lost(posted().write('page', 20, 'tx1').read('page', 20, 'tx1')), []);
  assert.deepEqual(await lost(posted().read('page', 50, 'tx1').write('page', 20, 'tx1').read('page', 20, 'tx1')), [['lost-update', 50]]);
});

test('a row that its own transaction had read before it wrote, and that is gone now, was deleted by somebody', async () => {
  for (const value of [50, null]) assert.equal((await ask(fresh().read('page', value, 'tx1').write('page', 20, 'tx1').read('page', 20, 'tx1').end('rollback'), 20, 'gone')).card.unseen, 'yes', `${value}`);
});

test('what the history has as written later is not said again as the current value, also if it was written while the request ran', async () => {
  for (const isOpen of [false, true]) for (const [later, now] of [[99, 99], ['58.638', '58.64']]) {
    const steps = saved().request('page', 'POST').request('other', 'POST').write('other', later).write('page', 20, 'tx1').read('page', 20, 'tx1');
    steps.events[0] = { ...catalog, columns: catalog.columns.map((column) => (column.column === 'coins' ? { ...column, type: 'numeric' } : column)) };        // it keeps two decimals
    const { card } = await ask(isOpen ? steps : steps.end('rollback'), 20, now);
    assert.deepEqual([card.later.map(({ value }) => value), card.unseen, nowLines(card)], [[later], 'no', [[], [], [], []]], card.prompt);
  }
});

test('what a request has written later and not saved is not the result of what it had saved before', async () => {
  const steps = saved().request('page', 'POST').sql('page', 'update users set coins = coins + $1 where id = $2', [1000, 'u1']).write('page', 105, 'tx1').read('page', 105, 'tx1').end('rollback');
  const { card } = await ask(steps, 105, 1050);
  assert.deepEqual([card.before?.value ?? null, card.unseen], [null, 'no'], card.prompt);
  assert.deepEqual(nowLines(card), inBoth((t) => t.current('1050')));
  const later = (await ask(steps.request('see').read('see', 1050), 1050, 1050, 'see')).card;
  assert.deepEqual([later.writes[0].stored, later.before?.value, later.unseen], ['1050', 50, 'no'], later.prompt);
});

// A write that does not say which rows it took only may have changed the one that is read after it.
const OTHERS = [['an insert whose key is not known', (steps) => steps.sql('page', INSERT, [7], { tx: 'tx1' })],
  ['an update of other rows', (steps) => steps.sql('page', 'update users set coins = $1 where coins > $2', [0, 1000], { tx: 'tx1' })]];
const ENDS = [['rolled back', (steps) => steps.end('rollback')], ['never told to end', (steps) => steps], ['rolled back to a savepoint', (steps) => steps.end('rollback-to', 'tx1', 'a').end('commit')]];
const other = (steps, coins) => steps.request('other', 'POST').write('other', coins);

for (const [what, write] of OTHERS) for (const [how, end] of ENDS) {
  const lostOf = async (steps, coins) => (await ask(steps, coins, coins)).card.diagnoses.map(({ kind, readBefore }) => [kind, readBefore?.value]);

  test(`what a request reads after ${what}, ${how}, tells it the value of another one: no lost update`, async () => {
    const steps = write(other(posted().read('page', 50), 70).end('savepoint', 'tx1', 'a')).read('page', 70, 'tx1');
    assert.deepEqual(await lostOf(end(steps).write('page', 71), 71), []);
  });

  test(`what a request reads after ${what}, ${how}, and then another one changes, is a lost update`, async () => {
    const steps = end(write(posted().end('savepoint', 'tx1', 'a')).read('page', 50, 'tx1'));
    assert.deepEqual(await lostOf(other(steps, 70).write('page', 51), 51), [['lost-update', 50]]);
  });
}

test('a look that may show what was never saved names no value from before, neither its own nor an older one', async () => {
  for (const [what, write] of OTHERS) {
    const seen = () => write(saved().request('page', 'POST')).request('list').read('list', 60, 'tx1');
    const beforeOf = async (steps) => (await ask(other(steps, 70).request('see').read('see', 70), 70, 70, 'see')).card.before?.value ?? null;
    assert.equal(await beforeOf(seen()), null, what);
    assert.equal(await beforeOf(seen().end('rollback')), null, what);
    assert.equal(await beforeOf(seen().end('commit')), what.startsWith('an insert') ? 60 : null, `${what}, saved: now the update itself may have changed the record after the look`);
    assert.equal(await beforeOf(seen().end('commit').request('later').read('later', 60)), 60, `${what}, and seen by another one`);
  }
});

test('a new row that was never saved, read by two requests on its connection: that it is not there is no change', async () => {
  const steps = app().request('post', 'POST').sql('post', INSERT, [20], { tx: 'tx1' }).request('list').read('list', 20, 'tx1').request('page').read('page', 20, 'tx1');
  for (const state of [null, 'rollback']) {
    const { card } = await ask(state ? steps.end(state) : steps, 20, 'gone');
    assert.deepEqual([card.unseen, nowLines(card)], ['no', inBoth((t) => t.gone)], card.prompt);
  }
});

test('whether the database has held what was read after a write that may have been about it, nobody can tell: no change is told of', async () => {
  for (const [what, write] of OTHERS) for (const end of ['rollback', null]) {
    const steps = write(fresh()).read('page', 50, 'tx1').write('page', 20, 'tx1').read('page', 20, 'tx1'), { card } = await ask(end ? steps.end(end) : steps, 20, 99);
    assert.deepEqual([card.unseen, nowLines(card)], ['no', inBoth((t) => t.current('99'))], what);
  }
});
