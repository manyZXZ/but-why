import test from 'node:test';
import assert from 'node:assert/strict';
import { cardFor } from '../dist/collector/card.js';
import { cardView } from '../dist/shared/sentences.js';
import { cellOf, shownAs, sourcesOf, story } from './support/history.mjs';

const coins = cellOf('users', { id: 'u1' }, 'coins');
const itemName = cellOf('items', { id: '1' }, 'name');

/** The card for the read of `cell` by `by`. */
function cardOf(store, { text, cell, by, kind = 'strong', confirmed = kind === 'strong', now = null, root = null, page = '/profile', label = null, lang = 'en', ids, ...shown }) {
  const read = store.reads([by]).filter((one) => one.cell === cell).at(-1);
  return cardFor(sourcesOf(store, now, root), { kind, read, confirmed }, { requestIds: ids ?? [by], shown: shownAs(text, shown), label, page, lang });
}

const buyAndDaily = ({ buy = 'Buy', daily = 'Daily reward', overwritten = 150, how = 'literal' } = {}) => story()
  .send('me', 'GET /api/me').read('me', coins, 50, { site: 'app/api/me/route.ts:6' })
  .send('buy', 'POST /api/buy', { click: 'c1', label: buy }).send('daily', 'POST /api/daily', { click: 'c2', label: daily })
  .read('buy', coins, 50, { site: 'app/api/buy/route.ts:24' })
  .read('daily', coins, 50, { site: 'app/api/daily/route.ts:12' })
  .write('daily', coins, overwritten, { site: 'app/api/daily/route.ts:18', how })
  .write('buy', coins, 20, { site: 'app/api/buy/route.ts:31' })
  .send('again', 'GET /api/me').read('again', coins, 20, { site: 'app/api/me/route.ts:6' });

test('the text for the AI, Turkish', async () => {
  const card = await cardOf(buyAndDaily(), { text: '20', cell: coins, by: 'again', now: 20, page: '/profile?tab=1', label: 'Paran', lang: 'tr' });
  assert.equal(card.prompt, `Ekrandaki değer: 20 (sayfa /profile, "Paran" yazısının yanında)
Kaynak: users.coins, id = u1 (güçlü eşleşme)
Geçmiş, yeniden eskiye:
  20   POST /api/buy    app/api/buy/route.ts:31    (50 okumuştu: route.ts:24)
  150  POST /api/daily  app/api/daily/route.ts:18
Olası sebep: kayıp yazma. /api/daily 150 yazdı, /api/buy bunu görmeden üstüne yazdı.
Görev: Önce bu sebebi koddan doğrula, sonra düzelt. İlgisiz koda dokunma.`);
});

test('the text for the AI, English', async () => {
  const card = await cardOf(buyAndDaily(), { text: '20', cell: coins, by: 'again', now: 20, label: 'Coins' });
  assert.equal(card.prompt, `Value on screen: 20 (page /profile, next to "Coins")
Source: users.coins, id = u1 (strong match)
History, newest first:
  20   POST /api/buy    app/api/buy/route.ts:31    (had read 50: route.ts:24)
  150  POST /api/daily  app/api/daily/route.ts:18
Likely cause: lost write. /api/buy overwrote the 150 written by /api/daily without seeing it.
Task: First confirm this cause in the code, then fix it. Do not touch unrelated code.`);
});

test('the card of a lost write, as in the design', async () => {
  const card = await cardOf(buyAndDaily({ buy: 'Satın al', daily: 'Günlük ödül' }), { text: '20', cell: coins, by: 'again', now: 20, lang: 'tr' });
  const view = cardView(JSON.parse(JSON.stringify(card)), 'tr', card.read.at + 5000);
  assert.deepEqual(view, {
    title: 'Neden 20?',
    lines: [
      { name: 'Kaynak', text: 'users tablosu, id = u1, coins sütunu (güçlü eşleşme)' },
      { name: 'Okundu', text: '5 sn önce, GET /api/me' },
      { name: 'Yazan', text: '5 sn önce, "Satın al", app/api/buy/route.ts:31' },
      { name: 'Önceki', text: '150, "Günlük ödül", app/api/daily/route.ts:18' },
    ],
    list: null, notes: [],
    causes: [{ title: 'Olası sebep: kayıp yazma', text: ['"Satın al" 50 okudu, araya "Günlük ödül" girip 150 yazdı.', '"Satın al" bunu görmeden 20 yazdı.'] }],
  });
});

const savedAfterwards = (writer = {}) => story()
  .send('open', 'GET /items/1').read('open', itemName, 'Old mug', { site: 'app/items/[id]/page.tsx:12' })
  .send('save', 'POST /api/items/1', { click: 'c1', label: 'Save' })
  .write('save', itemName, 'New mug', { site: 'app/api/items/[id]/route.ts:14', ...writer });

test('the text for the AI about a stale screen', async () => {
  const ask = { text: 'Old mug', cell: itemName, by: 'open', kind: 'weak', now: 'New mug', page: '/items/1' };
  const en = await cardOf(savedAfterwards(), ask), tr = await cardOf(savedAfterwards(), { ...ask, lang: 'tr' });
  assert.equal(en.prompt, `Value on screen: Old mug (page /items/1)
Source: items.name, id = 1 (weak match)
History, newest first:
  New mug  POST /api/items/1  app/api/items/[id]/route.ts:14
  Old mug  I did not see who wrote it
Likely cause: stale screen. The page read this value with GET /items/1. POST /api/items/1 then wrote: New mug. The screen still shows the old value.
Task: First confirm this cause in the code, then fix it. Do not touch unrelated code.`);
  assert.match(tr.prompt, /^Olası sebep: ekran eski\. Sayfa bu değeri GET \/items\/1 ile okudu\. Sonra POST \/api\/items\/1 şunu yazdı: New mug\. Ekranda hâlâ eskisi duruyor\.$/m);
});
