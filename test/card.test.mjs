import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { answerPage } from '../dist/collector/api.js';
import { cardFor } from '../dist/collector/card.js';
import { actionView, cardView } from '../dist/shared/sentences.js';
import { texts } from '../dist/shared/text.js';
import { cellOf, shownAs, sourcesOf, story } from './support/history.mjs';

const user = (column) => cellOf('users', { id: 'u1' }, column);
const item = (column, id = '1') => cellOf('items', { id }, column);
const coins = user('coins'), itemName = item('name');

const throughJson = (value) => JSON.parse(JSON.stringify(value ?? null));
/** Asks as the page does. The question and the answer go through JSON, as over HTTP. */
const ask = async (sources, name, body) => throughJson(await answerPage(sources, name, throughJson(body)));

/** An object in the answer of `requestId` that carries the value under `key`. */
const inAnswer = (requestId, key, siblings = {}) => ({ from: 'json', requestId, key, siblings, distance: 99, row: 'none', passed: false, asProp: false });

/** `ids`: the page's requests. `now`: what the database holds, `null` if it cannot be read. */
async function cardOf(store, text, { ids, evidence = [], now = text, page = '/profile', label = null, lang = 'en', choice }) {
  return ask(sourcesOf(store, now), 'card', { requestIds: ids, shown: shownAs(text, { evidence }), label, page, lang, choice });
}
const viewOf = (card, lang = 'en') => cardView(card, lang, Math.max(card.read?.at ?? 0, ...card.writes.map(({ at }) => at)) + 5000);
const lineOf = (view, name) => view.lines.filter((line) => line.name === name).map(({ text }) => text).join(' | ');
const withoutHistory = (card) => assert.deepEqual([card.writes, card.later, card.now, card.diagnoses], [[], [], null, []]);

// ---- The example of the design

const COINS = { ids: ['me', 'daily', 'buy', 'again'], evidence: [inAnswer('again', 'coins', { id: 'u1' })] };
const buyAndDaily = ({ buy = 'Buy', daily = 'Daily reward', overwritten = 150, how = 'literal' } = {}) => story()
  .send('me', 'GET /api/me').read('me', coins, 50, { site: 'app/api/me/route.ts:6' })
  .send('buy', 'POST /api/buy', { click: 'c1', label: buy }).send('daily', 'POST /api/daily', { click: 'c2', label: daily })
  .read('buy', coins, 50, { site: 'app/api/buy/route.ts:24' })
  .read('daily', coins, 50, { site: 'app/api/daily/route.ts:12' })
  .write('daily', coins, how === 'literal' ? overwritten : undefined, { site: 'app/api/daily/route.ts:18', how })
  .write('buy', coins, 20, { site: 'app/api/buy/route.ts:31' })
  .send('again', 'GET /api/me').read('again', coins, 20, { site: 'app/api/me/route.ts:6' });

test('the text for the AI, Turkish', async () => {
  const card = await cardOf(buyAndDaily(), '20', { ...COINS, page: '/profile?tab=1#top', label: 'Paran', lang: 'tr' });
  assert.equal(card.prompt, `Ekrandaki değer: 20 (sayfa /profile, "Paran" yazısının yanında)
Kaynak: users.coins, id = u1 (güçlü eşleşme)
Okundu: GET /api/me, app/api/me/route.ts:6
Geçmiş, yeniden eskiye:
  20   POST /api/buy    app/api/buy/route.ts:31    (50 okumuştu: route.ts:24)
  150  POST /api/daily  app/api/daily/route.ts:18
Olası sebep: kayıp yazma. /api/daily 150 yazdı, /api/buy bunu görmeden üstüne yazdı.
Görev: Önce bu sebebi koddan doğrula, sonra düzelt. İlgisiz koda dokunma.`);
});

test('the text for the AI, English', async () => {
  const card = await cardOf(buyAndDaily(), '20', { ...COINS, label: 'Coins' });
  assert.equal(card.prompt, `Value on screen: 20 (page /profile, next to "Coins")
Source: users.coins, id = u1 (strong match)
Read: GET /api/me, app/api/me/route.ts:6
History, newest first:
  20   POST /api/buy    app/api/buy/route.ts:31    (had read 50: route.ts:24)
  150  POST /api/daily  app/api/daily/route.ts:18
Likely cause: lost write. /api/buy overwrote the 150 written by /api/daily without seeing it.
Task: First confirm this cause in the code, then fix it. Do not touch unrelated code.`);
});

test('the overwritten value is not known', async () => {
  const store = buyAndDaily({ how: 'computed' });
  const en = await cardOf(store, '20', COINS), tr = await cardOf(store, '20', { ...COINS, lang: 'tr' });
  assert.match(en.prompt, /^Likely cause: lost write\. \/api\/buy overwrote the value written by \/api\/daily without seeing it\.$/m);
  assert.match(tr.prompt, /^Olası sebep: kayıp yazma\. \/api\/daily bir değer yazdı, \/api\/buy bunu görmeden üstüne yazdı\.$/m);
  assert.match(en.prompt, /^ {2}value not seen {2}POST \/api\/daily {2}app\/api\/daily\/route\.ts:18$/m);
  assert.equal(lineOf(viewOf(en), 'Before'), 'value not seen, "Daily reward", app/api/daily/route.ts:18');
});

test('the card of a lost write, as in the design', async () => {
  const card = await cardOf(buyAndDaily({ buy: 'Satın al', daily: 'Günlük ödül' }), '20', { ...COINS, lang: 'tr' });
  assert.deepEqual(cardView(card, 'tr', card.read.at + 5000), {
    title: 'Neden 20?',
    lines: [
      { name: 'Kaynak', text: 'users tablosu, id = u1, coins sütunu (güçlü eşleşme)' },
      { name: 'Okundu', text: '5 sn önce, GET /api/me, app/api/me/route.ts:6' },
      { name: 'Yazan', text: '5 sn önce, "Satın al", app/api/buy/route.ts:31' },
      { name: 'Önceki', text: '150, "Günlük ödül", app/api/daily/route.ts:18' },
    ],
    list: null, notes: [],
    causes: [{ title: 'Olası sebep: kayıp yazma', text: ['"Satın al" 50 okudu, araya "Günlük ödül" girip 150 yazdı.', '"Satın al" bunu görmeden 20 yazdı.'] }],
  });
});

test('two requests with the same button, then with the same path', async () => {
  const sameButton = await cardOf(buyAndDaily({ buy: 'OK', daily: 'OK' }), '20', COINS);
  assert.deepEqual(viewOf(sameButton).causes[0].text, ['POST /api/buy read 50, then POST /api/daily wrote 150.', 'POST /api/buy wrote 20 without seeing it.']);

  const store = story().send('one', 'POST /api/buy').send('two', 'POST /api/buy').read('two', coins, 50).write('one', coins, 40).write('two', coins, 45)
    .send('again', 'GET /api/me').read('again', coins, 45);
  const samePath = await cardOf(store, '45', { ...COINS, ids: ['one', 'two', 'again'] });
  assert.deepEqual(viewOf(samePath).causes[0].text, ['POST /api/buy read 50, then another POST /api/buy wrote 40.', 'POST /api/buy wrote 45 without seeing it.']);
  assert.match(samePath.prompt, /\/api\/buy overwrote the 40 written by another \/api\/buy request without seeing it\./);
});

test('the write that lost the other one came after the page had read: the table says it beside that write', async () => {
  const store = story().send('first', 'POST /api/first').write('first', coins, 20).send('me', 'GET /api/me').read('me', coins, 20)
    .send('save', 'PUT /api/me').read('save', coins, 20, { site: 'app/api/me/route.ts:24' }).send('daily', 'POST /api/daily').write('daily', coins, 150)
    .write('save', coins, 20, { site: 'app/api/me/route.ts:31' });
  const { prompt } = await cardOf(store, '20', { ids: ['me', 'save'], evidence: [inAnswer('me', 'coins', { id: 'u1' })] });
  assert.match(prompt, /^ {2}20 {3}PUT \/api\/me {6}app\/api\/me\/route\.ts:31 {2}\(had read 20: route\.ts:24\)\n {2}150 {2}POST \/api\/daily\n {2}20 {3}POST \/api\/first$/m);
});

// ---- A stale screen

const opened = () => story().send('open', 'GET /items/1').read('open', itemName, 'Old mug', { site: 'app/items/[id]/page.tsx:12' });
const saved = () => opened().send('save', 'POST /api/items/1', { click: 'c1', label: 'Kaydet' }).write('save', itemName, 'New mug', { site: 'app/api/items/[id]/route.ts:14' });
const MUG = { ids: ['open', 'save'], page: '/items/1', now: 'New mug' };

test('a stale screen: the text for the AI', async () => {
  const en = await cardOf(saved(), 'Old mug', MUG), tr = await cardOf(saved(), 'Old mug', { ...MUG, lang: 'tr' });
  assert.equal(en.prompt, `Value on screen: Old mug (page /items/1)
Source: items.name, id = 1 (weak match)
Read: GET /items/1, app/items/[id]/page.tsx:12
History, newest first:
  New mug  POST /api/items/1  app/api/items/[id]/route.ts:14
  Old mug  I did not see who wrote it
Likely cause: stale screen. The page read this value with GET /items/1. POST /api/items/1 then wrote: New mug. The screen still shows the old value.
Task: First confirm this cause in the code, then fix it. Do not touch unrelated code.`);
  assert.match(tr.prompt, /^Olası sebep: ekran eski\. Sayfa bu değeri GET \/items\/1 ile okudu\. Sonra POST \/api\/items\/1 şunu yazdı: New mug\. Ekranda hâlâ eskisi duruyor\.$/m);
});

test('a stale screen: the card', async () => {
  const card = await cardOf(saved(), 'Old mug', { ...MUG, lang: 'tr' });
  assert.deepEqual(cardView(card, 'tr', card.later[0].at + 14_000), {
    title: 'Neden Old mug?',
    lines: [
      { name: 'Kaynak', text: 'items tablosu, id = 1, name sütunu (zayıf eşleşme)' },
      { name: 'Okundu', text: '14 sn önce, GET /items/1, app/items/[id]/page.tsx:12' },
      { name: 'Yazan', text: 'görmedim' },
      { name: 'Sonra', text: 'New mug, 14 sn önce, "Kaydet", app/api/items/[id]/route.ts:14' },
    ],
    list: null, notes: [],
    causes: [{ title: 'Olası sebep: ekran eski', text: ['Sayfa bu değeri okuduktan sonra kayıt değişti: New mug. Ekranda hâlâ eskisi duruyor.'] }],
  });
  assert.deepEqual(viewOf(await cardOf(saved(), 'Old mug', MUG)).causes.map(({ text }) => text), [['After the page read this value, the record changed to New mug. The screen still shows the old value.']]);
});

test('a stale screen: nobody saw the later change', async () => {
  const ask = { ...MUG, ids: ['open'] };
  const en = await cardOf(opened(), 'Old mug', ask), tr = await cardOf(opened(), 'Old mug', { ...ask, lang: 'tr' });
  assert.match(en.prompt, /^Likely cause: stale screen\. The page read this value with GET \/items\/1\. The current value is: New mug; I did not see this change\. The screen still shows the old value\.$/m);
  assert.match(tr.prompt, /^Olası sebep: ekran eski\. Sayfa bu değeri GET \/items\/1 ile okudu\. Şimdiki değer: New mug; bu değişikliği ben görmedim\. Ekranda hâlâ eskisi duruyor\.$/m);
  assert.equal(en.prompt.match(/did not see this change/g).length, 1, 'it is said once');
  assert.equal(en.unseen, 'yes');
});

test('a stale screen: the row was deleted', async () => {
  const store = opened().send('remove', 'DELETE /api/items/1', { click: 'c1', label: 'Sil' }).write('remove', itemName, undefined, { how: 'deleted' });
  const gone = { ...MUG, ids: ['open', 'remove'], now: { gone: true } };
  const en = await cardOf(store, 'Old mug', gone), tr = await cardOf(store, 'Old mug', { ...gone, lang: 'tr' });
  assert.match(en.prompt, /The page read this value with GET \/items\/1\. DELETE \/api\/items\/1 then deleted the row\. The screen still shows the old value\./);
  assert.match(tr.prompt, /Sonra DELETE \/api\/items\/1 bu satırı sildi\. Ekranda hâlâ eskisi duruyor\./);
  assert.deepEqual(viewOf(tr, 'tr').causes, [{ title: 'Olası sebep: ekran eski', text: ['Sayfa bu değeri okuduktan sonra kayıt silindi. Ekranda hâlâ eskisi duruyor.'] }]);
  assert.equal(lineOf(viewOf(tr, 'tr'), 'Sonra'), 'silindi, 5 sn önce, "Sil", DELETE /api/items/1');
});

// ---- Changes that the history does not explain. A gift is a write whose row is not known.

const MINE = { ids: ['me'], evidence: [inAnswer('me', 'coins', { id: 'u1' })] };
const GIFT = 'app/api/gift/route.ts:12';
const MAYBE = `Current value: 500. I saw a write to this table but do not know which row: ${GIFT}`, YES = 'Current value: 500. I did not see this change.';
const gift = (store, options) => store.send('gift', 'POST /api/gift').change('gift', 'users', 1, { site: GIFT, ...options });
const daily = ({ value = 150, how } = {}) => story().send('daily', 'POST /api/daily').write('daily', coins, how === 'computed' ? undefined : value, { how });
const readBy = (store, value = 500) => store.send('me', 'GET /api/me').read('me', coins, value);
const insert = (store) => gift(store, { how: 'insert' }), remove = (store) => gift(store, { how: 'delete' });
const before = (by) => story().send(by, 'GET /api/me').read(by, coins, 500);

const unseen = [
  ['UPDATE by e-mail', readBy(gift(daily(), { columns: ['coins'] })), '500', 'maybe', MAYBE],
  ['UPDATE by e-mail, no other write is known', readBy(gift(story(), { columns: ['coins'] })), '500', 'maybe', MAYBE],
  ['UPDATE by e-mail after the read', gift(readBy(story(), 50), { columns: ['coins'] }), '500', 'maybe', MAYBE, '50'],
  ['updateMany', readBy(gift(daily(), { columns: ['level', 'coins'] })), '500', 'maybe', MAYBE],
  ['a write whose columns are not known', readBy(gift(daily(), { columns: null })), '500', 'maybe', MAYBE],
  ['a write whose table is not known', readBy(daily().send('raw', 'POST /api/raw').change('raw', null, null, { site: GIFT })), '500', 'maybe',
    `Current value: 500. I saw a write but do not know to which table: ${GIFT}`],
  ['updateMany of another column', readBy(gift(daily(), { columns: ['level'] })), '500', 'yes', YES],
  ['a trigger or psql', readBy(daily()), '500', 'yes', YES],
  ['psql, no write is known', readBy(story(), 50), '500', 'yes', YES, '50'],
  ['the page read what the gift left, then psql changed it', readBy(gift(daily(), { columns: ['coins'] })), '700', 'yes', 'Current value: 700. I did not see this change.'],
  ['the page had read 500 before the UPDATE by e-mail', gift(readBy(daily()), { columns: ['coins'] }), '500', 'yes', YES],
  ['the same, and no other write is known', gift(readBy(story()), { columns: ['coins'] }), '500', 'no', null],
  ['the request that changed the row by e-mail read it before its COMMIT', readBy(story(), 500).change('me', 'users', 1, { site: GIFT, columns: ['coins'] }), '500', 'maybe', MAYBE],
  ['nothing was seen and nothing changed', readBy(story()), '500', 'no', null],
  ['the last write explains it', readBy(daily({ value: 500 })), '500', 'no', null],
  ['the value of the last write is not known', readBy(daily({ how: 'computed' })), '500', 'no', null],
  ['then another row was added', readBy(insert(daily({ how: 'computed' }))), '500', 'no', null],
  ['then other rows were deleted', readBy(remove(daily({ how: 'computed' }))), '500', 'no', null],
  ['another row was added after the page read this one, then psql changed it', insert(readBy(story(), 50)), '500', 'yes', YES, '50'],
  ['other rows were deleted after the page read this one, then psql changed it', remove(readBy(story(), 50)), '500', 'yes', YES, '50'],
  ['a row was added before anybody saw this one', readBy(insert(story())), '500', 'maybe', MAYBE],
  ['the request added a row, then it read this one, then came the COMMIT', readBy(story()).change('me', 'users', 1, { site: GIFT, how: 'insert', ranAt: 1 }), '500', 'maybe', MAYBE],
  ['the request read this one, then it added a row', readBy(story()).change('me', 'users', 1, { site: GIFT, how: 'insert' }), '500', 'no', null],
  ['a row was added, but the page knew this one before', readBy(insert(before('start'))), '500', 'no', null, '500', ['start', 'me']],
  ['a row was added, but an earlier page knew this one before', readBy(insert(before('earlier'))), '500', 'no', null],
  ['rows were deleted before anybody saw this one', readBy(remove(story())), '500', 'no', null],
  ['a DELETE by e-mail, and the row is gone', remove(readBy(story())), { gone: true }, 'maybe', `This row no longer exists. I saw a write to this table but do not know which row: ${GIFT}`],
  ['a write that may be anything, and the row is gone', gift(readBy(story())), { gone: true }, 'maybe', `This row no longer exists. I saw a write to this table but do not know which row: ${GIFT}`],
  ['an UPDATE by e-mail, and the row is gone', gift(readBy(story()), { how: 'change', columns: ['coins'] }), { gone: true }, 'yes', 'This row no longer exists. I did not see this change.'],
  ['another row was added, and this one is gone', insert(readBy(story())), { gone: true }, 'yes', 'This row no longer exists. I did not see this change.'],
];
for (const [name, store, now, state, note, text = '500', ids = MINE.ids] of unseen) test(`current value: ${name}: ${state}`, async () => {
  const card = await cardOf(store, text, { ...MINE, ids, now });
  assert.equal(card.unseen, state);
  assert.equal(card.suspect !== null, state === 'maybe');
  assert.deepEqual(viewOf(card).notes, note ? [note] : []);
  if (note && !card.diagnoses.length) assert.ok(card.prompt.split('\n').includes(note), card.prompt);
});

test('current value: the sentences in Turkish', async () => {
  const notes = async (store, now) => viewOf(await cardOf(store, '500', { ...MINE, now, lang: 'tr' }), 'tr').notes;
  assert.deepEqual(await notes(readBy(gift(daily(), { columns: ['coins'] })), '500'), [`Şimdiki değer: 500. Bu tabloya bir yazma gördüm, hangi satır olduğunu bilmiyorum: ${GIFT}`]);
  assert.deepEqual(await notes(readBy(daily()), '500'), ['Şimdiki değer: 500. Bu değişikliği ben görmedim.']);
  assert.deepEqual(await notes(readBy(story()), null), ['Şimdiki değeri okuyamadım.']);
  assert.deepEqual(await notes(readBy(story()), { gone: true }), ['Bu satır artık yok. Bu değişikliği ben görmedim.']);
});

test('only a write that may have changed the value takes it from the one who wrote it', async () => {
  const written = async (how) => lineOf(viewOf(await cardOf(readBy(gift(daily({ how: 'computed' }), { how })), '500', MINE)), 'Written');
  assert.deepEqual([await written('insert'), await written('delete')], Array(2).fill('5 s ago, POST /api/daily'));
  assert.deepEqual([await written('change'), await written()], Array(2).fill('not seen'));
});

test('a change that nobody saw is not blamed on the last known writer', async () => {
  const view = viewOf(await cardOf(readBy(daily()), '500', MINE));
  assert.equal(lineOf(view, 'Written'), 'not seen');
  assert.equal(lineOf(view, 'Before'), '150, POST /api/daily');
});

test('nobody saw a write before, but the old value had been read', async () => {
  const ME = 'app/api/me/route.ts:6', BUY = 'app/api/buy/route.ts:31', seen = (ids, more) => ({ ids, evidence: [inAnswer(ids.at(-1), 'coins', { id: 'u1' })], ...more });
  const first = () => story().send('me', 'GET /api/me').read('me', coins, 50, { site: ME });
  const again = (store, value, id = 'again') => (id ? store.send(id, 'GET /api/me') : store).read(id, coins, value, { site: ME });
  const buy = (store, value = 20) => store.send('buy', 'POST /api/buy', { click: 'c1', label: 'Buy' }).write('buy', coins, value, { site: BUY });
  const linesOf = async (store, text, more, lang = 'en') => {
    const card = await cardOf(store, text, { ...seen(['again']), ...more, lang }), t = lang === 'en' ? ['Written', 'Before'] : ['Yazan', 'Önceki'];
    return [...t.map((name) => lineOf(viewOf(card, lang), name).replace(/^\d+ s(n önce| ago), /, '')), ...(/^(?:History|Geçmiş).*\n((?: {2}.*\n)+)/m.exec(card.prompt)?.[1].trimEnd().split('\n') ?? [])];
  };

  assert.deepEqual(await linesOf(again(buy(first()), 20), '20'), [`"Buy", ${BUY}`, `50, read with GET /api/me, ${ME}`, `  20  POST /api/buy          ${BUY}`, `  50  read with GET /api/me  ${ME}`]);
  assert.deepEqual(await linesOf(again(buy(first()), 20), '20', {}, 'tr'), [`"Buy", ${BUY}`, `50, GET /api/me ile okundu, ${ME}`, `  20  POST /api/buy           ${BUY}`, `  50  GET /api/me ile okundu  ${ME}`]);
  assert.deepEqual(await linesOf(again(first(), 20), '20'), ['not seen', `50, read with GET /api/me, ${ME}`, '  20  I did not see who wrote it', `  50  read with GET /api/me  ${ME}`], 'a change that nobody saw');
  assert.deepEqual(await linesOf(again(again(first(), 50, 'poll'), 20), '20', { now: '35' }), ['not seen', `50, read with GET /api/me, ${ME}`, '  20  I did not see who wrote it', `  50  read with GET /api/me  ${ME}`], 'read twice');

  // The write before tells more than a read: who it was. Only a value that nobody wrote is newer than it.
  const daily = (store) => store.send('daily', 'POST /api/daily').write('daily', coins, 45, { site: 'app/api/daily/route.ts:18' }), DAILY = 'POST /api/daily, app/api/daily/route.ts:18';
  assert.equal((await linesOf(again(buy(daily(first())), 20), '20'))[1], `45, ${DAILY}`, 'the write came after the read');
  assert.equal((await linesOf(again(buy(again(daily(first()), 45, 'poll')), 20), '20'))[1], `45, ${DAILY}`, 'it wrote what was read');
  assert.deepEqual((await linesOf(again(buy(again(daily(first()), 60, 'poll')), 20), '20')).slice(1), [`60, read with GET /api/me, ${ME}`, `  20  POST /api/buy          ${BUY}`, `  60  read with GET /api/me  ${ME}`, '  45  POST /api/daily        app/api/daily/route.ts:18'], 'a change in between');
  assert.equal((await linesOf(again(buy(first(), 50), 50), '50'))[1], '', 'the same value again');
  assert.equal((await linesOf(again(buy(again(first(), 60, null)), 20), '20'))[1], `60, read outside a request, ${ME}`, 'a script had read another one');
  assert.equal((await linesOf(again(buy(again(first(), 60, null)), 20), '20', {}, 'tr'))[1], `60, istek dışında okundu, ${ME}`);
  assert.deepEqual((await linesOf(again(again(buy(first()), 35, 'poll'), 20), '20')).slice(0, 2), ['not seen', `35, read with GET /api/me, ${ME}`], 'somebody put 20 back, and that was not Buy');
  const plus = (store, added) => store.send('plus', 'POST /api/plus').write('plus', coins, undefined, { site: 'app/api/plus/route.ts:9', how: 'computed', added });
  assert.deepEqual((await linesOf(again(buy(again(plus(first(), 10), 60, 'poll')), 20), '20')).slice(1),
    ['60, POST /api/plus, app/api/plus/route.ts:9', `  20  POST /api/buy   ${BUY}`, '  60  POST /api/plus  app/api/plus/route.ts:9'], 'the write before does not tell its value, but 50 and 10 is what the read after it shows');
  assert.ok(!JSON.stringify(await cardOf(again(plus(first(), 10), 60), '60', seen(['again']))).includes('"added"'), 'the page gets the value, not the amount: that may be hidden');
  assert.equal((await linesOf(again(buy(again(plus(first()), 60, 'poll')), 20), '20'))[1], `60, read with GET /api/me, ${ME}`, 'nobody knows how much it added');
  assert.equal((await linesOf(again(buy(again(plus(first(), 15), 60, 'poll')), 20), '20'))[1], `60, read with GET /api/me, ${ME}`, 'it added something else');
  assert.equal((await linesOf(again(buy(story()), 20), '20'))[1], '', 'nobody had read it');
  assert.equal((await linesOf(Object.assign(again(buy(first()), 20), { forgotWrites: true }), '20'))[1], '', 'a write in between may be forgotten');
  assert.equal((await linesOf(buy(again(first(), 20)), '20', { now: '20' }))[1], `50, read with GET /api/me, ${ME}`, 'the writer came after the page');
  assert.equal((await linesOf(again(story().send('buy', 'POST /api/buy').write('buy', coins, 20).read('buy', coins, 20, { fromWrite: true }), 20), '20'))[1], '', 'what a write gave back is its own value');
});

test('a secret that was there before is hidden too', async () => {
  for (const [old, next] of [['quiet-river-lamp', 'loud-lake-door'], ['K7P2QX', 'M3R9TZ']]) {
    const token = cellOf('users', { id: 'u1' }, 'api_token');
    const store = story().send('me', 'GET /api/me').read('me', token, old).send('save', 'POST /api/token').write('save', token, next).send('again', 'GET /api/me').read('again', token, next);
    const card = await cardOf(store, next, { ids: ['again'], evidence: [inAnswer('again', 'api_token', { id: 'u1' })] });
    assert.match(card.prompt, /^ {2}••• {2}read with GET \/api\/me$/m);
    for (const secret of [old, next]) assert.ok(!JSON.stringify([card, viewOf(card)]).includes(secret), secret);
  }
});

test('how long ago', () => {
  const at = 1_000_000_000_000, told = (seconds, lang) => lineOf(cardView({ source: { kind: 'weak', read: { cell: { ...coins, key: null } } }, read: { at, requestId: null, site: null }, readAt: [], text: '20', later: [], writes: [], diagnoses: [], now: null }, lang, at + seconds * 1000), lang === 'en' ? 'Read' : 'Okundu').split(', ')[0];
  const times = [0, 1, 59, 60, 119, 150, 3599, 3600, 7199, 9000];
  assert.deepEqual(times.map((seconds) => told(seconds, 'en')), ['just now', '1 s ago', '59 s ago', '1 min ago', '1 min ago', '2 min ago', '59 min ago', '1 h ago', '1 h ago', '2 h ago']);
  assert.deepEqual(times.map((seconds) => told(seconds, 'tr')), ['az önce', '1 sn önce', '59 sn önce', '1 dk önce', '1 dk önce', '2 dk önce', '59 dk önce', '1 sa önce', '1 sa önce', '2 sa önce']);
});

test('the history was full', async () => {
  const store = Object.assign(readBy(story()), { forgotWrites: true });
  assert.equal(lineOf(viewOf(await cardOf(store, '500', MINE)), 'Written'), 'The history was full, so I dropped older writes.');
  assert.equal(lineOf(viewOf(await cardOf(store, '500', MINE), 'tr'), 'Yazan'), 'Geçmiş dolduğu için eski yazmaları sildim.');
});

test('the value came back from the write itself: no "Read" line', async () => {
  const store = story().send('save', 'PUT /api/items/1', { click: 'c1', label: 'Save' })
    .write('save', itemName, 'Cup', { at: 5, site: 'app/api/items/[id]/route.ts:14' }).read('save', itemName, 'Cup', { at: 5, fromWrite: true });
  const card = await cardOf(store, 'Cup', { ids: ['save'] });
  assert.equal(card.read, null);
  assert.deepEqual(viewOf(card).lines.map(({ name }) => name), ['Source', 'Written']);
  assert.equal(lineOf(viewOf(card), 'Written'), '5 s ago, "Save", app/api/items/[id]/route.ts:14');
});

// ---- Long values

test('a value of 500 characters: at most 60 on the card, more in the text for the AI', async () => {
  const long = (letter) => letter.repeat(500), cut = (letter) => `${letter.repeat(59)}…`;
  const write = (store, id, letter) => store.send(id, `POST /api/${id}`).write(id, itemName, long(letter));
  const check = (card, expected) => {
    const said = JSON.stringify(viewOf(card));
    assert.doesNotMatch(said, /(\p{L})\1{60}/u);
    for (const text of expected) assert.ok(said.includes(text), `${text}\n${said}`);
  };

  const changed = write(write(write(story(), 'first', 'a'), 'second', 'b').send('open', 'GET /items/1').read('open', itemName, long('b')), 'third', 'c');
  const stale = await cardOf(changed, long('b'), { ids: ['open'], now: long('c') });
  check(stale, [`Why ${cut('b')}?`, `"Before","text":"${cut('a')}, `, `"Then","text":"${cut('c')}, `, `the record changed to ${cut('c')}. The screen`]);
  assert.ok(stale.prompt.startsWith(`Value on screen: ${'b'.repeat(199)}… (page`));
  assert.ok(stale.prompt.includes(` then wrote: ${'c'.repeat(199)}….`));
  check(await cardOf(changed, long('b'), { ids: ['open'], now: long('d') }), [`Current value: ${cut('d')}. I did not`]);

  const lost = write(story().send('save', 'PUT /api/items/1').read('save', itemName, long('b')), 'other', 'a').write('save', itemName, long('b')).send('open', 'GET /items/1').read('open', itemName, long('b'));
  check(await cardOf(lost, long('b'), { ids: ['open'] }), [` read ${cut('b')}, then POST /api/other wrote ${cut('a')}.`, ` wrote ${cut('b')} without`]);

  const seen = write(story().send('first', 'GET /items/1').read('first', itemName, long('a')), 'second', 'b').send('open', 'GET /items/1').read('open', itemName, long('b'));
  check(await cardOf(seen, long('b'), { ids: ['open'] }), [`"Before","text":"${cut('a')}, read with`]);

  const keyed = story().send('open', 'GET /pages').read('open', cellOf('pages', { slug: long('k') }, 'title'), long('t')).read('open', cellOf('pages', { slug: 'x' }, 'title'), long('t'));
  check(await cardOf(keyed, 'nothing', { ids: ['open'] }), [`pages, slug = ${cut('k')}: title = ${cut('t')}`]);
  check(await cardOf(keyed, long('t'), { ids: ['open'] }), [`pages table, slug = ${cut('k')}, title column`]);
});

// ---- Without a single source: no history, no diagnosis

/** Two items have the same price. The names must not leave this computer. */
function shop() {
  const store = story().send('list', 'GET /api/items'), here = { at: 10, site: 'app/api/items/route.ts:7' };
  for (const [id, name, price] of [['1', 'Mavi kupa', 30], ['2', 'Secret plan', 30], ['3', 'Tabak', 12.5]]) {
    store.read('list', item('id', id), id, here).read('list', item('name', id), name, here).read('list', item('price', id), price, here)
      .read('list', item('sold', id), false, here).read('list', item('added_on', id), '2026-12-27', here);
  }
  return store.send('sale', 'POST /api/sale').write('sale', item('price', '1'), 30).write('sale', item('price', '2'), 30);
}

test('candidates: a click picks one, by its number', async () => {
  const card = await cardOf(shop(), '30', { ids: ['list'] });
  assert.equal(card.source.kind, 'candidates');
  withoutHistory(card);
  const { list, lines } = viewOf(card);
  assert.deepEqual(lines, [{ name: 'Source', text: 'More than one cell holds this value.' }]);
  assert.deepEqual(list.rows.map(({ text }) => text), ['items table, id = 1, price column', 'items table, id = 2, price column']);

  const picked = await cardOf(shop(), '30', { ids: ['list'], choice: list.rows[1].choice });
  assert.deepEqual([picked.source.kind, picked.read.cell.key], ['weak', { id: '2' }]);
  assert.equal(picked.later.length, 1);
  assert.equal((await cardOf(shop(), '30', { ids: ['list'], choice: 999 })).source.kind, 'candidates');
});

test('a single candidate is not called more than one cell, and a click picks it', async () => {
  const points = cellOf('tasks', { id: '1' }, 'points'), site = 'app/api/board/route.ts:5';
  const store = story().send('board', 'GET /api/board').read('board', cellOf('tasks', { id: '1' }, 'id'), 1, { site }).read('board', points, 3, { site }).read('board', cellOf('tasks', { id: '4' }, 'assigneeId'), 3, { site });
  const loose = (key, siblings) => ({ from: 'react', requestId: null, key, siblings, distance: 1, row: 'loose', passed: false, asProp: false });
  const asked = { ids: ['board'], evidence: [loose('points', { id: 1 }), loose('assigneeId', { id: 4 })] };
  for (const [lang, source, title, row] of [['en', 'This may be the cell.', 'Click it if it is the right one.', 'tasks table, id = 1, points column'],
    ['tr', 'Bu hücre olabilir.', 'Doğruysa tıkla.', 'tasks tablosu, id = 1, points sütunu']]) {
    const card = await cardOf(store, '3', { ...asked, lang }), { lines, list } = viewOf(card, lang);
    assert.deepEqual([card.source.kind, card.source.reads.length], ['candidates', 1]);
    assert.deepEqual([lines.map(({ text }) => text), list.title, list.rows.map(({ text }) => text)], [[source], title, [row]]);
    assert.ok(card.prompt.split('\n')[1].endsWith(`: ${source}`), card.prompt);
    const picked = await cardOf(store, '3', { ...asked, lang, choice: list.rows[0].choice });
    assert.deepEqual([picked.source.kind, picked.read.cell.column], ['weak', 'points']);
  }
});

test('candidates whose key is secret can be told apart', async () => {
  const session = (token) => cellOf('sessions', { token }, 'visits');
  const store = story().send('list', 'GET /api/sessions').read('list', session('tok-aaaaaaaa'), 30).read('list', session('tok-bbbbbbbb'), 30);
  const card = await cardOf(store, '30', { ids: ['list'] });
  const { rows } = viewOf(card).list;
  assert.deepEqual(rows.map(({ text }) => text), Array(2).fill('sessions table, token = •••, visits column'));
  const picked = await cardOf(store, '30', { ids: ['list'], choice: rows[1].choice });
  assert.deepEqual([picked.source.kind, picked.read.no], ['weak', rows[1].choice]);
  assert.doesNotMatch(JSON.stringify([card, picked]), /tok-/);
});

test('a computed value: the request, its line and the rows it read', async () => {
  const store = story().send('sum', 'GET /api/total').read('sum', item('price'), 30).read('sum', itemName, 'Mavi kupa');
  store.request('sum').queries.push({ file: 'app/api/total/route.ts', line: 9 }, null);          // $queryRaw: a query without cells
  const card = await cardOf(store, '412', { ids: ['sum'], evidence: [inAnswer('sum', 'total')] });
  assert.equal(card.source.kind, 'computed');
  withoutHistory(card);
  assert.deepEqual(viewOf(card).lines, [
    { name: 'Source', text: 'This did not come from the database as it is: it may be computed or come from somewhere else.' },
    { name: 'Request', text: 'GET /api/total, app/api/total/route.ts:9' }]);
  assert.deepEqual(viewOf(card).list, { title: 'Rows that were read', rows: [{ text: 'items, id = 1: name = Mavi kupa, price = 30', choice: null }] });
  assert.equal(card.prompt, `Value on screen: 412 (page /profile)
Source: This did not come from the database as it is: it may be computed or come from somewhere else.
Request: GET /api/total, app/api/total/route.ts:9
Rows that were read:
  items, id = 1: name = …, price = 30
Task: Find the cause in the code, then fix it. Do not touch unrelated code.`);
});

test('a number that is also the id of a row: the card and the text for the AI say so, and do not deny it', async () => {
  const placed = async (cell, value, { key = 'id', siblings = {}, evidence = [inAnswer('new', key, siblings)], lang = 'en' } = {}) => {
    const store = story().send('new', 'POST /api/orders').read('new', cell, value);
    const card = await cardOf(store, String(value), { ids: ['new'], evidence, lang });
    const [text] = viewOf(card, lang).lines.filter(({ name }) => name === texts[lang].card.source).map((line) => line.text);
    assert.equal(card.prompt.split('\n')[1], `${texts[lang].card.source}: ${text}`);
    return [card.source.kind, text];
  };
  const order = cellOf('orders', { id: '1042' }, 'id');
  assert.deepEqual(await placed(order, 1042), ['computed', 'This may be computed, such as a count. It is also the id of orders 1042.']);
  assert.deepEqual(await placed(order, 1042, { lang: 'tr' }), ['computed', 'Hesaplanmış olabilir, örneğin bir sayım. Aynı zamanda orders 1042 satırının id değeri.']);
  assert.deepEqual(await placed(order, 1042, { evidence: [] }), ['missing', 'This may be computed, such as a count. It is also the id of orders 1042.']);
  assert.deepEqual(await placed(cellOf('tasks', { id: '7' }, 'position'), 4, { key: 'position', siblings: { id: 7 } }), ['computed', 'This may be computed, such as a count. It is also the position of tasks 7.']);
  // An answer that calls it a total says enough.
  assert.deepEqual(await placed(order, 1042, { key: 'total' }), ['computed', texts.en.card.computed]);
  // A key that is a text stays here, as in every list for the AI. Without a key there is only the table.
  assert.deepEqual(await placed(cellOf('seats', { email: 'ali@example.com' }, 'position'), 4, { key: 'position' }), ['computed', 'This may be computed, such as a count. It is also the position of seats ….']);
  assert.deepEqual(await placed(cellOf('seats', null, 'position'), 4, { key: 'position' }), ['computed', 'This may be computed, such as a count. It is also the position of seats.']);
});

test('a number that must not be shown is not told by the id with the same number either', async () => {
  const store = story().send('new', 'POST /api/orders').read('new', cellOf('orders', { id: '1042' }, 'id'), 1042).read('new', cellOf('orders', { id: '1042' }, 'total'), 3);
  const card = await cardOf(store, '1042', { ids: ['new'], evidence: [inAnswer('new', 'pin')] });
  assert.equal(card.text, '•••');
  assert.equal(card.source.place, undefined);
  assert.deepEqual(viewOf(card).lines.map(({ text }) => text).filter((text) => text.includes('1042')), []);
});

test('missing: the rows that were read, without their texts in what goes to the AI', async () => {
  const card = await cardOf(shop(), '99', { ids: ['list'], lang: 'tr' });
  assert.equal(card.source.kind, 'missing');
  withoutHistory(card);
  assert.equal(viewOf(card, 'tr').list.rows.length, 3);
  assert.match(viewOf(card, 'tr').list.rows[1].text, /name = Secret plan/);
  assert.equal(card.prompt, `Ekrandaki değer: 99 (sayfa /profile)
Kaynak: Bu değeri sayfanın okuduklarında bulamadım.
Okundu: GET /api/items, app/api/items/route.ts:7
Okunan satırlar:
  items, id = 1: id = 1, name = …, price = 30, sold = false, added_on = 2026-12-27
  items, id = 2: id = 2, name = …, price = 30, sold = false, added_on = 2026-12-27
  items, id = 3: id = 3, name = …, price = 12.5, sold = false, added_on = 2026-12-27
Görev: Sebebi koddan bul, sonra düzelt. İlgisiz koda dokunma.`);
});

// ---- The line that read the value

test('every line with which the request read the value is named, on the card and in the text for the AI. No line that read something else', async () => {
  const store = story().send('page', 'GET /profile').read('page', user('name'), 'Ada', { site: 'app/layout.tsx:8' }).read('page', coins, 20, { site: 'app/layout.tsx:9' })
    .read('page', coins, 20, { site: 'app/layout.tsx:9' }).read('page', coins, 20, { site: 'app/profile/page.tsx:14' }).read('page', coins, 20).read('page', cellOf('users', { id: 'u2' }, 'coins'), 20, { site: 'app/other.tsx:1' })
    .read('page', coins, 35, { site: 'app/profile/page.tsx:22' }).send('cart', 'GET /api/cart').read('cart', coins, 20, { site: 'app/api/cart/route.ts:5' });
  const both = 'GET /profile, app/layout.tsx:9, app/profile/page.tsx:14', evidence = [inAnswer('page', 'coins', { id: 'u1' })];
  const card = await cardOf(store, '20', { ids: ['page', 'cart'], evidence }), tr = await cardOf(store, '20', { ids: ['page', 'cart'], evidence, lang: 'tr' });
  assert.equal(card.read.requestId, 'page');
  assert.match(lineOf(viewOf(card), 'Read'), new RegExp(`^\\d+ s ago, ${both.replace(/[/.]/g, '\\$&')}$`));
  assert.ok(card.prompt.includes(`(strong match)\nRead: ${both}\nHistory: `), card.prompt);
  assert.ok(tr.prompt.includes(`(güçlü eşleşme)\nOkundu: ${both}\nGeçmiş: `), tr.prompt);
});

test('the line that read the value is not known, or its file was saved again, or the value came back from a write', async (t) => {
  const unknown = await cardOf(story().send('me', 'GET /api/me').read('me', coins, 20), '20', { ids: ['me'] });
  assert.ok(unknown.prompt.includes('\nRead: GET /api/me\n'), unknown.prompt);
  const written = await cardOf(story().send('save', 'PUT /api/items/1').write('save', itemName, 'Cup', { at: 5, site: PLACE }).read('save', itemName, 'Cup', { at: 5, fromWrite: true, site: PLACE }), 'Cup', { ids: ['save'] });
  assert.doesNotMatch(written.prompt, /^Read: /m);
  assert.ok(written.prompt.includes(`Cup  PUT /api/items/1  ${PLACE}`), written.prompt);

  const folder = await mkdtemp(path.join(os.tmpdir(), 'but-why-card-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  for (const [name, seconds] of [['new.ts', 100], ['old.ts', 1]]) {
    await writeFile(path.join(folder, name), '');
    await utimes(path.join(folder, name), seconds, seconds);
  }
  const store = story().send('me', 'GET /api/me', { at: 50_000 }).read('me', coins, 20, { site: 'new.ts:3' }).read('me', coins, 20, { site: 'old.ts:4' });
  const { prompt } = await ask({ ...sourcesOf(store, '20'), root: () => folder }, 'card', { requestIds: ['me'], shown: shownAs('20'), label: null, page: '/', lang: 'en' });
  assert.ok(prompt.includes('\nRead: GET /api/me, new.ts:3 (the file has changed since then), old.ts:4\n'), prompt);
});

test('no single source: the text for the AI names every request and line that read the rows, once', async () => {
  const store = story().send('list', 'GET /api/items').send('one', 'GET /api/items/9');
  for (const id of ['1', '2']) store.read('list', item('name', id), 'Cup', { site: 'app/api/items/route.ts:6' }).read('list', item('price', id), 30, { site: 'app/api/items/route.ts:6' });
  store.read('one', item('price', '9'), 12, { site: 'app/api/items/[id]/route.ts:4' });
  const places = ['Read: GET /api/items/9, app/api/items/[id]/route.ts:4', 'Read: GET /api/items, app/api/items/route.ts:6'];
  const missing = await cardOf(store, '99', { ids: ['list', 'one'] }), candidates = await cardOf(store, '30', { ids: ['list', 'one'] });
  assert.deepEqual([missing.source.kind, candidates.source.kind], ['missing', 'candidates']);
  assert.ok(missing.prompt.includes(`what the page read.\n${places.join('\n')}\nRows that were read:\n`), missing.prompt);
  assert.ok(candidates.prompt.includes(`this value.\n${places[1]}\nRows that were read:\n`), candidates.prompt);
});

test('missing, and nothing that is watched has asked the database yet: that is what the card says, by name', async () => {
  const store = Object.assign(story().send('page', 'GET /'), { queried: () => false });
  for (const [lang, name, sentence, text] of [
    ['en', 'Source', 'I have not seen this app use a database library that I watch yet: pg, postgres.js, mysql2, better-sqlite3, Drizzle on one of these, Prisma on Postgres, MongoDB with its driver or Mongoose, or supabase-js in the browser.', `Value on screen: 90 (page /profile, next to "Coins")
Source: I have not seen this app use a database library that I watch yet: pg, postgres.js, mysql2, better-sqlite3, Drizzle on one of these, Prisma on Postgres, MongoDB with its driver or Mongoose, or supabase-js in the browser.
Task: Find the cause in the code, then fix it. Do not touch unrelated code.`],
    ['tr', 'Kaynak', "Bu uygulamanın izlediğim bir veritabanı kütüphanesini kullandığını henüz görmedim: pg, postgres.js, mysql2, better-sqlite3, bunlardan biriyle Drizzle, Postgres'te Prisma, sürücüsüyle ya da Mongoose ile MongoDB, tarayıcıda supabase-js.", `Ekrandaki değer: 90 (sayfa /profile, "Coins" yazısının yanında)
Kaynak: Bu uygulamanın izlediğim bir veritabanı kütüphanesini kullandığını henüz görmedim: pg, postgres.js, mysql2, better-sqlite3, bunlardan biriyle Drizzle, Postgres'te Prisma, sürücüsüyle ya da Mongoose ile MongoDB, tarayıcıda supabase-js.
Görev: Sebebi koddan bul, sonra düzelt. İlgisiz koda dokunma.`],
  ]) {
    const card = await cardOf(store, '90', { ids: ['page'], evidence: [inAnswer('page', 'coins')], label: 'Coins', lang });
    assert.deepEqual(viewOf(card, lang), { title: texts[lang].card.title('90'), lines: [{ name, text: sentence }], list: null, notes: [], causes: [] });
    assert.equal(card.prompt, text);
  }
});

test('missing: a list that was cut, at most 20 rows', async () => {
  const store = story().send('list', 'GET /api/items', { truncated: true });
  for (let id = 1; id <= 60; id++) store.read('list', item('price', String(id)), 1000 + id, { at: 10 });
  const card = await cardOf(store, '99', { ids: ['list'] });
  assert.equal(card.readRows.length, 20);
  assert.deepEqual(viewOf(card).notes, ['I could only look at the first 200 rows of the list.']);
  assert.ok(card.prompt.includes('\nI could only look at the first 200 rows of the list.\n'));
});

test('a row that is not known: no history, no diagnosis', async () => {
  const unknown = (column) => cellOf('items', null, column);
  const store = story().send('list', 'GET /api/items').read('list', unknown('name'), 'Cup', { at: 5 }).read('list', unknown('price'), 30, { at: 5 })
    .read('list', unknown('name'), 'Plate', { at: 5 }).read('list', unknown('price'), 12, { at: 5 });
  const card = await cardOf(store, 'Cup', { ids: ['list'], now: 'Glass' });
  withoutHistory(card);
  assert.deepEqual(viewOf(card).lines.map(({ name, text }) => `${name}: ${text}`), ['Source: items table, row not known, name column (weak match)', 'Read: 5 s ago, GET /api/items']);
  const missing = await cardOf(store, '99', { ids: ['list'] });
  assert.deepEqual(viewOf(missing).list.rows.map(({ text }) => text), ['items, row not known: name = Cup, price = 30', 'items, row not known: name = Plate, price = 12']);
});

// ---- X-ray

test('xray: the same order, and stale without asking the database', async () => {
  const store = saved().send('sum', 'GET /api/total').read('sum', item('price'), 30).read('sum', item('stock'), 12);
  const sources = { ...sourcesOf(store), readNow: () => assert.fail('it asked the database') };
  const items = [shownAs('nothing'), shownAs('Old mug'), shownAs('412', { evidence: [inAnswer('sum', 'total')] }), shownAs('30', { evidence: [inAnswer('sum', 'price', { id: '1' })] }), shownAs('12')];
  assert.deepEqual(await ask(sources, 'xray', { requestIds: ['open', 'save', 'sum'], items }),
    [{ kind: 'missing', stale: false }, { kind: 'weak', stale: true }, { kind: 'computed', stale: false }, { kind: 'strong', stale: false }, { kind: 'weak', stale: false }]);
});

test('xray: a long list looks up every different text once', async () => {
  const store = story().send('list', 'GET /api/items');
  for (let id = 1; id <= 200; id++) store.read('list', item('price', String(id)), id % 2 ? 30 : 45, { at: 10 });
  const asked = [], { find } = store;
  store.find = (text, ...rest) => { asked.push(text); return find(text, ...rest); };
  const items = Array.from({ length: 200 }, (_, i) => shownAs(i % 2 ? '45' : '30', { evidence: i < 2 ? [inAnswer('list', 'price', { id: String(i + 1) })] : [] }));
  const marks = await ask(sourcesOf(store), 'xray', { requestIds: ['list'], items });
  assert.deepEqual(asked, ['30', '45']);
  assert.deepEqual([marks.length, marks.slice(0, 4).map(({ kind }) => kind)], [200, ['strong', 'strong', 'candidates', 'candidates']], 'other evidence, another answer');
});

// ---- The last action

const FAILED = 'null value in column "name" of relation "items" violates not-null constraint';
const PLACE = 'app/api/items/route.ts:14';
const CLICK = { t: 'initiator', tab: 'tab', requestId: 'save', clickId: 'c1', label: 'Save' };
const save = (options) => story().send('save', 'POST /api/items', { tab: null, ...options });

/** The page reports who started its requests, then asks for the last action. */
async function lastOf(store, { events = [CLICK], lang = 'en', page = '/items' } = {}) {
  const sources = sourcesOf(store);
  assert.equal(await ask(sources, 'page', events), null);
  return ask(sources, 'last', { tab: 'tab', page, lang });
}

const endings = [
  ['500, no write seen', '500, yazma görülmedi', () => save({ status: 500 })],
  ['500, no write seen', '500, yazma görülmedi', () => save({ status: 500 }).fail('save', '23502', FAILED)],
  ['200, 1 write seen', '200, 1 yazma görüldü', () => save().write('save', itemName, 'Cup')],
  ['200, 2 writes seen', '200, 2 yazma görüldü', () => save().write('save', itemName, 'Cup').change('save', 'stats', null)],
  ['200, 0 rows changed', '200, 0 satır değişti', () => save().change('save', 'items', 0)],
  ['200, 0 rows changed', '200, 0 satır değişti', () => save().change('save', 'items', 0).fail('save', 'P2025', 'No record was found for an update.')],
  ['400, write rolled back', '400, yazma geri alındı', () => save({ status: 400 }).rollBack('save', PLACE)],
  ['200, write failed', '200, yazma hata verdi', () => save().fail('save', '23502', FAILED)],
  ['still running', 'sürüyor', () => save({ status: null })],
];
for (const [en, tr, store] of endings) test(`last action: ${en}`, async () => {
  assert.equal((await lastOf(store())).line, `"Save", POST /api/items, ${en}`);
  assert.equal((await lastOf(store(), { lang: 'tr' })).line, `"Save", POST /api/items, ${tr}`);
});

test('last action: without a click no button and no diagnosis', async () => {
  const action = await lastOf(save({ status: 500 }), { events: [{ ...CLICK, clickId: null }] });
  assert.deepEqual([action.line, action.diagnosis, action.request.label], ['POST /api/items, 500, no write seen', null, null]);
});

test('last action: of two requests the one the diagnosis is about, else the one that wrote, else the newest', async () => {
  const events = [CLICK, { ...CLICK, requestId: 'stats' }];
  const both = (options) => save(options).send('stats', 'POST /api/stats', { tab: null });
  const line = async (store) => (await lastOf(store, { events })).line;
  assert.equal(await line(both({ status: 500 })), '"Save", POST /api/items, 500, no write seen');
  assert.equal(await line(both().write('save', itemName, 'Cup')), '"Save", POST /api/items, 200, 1 write seen');
  assert.equal(await line(both()), '"Save", POST /api/stats, 200, no write seen');
});

test('last action: requests of the framework and of other tabs do not count', async () => {
  const frames = (store) => store.send('frames', 'POST /__nextjs_original-stack-frames', { tab: null });      // the page never reports it
  const store = frames(save().write('save', itemName, 'Cup')).send('other', 'POST /api/other', { tab: 'other', click: 'c9' });
  assert.equal((await lastOf(store)).line, '"Save", POST /api/items, 200, 1 write seen');
  assert.equal(await lastOf(frames(story()), { events: [] }), null);
});

test('last action: a retry without a click that saved takes the diagnosis back', async () => {
  const store = save({ status: 500 }).send('retry', 'POST /api/items', { tab: null }).write('retry', itemName, 'Cup');
  assert.equal((await lastOf(store)).diagnosis.kind, 'not-saved', 'nobody said yet that the retry came from this tab');
  assert.equal((await lastOf(store, { events: [{ ...CLICK, requestId: 'retry', clickId: null, label: null }] })).diagnosis, null);
});

test('last action that worked: the tables and the lines that it wrote, on the card and in the text for the AI', async () => {
  const store = save().write('save', itemName, 'Cup', { site: PLACE }).write('save', item('price'), 30, { site: PLACE }).change('save', 'stats', null, { site: 'lib/stats.ts:7' })
    .change('save', null, null, { site: 'lib/raw.ts:3' }).write('save', cellOf('users', { id: 'u1' }, 'coins'), 5);
  const en = await lastOf(store), tr = await lastOf(store, { lang: 'tr' });
  assert.equal(en.prompt, `Last action: "Save", POST /api/items, 200 (page /items)
Result: 5 writes seen.
Wrote to: items table, ${PLACE}
Wrote to: stats table, lib/stats.ts:7
Wrote to: unknown table, lib/raw.ts:3
Wrote to: users table
Task: Find the cause in the code, then fix it. Do not touch unrelated code.`);
  assert.match(tr.prompt, /^Yazdığı yer: items tablosu, app\/api\/items\/route\.ts:14\nYazdığı yer: stats tablosu, lib\/stats\.ts:7\nYazdığı yer: bilinmeyen tablo, lib\/raw\.ts:3\nYazdığı yer: users tablosu$/m);
  assert.deepEqual(actionView(en, 'en').lines, [`items table, ${PLACE}`, 'stats table, lib/stats.ts:7', 'unknown table, lib/raw.ts:3', 'users table'].map((text) => ({ name: 'Wrote to', text })));
  assert.deepEqual(actionView(tr, 'tr').lines.map(({ name }) => name), Array(4).fill('Yazdığı yer'));
});

test('last action: the text for the AI', async () => {
  const store = save({ status: 500 }).fail('save', '23502', FAILED, { site: PLACE });
  assert.equal((await lastOf(store, { lang: 'tr', page: '/items?q=x' })).prompt, `Son işlem: "Save", POST /api/items, 500 (sayfa /items)
Kayıt olmadı: istek 500 döndü, yazma görmedim.
Veritabanı hatası: null value in column "name" of relation "items" violates not-null constraint (app/api/items/route.ts:14)
Görev: Önce bu sebebi koddan doğrula, sonra düzelt. İlgisiz koda dokunma.`);
  const action = await lastOf(store);
  assert.equal(action.prompt, `Last action: "Save", POST /api/items, 500 (page /items)
Not saved: the request returned 500, I saw no write.
Database error: null value in column "name" of relation "items" violates not-null constraint (app/api/items/route.ts:14)
Task: First confirm this cause in the code, then fix it. Do not touch unrelated code.`);
  assert.deepEqual(actionView(action, 'en'), { title: '"Save", POST /api/items, 500, no write seen', lines: [], list: null, notes: [],
    causes: [{ title: 'Not saved: the request returned 500, I saw no write.', text: [`Database error: ${FAILED} (${PLACE})`] }] });
});

const reasons = [
  ['the request returned 500, I saw no write.', 'istek 500 döndü, yazma görmedim.', () => save({ status: 500 })],
  [`the write at ${PLACE} changed 0 rows.`, `yazma 0 satır değiştirdi (${PLACE}).`, () => save().change('save', 'items', 0, { site: PLACE })],
  [`the request returned 400 and its write was rolled back (${PLACE}).`, `istek 400 döndü, yazma geri alındı (${PLACE}).`, () => save({ status: 400 }).rollBack('save', PLACE)],
  ['the request returned 200 but its write failed.', 'istek 200 döndü ama yazma hata verdi.', () => save().fail('save', '23502', FAILED)],
];
for (const [en, tr, store] of reasons) test(`not saved: ${en}`, async () => {
  assert.equal((await lastOf(store())).prompt.split('\n')[1], `Not saved: ${en}`);
  assert.equal((await lastOf(store(), { lang: 'tr' })).prompt.split('\n')[1], `Kayıt olmadı: ${tr}`);
});

test('a long error of several lines becomes one short line, of Prisma the last one', async () => {
  const messageOf = async (code, message) => {
    const { prompt, request } = await lastOf(save({ status: 500 }).fail('save', code, message));
    assert.equal(prompt.split('\n').length, 4);
    assert.ok(prompt.includes(request.errors[0].message));
    return request.errors[0].message;
  };
  const long = await messageOf('42601', `syntax error at or near "FORM"\n  ${'x '.repeat(400)}`);
  assert.equal([...long].length, 200);
  assert.match(long, /^syntax error at or near "FORM" x x .*…$/);
  assert.equal(await messageOf('P2003', '\nInvalid `prisma.item.create()` invocation in\nC:\\app\\route.ts:14:21\n\n  data: { name: "Ayşe" }\n\nForeign key constraint violated: `items_owner_fkey`\n'),
    'Foreign key constraint violated: `items_owner_fkey`');
  assert.equal(await messageOf(null, '\n\x1b[31mInvalid `prisma.item.create()` invocation\x1b[39m:\n\n{ data: { name: "Ayşe" } }\n\nArgument `price` is missing.'), 'Argument `price` is missing.');
});

// ---- Secrets

test('the value of a secret column never leaves the collector', async () => {
  const token = user('api_token'), secret = 'sk-live-4f9a8b7c', next = 'sk-live-00000000';
  const store = story().send('me', `GET /api/me/${secret}`).read('me', token, secret).read('me', coins, 20)
    .send('save', 'POST /api/token', { click: 'c1', label: 'Save' }).read('save', token, secret).write('save', token, next).fail('save', 'XX000', `could not send ${secret}`);
  const evidence = [inAnswer('me', 'api_token', { id: 'u1' })];
  for (const lang of ['en', 'tr']) {
    const card = await cardOf(store, secret, { ids: ['me', 'save'], evidence, now: next, lang });
    assert.deepEqual([card.source.kind, card.text, card.read.value, card.later[0].value, card.now], ['strong', '•••', '•••', '•••', { stored: '•••' }]);
    assert.equal(card.diagnoses[0].kind, 'stale', 'that it changed is not a secret');
    assert.doesNotMatch(JSON.stringify([card, cardView(card, lang)]), /sk-live/);
    const computed = await cardOf(store, '412', { ids: ['me'], evidence: [inAnswer('me', 'total')], lang });
    assert.ok(viewOf(computed, lang).list.rows[0].text.includes('api_token = •••'));
    assert.doesNotMatch(JSON.stringify(computed), /sk-live/);
  }
});

test('a secret is hidden on screen too when no source could be picked', async () => {
  const store = story().send('list', 'GET /api/users', { truncated: true });
  for (let id = 1; id <= 60; id++) store.read('list', cellOf('users', { id: String(id) }, 'pin'), String(1000 + id), { at: 10 });
  const card = await cardOf(store, '1055', { ids: ['list'] });
  assert.deepEqual([card.source.kind, card.text], ['missing', '•••']);
  assert.doesNotMatch(JSON.stringify(card), /\b10[0-6]\d\b/);
});

test('a column that is secret only by its name in the code, and a secret in the key of a row', async () => {
  const store = story().send('me', 'GET /api/me').read('me', user('pw'), 'hunter2222', { codeName: 'password' })
    .read('me', cellOf('sessions', { sid: 'abcdefgh1234' }, 'visits'), 7, { keyNames: { sid: 'sessionToken' } });
  assert.doesNotMatch(JSON.stringify(await cardOf(store, 'hunter2222', { ids: ['me'] })), /hunter/);
  const card = await cardOf(store, '7', { ids: ['me'] });
  assert.equal(lineOf(viewOf(card), 'Source'), 'sessions table, sid = •••, visits column (weak match)');
  assert.doesNotMatch(JSON.stringify(card), /abcdefgh/);
});

// ---- Files that changed after the event

test('a file that was saved again is marked, in the project of the request', async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'but-why-card-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  for (const [file, seconds] of [['app/api/buy/route.ts', 100], ['app/api/daily/route.ts', 1]]) {
    await mkdir(path.join(folder, path.dirname(file)), { recursive: true });
    await writeFile(path.join(folder, file), '');
    await utimes(path.join(folder, file), seconds, seconds);
  }
  // The requests ran at 50 s: the buy route was saved after that, the daily route before.
  const store = story().send('buy', 'POST /api/buy', { at: 50_000 }).send('daily', 'POST /api/daily').read('buy', coins, 50, { site: 'app/api/buy/route.ts:24' })
    .write('daily', coins, 150, { site: 'app/api/daily/route.ts:18' }).write('buy', coins, 20, { site: 'app/api/buy/route.ts:31' }).send('again', 'GET /api/me').read('again', coins, 20);
  const runs = new Set();
  const card = (root, lang, from = store) => ask({ ...sourcesOf(from, '20'), folder: root, root(run) { runs.add(run); return this.folder; } }, 'card',
    { requestIds: ['again'], shown: shownAs('20', { evidence: COINS.evidence }), label: null, page: '/', lang });

  const { prompt } = await card(folder, 'tr');
  assert.match(prompt, /app\/api\/buy\/route\.ts:31 \(dosya o zamandan beri değişti\)/);
  assert.match(prompt, /app\/api\/daily\/route\.ts:18$/m);
  assert.match(lineOf(viewOf(await card(folder, 'en')), 'Written'), /app\/api\/buy\/route\.ts:31 \(the file has changed since then\)$/);
  assert.deepEqual([...runs], ['run']);
  const nobodyWrote = story().send('me', 'GET /api/me', { at: 50_000 }).read('me', coins, 50, { site: 'app/api/buy/route.ts:24' }).send('again', 'GET /api/me').read('again', coins, 20);
  assert.match((await card(folder, 'en', nobodyWrote)).prompt, /^ {2}50 {2}read with GET \/api\/me {2}app\/api\/buy\/route\.ts:24 \(the file has changed since then\)$/m, 'the line that had read the value before');
  store.read('again', user('api_token'), 'route.ts');
  assert.match((await card(folder, 'en')).prompt, /app\/api\/buy\/route\.ts:31 \(the file has changed since then\)/, 'a secret that is called like a file');
  const both = story().send('pay', 'POST /api/pay', { at: 50_000, click: 'c1', label: 'Pay' }).change('pay', 'orders', 1, { site: 'app/api/daily/route.ts:18' })
    .send('track', 'POST /api/track', { click: 'c1', label: 'Pay' }).change('track', 'logs', 1, { site: 'app/api/buy/route.ts:24' });
  const last = await ask({ ...sourcesOf(both), root: () => folder }, 'last', { tab: 'tab', page: '/', lang: 'en' });
  assert.deepEqual(actionView(last, 'en').lines.map(({ text }) => text).filter((text) => text.includes('table')), ['orders table, app/api/daily/route.ts:18', 'logs table, app/api/buy/route.ts:24 (the file has changed since then)'], 'also of the second request of a click');
  for (const nowhere of [null, path.join(folder, 'missing')]) assert.doesNotMatch((await card(nowhere, 'en')).prompt, /has changed/);
});

// ---- The rest

test('a question the collector does not know, or one without its parts', async () => {
  const sources = sourcesOf(buyAndDaily());
  await assert.rejects(answerPage(sources, 'nothing', {}), /Unknown request: nothing/);
  assert.equal((await ask(sources, 'card', null)).source.kind, 'missing');
  assert.deepEqual(await ask(sources, 'xray', {}), []);
  assert.equal(await ask(sources, 'last', {}), null);
});

test('the page can only say who started a request', async () => {
  const store = save(), events = [];
  store.add = async (added) => { events.push(...added); };
  await lastOf(store, { events: [{ t: 'response', id: 'save', status: 500, at: 1 }, null, { t: 'initiator', requestId: 7, tab: 'tab' }, { ...CLICK, extra: 1, label: 'x'.repeat(90) }] });
  assert.deepEqual(events, [{ ...CLICK, label: 'x'.repeat(40) }]);
});

test('no text claims to be certain', () => {
  const found = [];
  const walk = (part) => {
    if (typeof part === 'string') found.push(part);
    else if (typeof part === 'function') found.push(part('x', 2, 'x', 'x'), part('x', null, 'x', null));
    else for (const inner of Object.values(part)) walk(inner);
  };
  walk(texts);
  assert.ok(found.length > 200);
  for (const text of found) assert.doesNotMatch(String(text), /kesin|certain/i);
});

// ---- What the code says about a value that may be in the database

const inCode = (exact) => ({ how: 'constant', exact, isNumber: true, site: { file: 'app.py', line: 3 }, form: null, shownAt: null, givenBy: null, name: null, written: '4', others: [], more: 0, count: null });
/** The card of a value that no row of this page holds for sure. */
const codeOf = async (source, found, request = {}) => {
  const store = story().send('page', 'GET /orders', request).read('page', item('name'), 'Bowl');
  const question = { requestIds: ['page'], incomplete: false, late: false, older: false, shown: shownAs('4'), label: null, page: '/orders', lang: 'en', inCode: found };
  return (await cardFor(sourcesOf(store), source, question)).inCode;
};

test('with a row that is known by its key, only the very place in the code counts', async () => {
  const place = { requestId: 'page', site: null, at: 1, cell: item('id', '4'), codeName: 'id', keyNames: {}, value: 4, stored: '4', fromWrite: false };
  for (const source of [{ kind: 'missing', place }, { kind: 'computed', requestId: 'page', key: 'no', place }]) {
    assert.equal(await codeOf(source, inCode(false)), null, source.kind);
    assert.deepEqual(await codeOf(source, inCode(true)), inCode(true), source.kind);
  }
  assert.deepEqual(await codeOf({ kind: 'missing' }, inCode(false)), inCode(false));
});

test('when the page read values of which nobody knows the column, only the very place in the code counts', async () => {
  assert.equal(await codeOf({ kind: 'missing' }, inCode(false), { blind: true }), null);
  assert.deepEqual(await codeOf({ kind: 'missing' }, inCode(true), { blind: true }), inCode(true));
});

test('the line that shows the value counts also then, and with a known row a constant whose line of showing is known', async () => {
  const place = { requestId: 'page', site: null, at: 1, cell: item('id', '4'), codeName: 'id', keyNames: {}, value: 4, stored: '4', fromWrite: false };
  const shownAt = { file: 'App.tsx', line: 18 };
  const computed = { ...inCode(false), how: 'computed', site: null, shownAt, written: '{products.length}', count: 0 }, constant = { ...inCode(false), shownAt };
  for (const source of [{ kind: 'missing', place }, { kind: 'computed', requestId: 'page', key: 'no', place }]) {
    assert.deepEqual(await codeOf(source, computed), computed, source.kind);
    assert.deepEqual(await codeOf(source, constant), constant, source.kind);
  }
  assert.deepEqual(await codeOf({ kind: 'missing' }, computed, { blind: true }), computed);
  assert.equal(await codeOf({ kind: 'missing' }, constant, { blind: true }), null);
});

test('with a known row the card of a computed value says whose key it also is, and where it is shown', async () => {
  const place = { requestId: 'page', site: null, at: 1, cell: item('id', '4'), codeName: 'id', keyNames: {}, value: 4, stored: '4', fromWrite: false };
  const found = { ...inCode(false), how: 'computed', site: null, shownAt: { file: 'App.tsx', line: 18 }, written: '{products.length}', count: 0 };
  const store = story().send('page', 'GET /orders').read('page', item('name'), 'Bowl');
  const question = { requestIds: ['page'], incomplete: false, late: false, older: false, shown: shownAs('4'), label: null, page: '/orders', lang: 'en', inCode: found };
  const card = await cardFor(sourcesOf(store), { kind: 'missing', place }, question);
  const t = texts.en.card, { lines } = viewOf(card);
  assert.deepEqual(lines.slice(0, 2), [{ name: t.source, text: t.countOr('items 4', 'id') }, { name: t.shownBy, text: 'App.tsx:18' }]);
  assert.ok(card.prompt.includes(`${t.source}: ${t.countOr('items 4', 'id')}`) && card.prompt.includes('App.tsx:18'), card.prompt);
});

test('the text for an AI gives a file of Python the same path where it says what had been read', async () => {
  const store = story().send('first', 'POST /api/first').write('first', coins, 20).send('me', 'GET /api/me').read('me', coins, 20)
    .send('save', 'PUT /api/me').read('save', coins, 20, { site: 'shop/shop_sqlite3.py:24' }).send('daily', 'POST /api/daily').write('daily', coins, 150)
    .write('save', coins, 20, { site: 'shop/shop_sqlite3.py:31' });
  const { prompt } = await cardOf(store, '20', { ids: ['me', 'save'], evidence: [inAnswer('me', 'coins', { id: 'u1' })] });
  assert.match(prompt, /shop\/shop_sqlite3\.py:31 {2}\(had read 20: shop\/shop_sqlite3\.py:24\)$/m);
});
