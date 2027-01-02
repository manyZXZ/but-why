// A value that a transaction of the app wrote itself and that was never saved: the record did not change after the page read it, so that is not said.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerPage } from '../dist/collector/api.js';
import { diagnoseValue, pageOf } from '../dist/collector/diagnose.js';
import { findSource } from '../dist/collector/match.js';
import { HistoryStore } from '../dist/collector/store.js';
import { shownAs } from './support/history.mjs';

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
    request: (id, method = 'GET') => add({ t: 'request', id, method, path: '/coins', at: at += 10 }),
    write: (id, coins, tx = null) => sql(id, 'update users set coins = $1 where id = $2', [coins, 'u1'], { tx }),
    writeAll: (id, coins, tx = null) => sql(id, 'update users set coins = $1', [coins], { tx }),
    /** `late`: the app tells it only now, as Python does when the rows are used up; it ran at this time. */
    read: (id, coins, tx = null, late) => sql(id, 'select id, coins from users', [], { tx, fields: COLUMNS.map((name, i) => ({ name, codeName: null, tableId: 20_000, columnId: i + 1 })),
      rows: [['u1', coins]], ...(late !== undefined && { ranAt: late }) }),
    end: (state, tx = 'tx1', savepoint = null) => add({ t: 'tx', tx, state, savepoint, at: at += 10 }),
    now: () => at,
    events,
  };
  return steps;
}

/** What the card of the page that request `id` drew says about `shown`, with `now` in the database. */
async function ask(steps, shown, now, id = 'page') {
  const store = new HistoryStore();
  await store.add(steps.events, 'run1');
  const sources = { store, root: () => null, readNow: async () => (now === null ? { error: 'timeout' } : { stored: String(now) }) };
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
