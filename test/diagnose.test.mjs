import test from 'node:test';
import assert from 'node:assert/strict';
import { storedText } from '../dist/collector/stored.js';
import { diagnoseAction, diagnoseValue, pageOf } from '../dist/collector/diagnose.js';
import { cellOf, shownAs, story } from './support/history.mjs';

const coins = cellOf('users', { id: 'u1' }, 'coins');
const price = cellOf('items', { id: '1' }, 'price');
const itemName = cellOf('items', { id: '1' }, 'name');
const missingName = 'null value in column "name" of relation "items" violates not-null constraint';

// ---- The last action. Each case: the requests of the click, then what the tab sent later.

const save = (options) => story().send('save', 'POST /api/items', { click: 'c1', label: 'Save', ...options });
const verdict = (store, click = ['save'], later = []) => {
  const found = diagnoseAction(store.requests(...click), store.requests(...later));
  return found && `${found.request.id}: ${found.reason}${found.partly ? ', partly' : ''}`;
};
/** One click that also counts itself in the statistics. */
const paid = (options) => save(options).send('stats', 'POST /api/stats', { click: 'c1' }).change('stats', 'stats', 1), BOTH = ['save', 'stats'];

const actions = [
  ['500, no write', () => verdict(save({ status: 500 })), 'save: error'],
  ['500 because the database refused the write', () => verdict(save({ status: 500 }).fail('save', '23502', missingName)), 'save: error'],
  ['200, UPDATE of 0 rows', () => verdict(save().change('save', 'items', 0)), 'save: zero-rows'],
  ['200, updateMany with a wrong field: 0 rows', () => verdict(save().change('save', 'users', 0, { columns: ['name'] })), 'save: zero-rows'],
  ['a status guard that matched no row', () => verdict(save().change('save', 'orders', 0, { columns: ['status'] })), 'save: zero-rows'],
  ['200, the write failed with 23502', () => verdict(save().fail('save', '23502', missingName)), 'save: rejected'],
  ['200, a Prisma call refused without a code', () => verdict(save().fail('save', null, 'Argument `name` is missing.')), 'save: rejected'],
  ['200, the name was taken: 23505', () => verdict(save().fail('save', '23505', 'duplicate key value')), null],
  ['200, the name was taken, on MySQL', () => verdict(save().fail('save', 'ER_DUP_ENTRY', "Duplicate entry 'ada' for key 'users.name'")), null],
  ['200, the name was taken: P2002', () => verdict(save().fail('save', 'P2002', 'Unique constraint failed')), null],
  ['200, a query that reads failed', () => verdict(save().fail('save', '42P01', 'relation "x" does not exist', { write: false })), null],
  ['rolled back, 400', () => verdict(save({ status: 400 }).rollBack('save', 'app/api/buy/route.ts:9')), 'save: error'],
  ['everything was rolled back, 200', () => verdict(save().rollBack('save', 'app/api/buy/route.ts:9')), 'save: rolled-back'],
  ['rolled back because a later write failed, 200', () => verdict(save().rollBack('save', 'app/api/buy/route.ts:9').fail('save', '23502', missingName)), 'save: rejected'],
  ['rolled back because a later write changed no row, 200', () => verdict(save().rollBack('save', 'app/api/buy/route.ts:9').change('save', 'stock', 0)), 'save: zero-rows'],
  ['rolled back because the name was taken, 200', () => verdict(save().rollBack('save', 'app/api/buy/route.ts:9').fail('save', '23505', 'duplicate key value')), 'save: rolled-back'],
  ['one transaction was rolled back, the next one saved, 200', () => verdict(save().rollBack('save', 'app/api/buy/route.ts:9').write('save', itemName, 'Cup')), null],
  ['rolled back, then a retry saved', () => verdict(save().rollBack('save', 'app/api/buy/route.ts:9').send('retry', 'POST /api/items').write('retry', itemName, 'Cup'), ['save'], ['retry']), null],
  ['500, and a GET of the same click writes a view log', () => verdict(save({ status: 500 }).send('list', 'GET /api/items', { click: 'c1' }).change('list', 'stats', 1), ['save', 'list']), 'save: error'],
  ['the same with HEAD and OPTIONS', () => verdict(save({ status: 500 }).send('head', 'HEAD /api/items', { click: 'c1' }).change('head', 'stats', 1)
    .send('ask', 'OPTIONS /api/items', { click: 'c1' }).change('ask', 'stats', 1), ['save', 'head', 'ask']), 'save: error'],
  ['500 although a write was confirmed', () => verdict(save({ status: 500 }).write('save', itemName, 'Cup')), null],
  ['a write inside WITH, its count is not known', () => verdict(save({ status: 500 }).change('save', 'stats', null)), null],
  ['save wrote, statistics answered 500', () => verdict(save().write('save', itemName, 'Cup').send('stats', 'POST /api/stats', { click: 'c1', status: 500 }), ['save', 'stats']), null],
  ['save still running, statistics answered 500', () => verdict(save({ status: null }).send('stats', 'POST /api/stats', { click: 'c1', status: 500 }), ['save', 'stats']), null],
  ['the database refused the payment, statistics saved', () => verdict(paid({ status: 500 }).fail('save', '23514', 'violates check constraint'), BOTH), 'save: error, partly'],
  ['the payment was rolled back and answered 400, statistics saved', () => verdict(paid({ status: 400 }).rollBack('save', 'app/api/buy/route.ts:9'), BOTH), 'save: error, partly'],
  ['the payment was rolled back and answered 200, statistics saved', () => verdict(paid().rollBack('save', 'app/api/buy/route.ts:9'), BOTH), 'save: rolled-back, partly'],
  ['the payment was refused and answered 200, statistics saved', () => verdict(paid().fail('save', '23514', 'violates check constraint'), BOTH), 'save: rejected, partly'],
  ['the payment changed 0 rows and answered 409, statistics saved', () => verdict(paid({ status: 409 }).change('save', 'items', 0), BOTH), 'save: error, partly'],
  ['the database refused the payment, statistics still running', () => verdict(save({ status: 500 }).fail('save', '23514', 'violates check constraint').send('stats', 'POST /api/stats', { click: 'c1', status: null }), BOTH), 'save: error'],
  ['the payment answered 500 before it wrote anything, statistics saved: nobody knows whether it wanted to write', () => verdict(paid({ status: 500 }), BOTH), null],
  ['one of two requests changed 0 rows and answered 200, the other one saved', () => verdict(paid().change('save', 'items', 0), BOTH), null],
  ['the item was there already: 409, statistics saved', () => verdict(paid({ status: 409 }).fail('save', '23505', 'duplicate key value'), BOTH), null],
  ['both failed', () => verdict(save({ status: 500 }).send('stats', 'POST /api/stats', { click: 'c1', status: 500 }), BOTH), 'save: error'],
  ['refused, and the same click sent it again and saved', () => verdict(save({ status: 500 }).fail('save', '40001', 'could not serialize access').send('stats', 'POST /api/items', { click: 'c1' }).change('stats', 'items', 1), BOTH), null],
  ['the first of two items is saved, the second one refused, at the same address', () => verdict(save().change('save', 'items', 1).send('stats', 'POST /api/items', { click: 'c1', status: 500 }).fail('stats', '23514', 'violates check constraint'), BOTH), 'stats: error, partly'],
  ['the first try answered 500, a retry saved', () => verdict(save({ status: 500 }).send('retry', 'POST /api/items').write('retry', itemName, 'Cup'), ['save'], ['retry']), null],
  ['the first try answered 500, a part of the retry was dropped', () => verdict(save({ status: 500 }).send('retry', 'POST /api/items', { incomplete: true }), ['save'], ['retry']), null],
  ['500, a part of it was dropped', () => verdict(save({ status: 500, incomplete: true })), null],
  ['the retry failed too', () => verdict(save({ status: 500 }).send('retry', 'POST /api/items', { status: 500 }), ['save'], ['retry']), 'save: error'],
  ['a later request to another address saved', () => verdict(save({ status: 500 }).send('other', 'POST /api/news').write('other', itemName, 'x'), ['save'], ['other']), 'save: error'],
  ['a later request with another method saved', () => verdict(save({ status: 500 }).send('other', 'PUT /api/items').write('other', itemName, 'x'), ['save'], ['other']), 'save: error'],
  ['statistics failed and were sent again, save failed for good', () => verdict(story().send('stats', 'POST /api/stats', { click: 'c1', status: 500 })
    .send('save', 'POST /api/items', { click: 'c1', status: 500 }).send('again', 'POST /api/stats').change('again', 'stats', 1), ['stats', 'save'], ['again']), 'save: error'],
  ['sent without a click, 500', () => verdict(story().send('save', 'POST /api/heartbeat', { status: 500 })), null],
  ['a like for the second time, ON CONFLICT DO NOTHING', () => verdict(save().change('save', 'likes', 0, { zeroIsFine: true })), null],
  ['clearing an empty list', () => verdict(save().change('save', 'likes', 0, { zeroIsFine: true })), null],
  ['marking as read with nothing unread', () => verdict(save().change('save', 'notes', 0, { zeroIsFine: true, columns: ['read_at'] })), null],
  ['Delete pressed twice', () => verdict(save().change('save', 'items', 0, { zeroIsFine: true, key: { id: '1' } })), null],
  ['Delete with an undefined id', () => verdict(save().change('save', 'items', 0, { key: { id: 'null' } })), 'save: zero-rows'],
  ['Delete whose second condition names a wrong column', () => verdict(save().change('save', 'items', 0, { key: { id: '1' } })), 'save: zero-rows'],
  ['a caught P2025, 200', () => verdict(save().fail('save', 'P2025', 'No record was found for a delete.').change('save', 'items', 0, { key: { id: '99' } })), 'save: zero-rows'],
  ['a caught P2025 of a row that was seen deleted', () => verdict(save().fail('save', 'P2025', 'No record was found for a delete.').change('save', 'items', 0, { zeroIsFine: true })), null],
  ['a child request gave no answer', () => verdict(save({ status: 502, unanswered: true })), null],
  ['nothing was sent', () => verdict(story(), [], []), null],
];
for (const [name, run, expected] of actions) test(`last action: ${name}: ${expected ?? 'no diagnosis'}`, () => assert.equal(run(), expected));

// ---- A value on screen

const nowOf = (now) => (now === null ? null : now === 'gone' ? { gone: true } : now === 'unreadable' ? { error: 'timeout' } : { stored: now });

/** The diagnoses for the value that `by` read last. */
function look(store, { by, cell = coins, text, page = [by], kind = 'strong', confirmed = kind === 'strong', now, origin, inRow, ...more }) {
  const read = store.reads([by]).filter((one) => one.cell === cell).at(-1);
  return diagnoseValue(pageOf(store, page), shownAs(text ?? String(read.value), { origin, ...more }), { kind, read, confirmed, inRow }, nowOf(now));
}
const kinds = (diagnoses) => diagnoses.map(({ kind }) => kind).join(' + ') || 'none';

const page = (cell, value, options) => story().send('open', 'GET /items/1').read('open', cell, value, options);
const later = (store, cell, value, options) => store.send('save', 'POST /api/items/1', { click: 'c1', label: 'Save' }).write('save', cell, value, options);

/** `now`: what the database holds. Every flow is judged with it and without it, from the last known write, as X-ray does. */
const screens = [
  ['read 50, then 150 was written', () => later(page(coins, 50), coins, 150), { by: 'open', now: '150' }, 'stale'],
  ['150 was written, then 50 again', () => later(page(coins, 50), coins, 150).send('back', 'POST /api/back').write('back', coins, 50), { by: 'open', now: '50' }, 'none'],
  ['the page reads a counter and adds 1 in the same GET', () => page(coins, 12).write('open', coins, 13), { by: 'open', now: '13' }, 'none'],
  ['every request touches last_seen after reading it', () => page(coins, '2026-12-27T09:00:00.000Z').write('open', coins, '2026-12-27T09:00:05.000Z'),
    { by: 'open', text: 'Dec 27, 2026, 9:00', now: '2026-12-27T09:00:05.000Z' }, 'none'],
  ['a PUT answers with the row it read before its update', () => page(price, 30).send('put', 'PUT /api/items/1', { click: 'c1' }).read('put', price, 30).write('put', price, 35),
    { by: 'put', cell: price, page: ['open', 'put'], now: '35' }, 'none'],
  ['the row was deleted, the list still shows it', () => page(itemName, 'Old mug').send('remove', 'DELETE /api/items/1').write('remove', itemName, undefined, { how: 'deleted' }),
    { by: 'open', cell: itemName, now: 'gone' }, 'stale'],
  ['another tab bought something', () => page(coins, 50).send('there', 'POST /api/buy', { tab: 'other' }).write('there', coins, 20), { by: 'open', now: '20' }, 'stale'],
  ['a timestamptz moved by three hours', () => later(page(coins, '2026-12-27T09:00:00.000Z'), coins, '2026-12-27T12:00:00.000Z'), { by: 'open', now: '2026-12-27T12:00:00.000Z' }, 'stale'],
  ['weak, the page did not ask again', () => later(page(itemName, 'Old mug'), itemName, 'New mug'), { by: 'open', cell: itemName, kind: 'weak', now: 'New mug' }, 'stale'],
  ['fetched again, 30 became 45; a fixed "30" on the page', () => later(page(price, 30), price, 45).send('again', 'GET /items/1').read('again', price, 45),
    { by: 'open', cell: price, page: ['open', 'save', 'again'], kind: 'weak', now: '45' }, 'none'],
  ['the same, but an object on the page still holds 30', () => later(page(price, 30), price, 45).send('again', 'GET /items/1').read('again', price, 45),
    { by: 'open', cell: price, page: ['open', 'save', 'again'], now: '45' }, 'stale'],
  ['a later POST of the page read the new value, no GET did', () => later(page(price, 30), price, 45).read('save', price, 45),
    { by: 'open', cell: price, page: ['open', 'save'], kind: 'weak', now: '45' }, 'stale'],
  ['weak, a single digit', () => later(page(price, 5), price, 7), { by: 'open', cell: price, text: '$5', kind: 'weak', now: '7' }, 'none'],
  ['weak, a single digit inside a text', () => later(page(itemName, 'Room 5'), itemName, 'Room 7'), { by: 'open', cell: itemName, kind: 'weak', now: 'Room 7' }, 'stale'],
  ['the text is written in the code, or was worked out', () => later(page(price, 30), price, 45), { by: 'open', cell: price, kind: 'weak', origin: null, now: '45' }, 'none'],
  ['made by the server, a single digit', () => later(page(price, 7), price, 8), { by: 'open', cell: price, kind: 'weak', origin: 'server', now: '8' }, 'none'],
  ['made by the server, two digits', () => later(page(price, 17), price, 18), { by: 'open', cell: price, kind: 'weak', origin: 'server', now: '18' }, 'stale'],
  ['weak, true', () => later(page(price, true), price, false), { by: 'open', cell: price, kind: 'weak', now: 'false' }, 'none'],
  ['weak, a number written in the code', () => later(page(price, 45), price, 48), { by: 'open', cell: price, kind: 'weak', literal: true, now: '48' }, 'none'],
  ['strong, a single digit', () => later(page(price, 5), price, 7), { by: 'open', cell: price, now: '7' }, 'stale'],
  ['from a cache that another address filled, not confirmed: a fixed "45 min"', () => later(story().send('admin', 'GET /admin').read('admin', price, 45), price, 48).send('here', 'GET /profile'),
    { by: 'admin', cell: price, page: ['here'], kind: 'cache', now: '48' }, 'none'],
  ['from a cache that the same address filled', () => later(page(price, 30), price, 35).send('here', 'GET /items/1'), { by: 'open', cell: price, page: ['here'], kind: 'cache', now: '35' }, 'stale'],
  ['from a cache that another address filled, confirmed', () => later(story().send('admin', 'GET /admin').read('admin', price, 45), price, 48).send('here', 'GET /profile'),
    { by: 'admin', cell: price, page: ['here'], kind: 'cache', confirmed: true, now: '48' }, 'stale'],
  ['the change does not show in what is on screen', () => later(page(price, '2026-12-27T09:00:00.000Z'), price, '2026-12-27T10:00:00.000Z'),
    { by: 'open', cell: price, text: '2026-12-27T10:00:00.000Z', now: '2026-12-27T10:00:00.000Z' }, 'none'],
];
for (const [name, build, options, expected] of screens) test(`${name}: ${expected}`, () => {
  assert.equal(kinds(look(build(), options)), expected);
  assert.equal(kinds(look(build(), { ...options, now: null })), expected, 'without the current value');
  assert.equal(kinds(look(build(), { ...options, now: 'unreadable' })), expected, 'the current value could not be read');
});

/** Type, what Postgres says about the cell, and what each library gives the app for it. */
const unchanged = [
  ['numeric', '12.50', { pg: '12.50', Drizzle: '12.50', Prisma: '12.5' }],
  ['timestamp', '2026-12-27 09:00:00', { pg: '2026-12-27T09:00:00.000+03:00', Drizzle: '2026-12-27 09:00:00', Prisma: '2026-12-27T09:00:00.000Z' }],
  ['date', '2026-12-27', { pg: '2026-12-27T00:00:00.000+03:00', Drizzle: '2026-12-27', Prisma: '2026-12-27T00:00:00.000Z' }],
  ['bpchar', 'ab', { pg: 'ab   ', Drizzle: 'ab   ', Prisma: 'ab   ' }],
  ['timestamptz', '2026-12-27 12:00:00+03', { pg: '2026-12-27T12:00:00.000+03:00', Drizzle: '2026-12-27 12:00:00+03', Prisma: '2026-12-27T09:00:00.000Z' }],
];
for (const [type, text, seen] of unchanged) for (const [library, value] of Object.entries(seen)) test(`${type} read through ${library} has not changed: none`, () => {
  const store = page(price, value, { stored: storedText(value, type) });
  const judge = (now) => kinds(look(store, { by: 'open', cell: price, text: 'as the page writes it', now }));
  assert.equal(judge(storedText(text, type)), 'none');
  for (const same of Object.values(seen)) later(store, price, same, { stored: storedText(same, type) });
  assert.deepEqual([judge(storedText(text, type)), judge(null)], ['none', 'none'], 'the same value was written again');
});

test('a timestamptz that moved by three hours, as pg and Postgres write it: stale', () => {
  const stored = (text) => storedText(text, 'timestamptz');
  const store = page(price, '2026-12-27T12:00:00.000+03:00', { stored: stored('2026-12-27T12:00:00.000+03:00') });
  assert.equal(kinds(look(store, { by: 'open', cell: price, text: 'Dec 27, 2026, 9:00', now: stored('2026-12-27 15:00:00+03') })), 'stale');
});

test('changed without a write that was seen: stale with the current value, without a writer', () => {
  const [stale] = look(page(coins, 50), { by: 'open', now: '7' });
  assert.deepEqual(stale, { kind: 'stale', now: { stored: '7' }, writer: null });
  assert.equal(kinds(look(page(coins, 50), { by: 'open', now: 'unreadable' })), 'none');
});

test('stale names the write that came after the read', () => {
  const store = later(page(coins, 50), coins, 150);
  assert.equal(look(store, { by: 'open', now: '150' })[0].writer, store.writes(coins)[0]);
  assert.equal(look(store, { by: 'open', now: null })[0].writer, store.writes(coins)[0]);
});

test('a later write that put the same value back is not named as the writer', () => {
  const [stale] = look(later(page(coins, 50), coins, 50), { by: 'open', now: '90' });
  assert.deepEqual(stale, { kind: 'stale', now: { stored: '90' }, writer: null });
});

test('the last write has an unknown value: stale only if the current value says so', () => {
  const store = later(page(coins, 50), coins, undefined, { how: 'computed' });
  assert.equal(kinds(look(store, { by: 'open', now: null })), 'none');
  assert.equal(kinds(look(store, { by: 'open', now: '80' })), 'stale');
  assert.equal(kinds(look(store, { by: 'open', now: '50' })), 'none');
});

test('a time that Python prints in its own way: an old one is stale, unless the page has taken over the new one, printed so too', () => {
  const opens = cellOf('shops', { id: '1' }, 'opens');
  for (const [isPython, held, wanted] of [[true, [], 'stale'], [true, ['9:15:00'], 'none'], [true, ['8:15:00'], 'stale'], [false, ['9:15:00'], 'stale']]) {
    const store = Object.assign(later(page(opens, '08:30:00'), opens, '09:15:00'), { isOfPython: () => isPython });
    for (const now of ['09:15:00', undefined]) assert.equal(kinds(look(store, { by: 'open', cell: opens, text: '8:30:00', held, now })), wanted, `${isPython} ${held} ${now}`);
  }
});

test('a number that the page shows rounded: an old one is stale, unless the page has taken over the new one, rounded so too', () => {
  for (const [isPython, held, wanted] of [[true, [], 'stale'], [true, ['61.21'], 'none'], [true, [61.21], 'none'], [true, ['61.22'], 'stale'], [true, ['61'], 'stale'], [false, ['61.21'], 'stale']]) {
    const store = Object.assign(later(page(price, 58.638), price, 61.214), { isOfPython: () => isPython });
    for (const now of ['61.214', undefined]) assert.equal(kinds(look(store, { by: 'open', cell: price, text: '58.64', held, now })), wanted, `${isPython} ${held} ${now}`);
  }
});

test('a time that the app has written as text, as Python prints it, is one too: the database keeps it with the zero', () => {
  const opens = cellOf('shops', { id: '1' }, 'opens');
  for (const [value, stored, next, held, wanted] of [['6:30:00', '06:30:00', '07:30:00', ['7:30:00'], 'none'], ['6:30:00', '06:30:00', '07:30:00', [], 'stale'],
    ['4:30:00.000400', '04:30:00', '07:30:00.000500', ['7:30:00.000500'], 'none'], ['4:30:00.000400', '04:30:00', '07:30:00.000500', ['7:30:00'], 'stale']]) {
    const store = Object.assign(later(page(opens, value, { stored }), opens, next), { isOfPython: () => true });
    assert.equal(kinds(look(store, { by: 'open', cell: opens, held, now: next })), wanted, `${value} ${held}`);
  }
  const same = Object.assign(page(opens, '4:30:00.000400', { stored: '04:30:00' }), { isOfPython: () => true });
  assert.equal(kinds(look(same, { by: 'open', cell: opens, now: '04:30:00.000400' })), 'none', 'the database still has it');
});

test('an empty length of time is printed like every time of midnight: where nothing says that it is this row, nothing that happened to it is a cause', () => {
  const opens = cellOf('shops', { id: '1' }, 'opens');
  for (const [value, text, kind, confirmed, wanted] of [['00:00:00', '0:00:00', 'weak', false, 'none'], ['00:00:00', '0:00:00', 'weak', true, 'stale'], ['00:00:00', '0:00:00', 'strong', false, 'stale'],
    ['08:30:00', '8:30:00', 'weak', false, 'stale'], ['0:00:00', '0:00:00', 'weak', false, 'stale']]) {
    const store = Object.assign(later(page(opens, value), opens, '09:15:00'), { isOfPython: () => true });
    assert.equal(kinds(look(store, { by: 'open', cell: opens, text, kind, confirmed, origin: 'server', now: '09:15:00' })), wanted, `${value} ${kind} ${confirmed}`);
  }
});

test('a text that looks like a time but has no zero in front is none: written with one it is another text', () => {
  const opens = cellOf('shops', { id: '1' }, 'opens');
  for (const held of [[], ['8:30:00'], ['9:00:00']]) {
    const store = Object.assign(later(page(opens, '8:30:00'), opens, held[0] === '9:00:00' ? '09:00:00' : '08:30:00'), { isOfPython: () => true });
    assert.equal(kinds(look(store, { by: 'open', cell: opens, held, now: held[0] === '9:00:00' ? '09:00:00' : '08:30:00' })), 'stale', `${held}`);
  }
});

test('a number that the column rounds is no change', () => {
  const store = page(price, '26.99').send('sale', 'POST /api/sale').write('sale', price, 26.991);
  assert.equal(kinds(look(store, { by: 'open', cell: price, now: '26.99' })), 'none');
  assert.equal(kinds(look(store, { by: 'open', cell: price, now: null })), 'none');
  assert.equal(kinds(look(page(price, '26.99').send('sale', 'POST /api/sale').write('sale', price, 26.98), { by: 'open', cell: price, now: null })), 'stale');
});

// ---- Lost writes. `steps` runs between the winner's read and its write.

/** Buy reads 50 and writes 20. The page then reads the result. */
function race(between, { read = 50, value = 20, how = 'literal', cell = coins, buyReads = {}, returned = false } = {}) {
  const store = story().send('me', 'GET /api/me').read('me', cell, read).send('buy', 'POST /api/buy', { click: 'c1' }).send('daily', 'POST /api/daily', { click: 'c2' });
  store.read('buy', cell, read, buyReads).read('daily', cell, read);
  between(store);
  store.write('buy', cell, value, { how });
  if (returned) store.read('buy', cell, value, { fromWrite: true });
  return store.send('again', 'GET /api/me').read('again', cell, value);
}
const daily = (value, options) => (store) => store.write('daily', coins, value, options);
const lost = (store, options = {}) => look(store, { by: 'again', now: String(store.reads(['again'])[0].value), ...options });

test('read 50, another request writes 150, write 20: lost-update', () => {
  const store = race(daily(150));
  assert.deepEqual(lost(store), [{ kind: 'lost-update', winner: store.writes(coins)[0], readBefore: store.reads(['buy'])[0], overwritten: store.writes(coins)[1] }]);
});

test('150 ran at 2 and was committed at 4, 50 was read at 3: lost-update', () => {
  const store = story().send('daily', 'POST /api/daily', { at: 1 }).send('buy', 'POST /api/buy', { at: 1.5 })
    .read('buy', coins, 50, { at: 3 }).write('daily', coins, 150, { ranAt: 2, at: 4 }).write('buy', coins, 20, { at: 5 }).send('again', 'GET /api/me', { at: 6 }).read('again', coins, 20, { at: 7 });
  assert.equal(kinds(lost(store)), 'lost-update');
});

test('the value stands only in the answer of the POST, or came back through RETURNING: lost-update', () => {
  const store = race(daily(150), { returned: true });
  const [found] = look(store, { by: 'buy', now: '20', page: ['me', 'buy'] });
  assert.equal(found?.kind, 'lost-update');
  assert.equal(found.readBefore.value, 50, 'what came back from its own write is not what it had read');
});

const races = [
  ['the atomic write in between has an unknown value', () => race(daily(undefined, { how: 'computed' })), 'lost-update'],
  ['the write in between has a value that was not kept', () => race(daily(undefined)), 'none'],
  ['decimals arrive as text', () => race(daily('150.00', { stored: '150' }), { read: '50.00', value: '20.00' }), 'lost-update'],
  ['the last write is computed', () => race(daily(150), { how: 'computed' }), 'none'],
  ['the row was read again under a lock', () => race((store) => store.write('daily', coins, 150).read('buy', coins, 150), { value: 120 }), 'none'],
  ['the request reads twice, the second time it is fresh', () => race((store) => store.write('daily', coins, 150).read('buy', coins, 150), { value: 120 }), 'none'],
  ['the write in between was rolled back', () => race((store) => store.rollBack('daily', 'app/api/daily/route.ts:18')), 'none'],
  ['a double click on Save, both write 70', () => race(daily(70), { value: 70 }), 'none'],
  ['auto-saves of a text overlap', () => race(daily('Ali Ba'), { read: 'Ali', value: 'Ali Bay' }), 'none'],
  ['every request sets last_seen', () => race(daily('2026-12-27T09:00:01.000Z'), { read: '2026-12-27T08:00:00.000Z', value: '2026-12-27T09:00:02.000Z' }), 'none'],
  ['the whole record is written back while the balance changes', () => race(daily(150), { value: 50 }), 'lost-update'],
  ['a whole record with a text is written back', () => race(daily('New mug'), { read: 'Old mug', value: 'Old mug' }), 'lost-update'],
  ['in between the value was set and set back', () => race((store) => store.write('daily', coins, 150).write('daily', coins, 50)), 'none'],
  ['one after the other', () => story().send('buy', 'POST /api/buy').read('buy', coins, 50).write('buy', coins, 20)
    .send('daily', 'POST /api/daily').read('daily', coins, 20).write('daily', coins, 120).send('again', 'GET /api/me').read('again', coins, 120), 'none'],
  ['the other write came before the read', () => story().send('daily', 'POST /api/daily').write('daily', coins, 150).send('buy', 'POST /api/buy').read('buy', coins, 150)
    .write('buy', coins, 120).send('again', 'GET /api/me').read('again', coins, 120), 'none'],
  ['a retry loop reads again after a conflict', () => race((store) => store.write('daily', coins, 150).read('buy', coins, 150), { value: 120 }), 'none'],
  ['nobody knows who wrote in between', () => race((store) => store.write(null, coins, 150)), 'none'],
  ['a job without a request wrote after the other request', () => race((store) => store.write('daily', coins, 150).write(null, coins, 70)), 'none'],
];
for (const [name, build, expected] of races) test(`lost write: ${name}: ${expected}`, () => assert.equal(kinds(lost(build())), expected));

// A match that is not strong: where it is open whether the text shows the cell at all, nothing that happened to the cell is its cause.
const loose = { from: 'react', requestId: null, key: 'price', siblings: { price: 20 }, distance: 1, row: 'loose', passed: false, asProp: false }, sure = { ...loose, row: 'none' };
const doubts = [
  ['a text of the code with the same number, "Free returns for 20 days"', { kind: 'weak', confirmed: true, literal: true }, false],
  ['the same from a cache', { kind: 'cache', confirmed: true, literal: true }, false],
  ['something else on the page has the same value', { kind: 'weak', confirmed: true, rival: true }, false],
  ['the same from a cache', { kind: 'cache', confirmed: true, rival: true }, false],
  ['a number, and only objects of an unknown row have it', { kind: 'weak', confirmed: true, evidence: [loose, loose] }, false],
  ['the same, but the words beside it name the row', { kind: 'weak', inRow: true, evidence: [{ ...loose, from: 'json' }, loose] }, true],
  ['the same, and one object whose row is known', { kind: 'weak', confirmed: true, evidence: [loose, sure] }, true],
  ['a number without any object', { kind: 'weak', confirmed: true }, true],
  ['nothing on the page holds the text', { kind: 'weak', origin: null }, false],
  ['the same, but an object shows the cell', { kind: 'weak', origin: null, confirmed: true }, true],
  ['a cache that another address filled', { kind: 'cache', page: ['here'] }, false],
  ['the same, but an object shows the cell', { kind: 'cache', page: ['here'], confirmed: true }, true],
  ['nothing speaks against it', { kind: 'weak' }, true],
];
for (const [name, options, isCause] of doubts) test(`not strong: ${name}: ${isCause ? 'its cause' : 'no cause'}`, () => {
  const changed = later(page(price, 20).send('here', 'GET /profile'), price, 15), written = race(daily(150)).send('here', 'GET /profile');
  for (const now of ['15', null]) assert.equal(kinds(look(changed, { by: 'open', cell: price, now, ...options })), isCause ? 'stale' : 'none', 'stale');
  for (const now of ['20', null]) assert.equal(kinds(look(written, { by: 'again', now, ...options })), isCause ? 'lost-update' : 'none', 'lost write');
});

test('not strong: a word that only objects of an unknown row have, a number that the database writes as text, a single digit', () => {
  const word = later(page(itemName, 'Old mug'), itemName, 'New mug'), decimal = later(page(price, '20.00', { stored: '20' }), price, '15.00', { stored: '15' });
  assert.equal(kinds(look(word, { by: 'open', cell: itemName, kind: 'weak', evidence: [loose], now: 'New mug' })), 'stale');
  assert.equal(kinds(look(decimal, { by: 'open', cell: price, kind: 'weak', confirmed: true, evidence: [loose], now: '15' })), 'none');
  const changed = later(page(price, 5), price, 7), digit = race(daily(150), { value: 2 });               // "Ships in 2 days"
  for (const [confirmed, expected] of [[false, 'none'], [true, 'stale']]) assert.equal(kinds(look(changed, { by: 'open', cell: price, now: '7', confirmed })), expected, 'strong');
  for (const [options, expected] of [[{ kind: 'weak' }, 'none'], [{ kind: 'weak', confirmed: true }, 'lost-update'], [{ kind: 'strong', confirmed: false }, 'lost-update']]) assert.equal(kinds(look(digit, { by: 'again', now: '2', ...options })), expected);
});

test('the request never read the value, only an earlier write of its own returned it: none', () => {
  const store = story().send('buy', 'POST /api/buy').send('daily', 'POST /api/daily').write('buy', coins, 40).read('buy', coins, 40, { fromWrite: true })
    .write('daily', coins, 150).write('buy', coins, 20).send('again', 'GET /api/me').read('again', coins, 20);
  assert.equal(kinds(lost(store)), 'none');
});

test('nobody knows which request wrote last: none', () => {
  const store = story().send('buy', 'POST /api/buy').read(null, coins, 50).send('daily', 'POST /api/daily').write('daily', coins, 150).write(null, coins, 20).send('again', 'GET /api/me').read('again', coins, 20);
  assert.equal(kinds(lost(store)), 'none');
});

test('the screen no longer shows what the last write wrote: stale, not a lost write', () => {
  const store = race(daily(150));
  assert.equal(kinds(look(store, { by: 'me', now: '20' })), 'stale');
});

test('a cell whose row is not known: none', () => {
  const cell = { ...price, key: null };
  assert.equal(kinds(look(later(page(cell, 30), cell, 45), { by: 'open', cell, now: '45' })), 'none');
});

test('candidates, computed, missing and a read without a request: none', () => {
  const store = race(daily(150)), read = store.reads(['again'])[0];
  const about = (source) => diagnoseValue(pageOf(store, ['again']), shownAs('20'), source, { stored: '999' });
  for (const source of [{ kind: 'candidates', reads: [read] }, { kind: 'computed', requestId: 'again', key: 'coins' }, { kind: 'missing' }]) assert.deepEqual(about(source), [], source.kind);
  assert.deepEqual(about({ kind: 'strong', read: { ...read, requestId: null }, confirmed: true }), []);
});
