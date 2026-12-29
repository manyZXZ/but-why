import assert from 'node:assert/strict';
import test from 'node:test';
import { cardView } from '../dist/shared/sentences.js';
import { shownAs } from './support/history.mjs';
import { inReact, world } from './support/world.mjs';

// A shop with one product. A purchase takes one from the stock and does not say what is left.
const TAKE = 'lib/stock.ts:17', SAVE = 'app/api/products/route.ts:9', JOB = 'jobs/refill.ts:4', LIST = 'app/api/products/route.ts:5';
const BUY = `"Buy now", ${TAKE}`, SAVED = `"Save", ${SAVE}`, NOBODY = 'I did not see who wrote it', LIVE = `read with GET /api/products/live, ${LIST}`, SEEN = `read with GET /api/products, ${LIST}`, UNSEEN = (value) => `Current value: ${value}. I did not see this change.`;
const shop = () => world({ products: { id: 'int4!', name: 'text', stock: 'int4' } });
const look = (w, id, stock, { line = LIST, ...more } = {}) => w.sql(id, line, 'SELECT id, name, stock FROM products ORDER BY id', [], { table: 'products', rows: [{ id: 4, name: 'Deck box', stock }], ...more });
const open = (w, id, stock, more) => look(w.request(id, 'GET /api/products'), id, stock, more).response(id);
const take = (w, id, more) => w.sql(id, TAKE, 'UPDATE products SET stock = stock - $1 WHERE id = $2', [1, 4], { rowCount: 1, ...more });
const buy = (w, id = 'buy', step = (w) => w) => step(take(w.request(id, 'POST /api/buy', { click: 'Buy now' }), id)).response(id);
const set = (w, id, stock, more) => w.sql(id, SAVE, 'UPDATE products SET stock = $1 WHERE id = $2', [stock, 4], { rowCount: 1, ...more });
const save = (w, id, stock) => set(w.request(id, 'PUT /api/products/4', { click: 'Save' }), id, stock).response(id);
const CLAMP = 'lib/stock.ts:21', clamp = (w, id = 'clamp') => w.request(id, 'POST /api/take', { click: 'Take' })
  .sql(id, CLAMP, 'UPDATE products SET stock = GREATEST(stock - $1, 0) WHERE id = $2', [1, 4], { rowCount: 1 }).response(id);
const job = (w, id = 'job') => w.request(id, 'POST /api/jobs/refill', { page: false }).sql(id, JOB, 'UPDATE products SET stock = stock + 10 WHERE stock < $1', [50], { rowCount: 1 }).response(id);

/** What the card says about the stock that this request has read, and the history in the text for the AI. `now`: as in the database, by default what the page shows. */
async function told(w, id, stock, now = stock) {
  const evidence = [inReact('stock', { id: 4, name: 'Deck box', stock }, { row: 'bound' })];
  const card = await w.card(shownAs(String(stock), { origin: 'state', evidence }), [id], now), { lines, notes } = cardView(card, 'en');
  const say = (name) => lines.filter((line) => line.name === name).map(({ text }) => text.replace(/(^|, )(?:just now|\d+ [^,]*? ago)(?:, |$)/, '$1').replace(/, $/, ''));
  const [written] = say('Written'), [before] = say('Before'), then = say('Then');
  const history = card.prompt.split('\n').filter((line) => line.startsWith('  ')).map((line) => line.trim().replace(/ {2,}/g, ' | '));
  return { written, ...(before && { before }), ...(then.length && { then }), ...(notes.length && { notes }), history };
}
const rows = { clamp: `value not seen | POST /api/take | ${CLAMP}`, buy: (value) => `${value} | POST /api/buy | ${TAKE}`, save: (value) => `${value} | PUT /api/products/4 | ${SAVE}`, nobody: (value) => `${value} | ${NOBODY}`, seen: (value) => `${value} | read with GET /api/products | ${LIST}`,
  live: (value) => `${value} | read with GET /api/products/live | ${LIST}` };

test('a purchase, the page shows what is left, then psql: the purchase did not write that, and it is named for what it left', async () => {
  const w = open(open(buy(open(shop(), 'first', 30)), 'second', 29), 'third', 99);
  assert.deepEqual(await told(w, 'third', 99), { written: 'not seen', before: `29, ${BUY}`, notes: [UNSEEN(99)], history: [rows.nobody(99), rows.buy(29)] });
  assert.deepEqual(await told(w, 'second', 29, 99), { written: BUY, before: `30, ${SEEN}`, notes: [UNSEEN(99)], history: [rows.buy(29), rows.seen(30)] }, 'the page that still shows 29');
});

test('nobody has looked between the purchase and psql: 30 less 1 is not 99, so the purchase did not leave that', async () => {
  const nothing = (value, ...history) => ({ written: 'not seen', notes: [UNSEEN(value)], history: [rows.nobody(value), ...history] });
  assert.deepEqual(await told(open(buy(open(shop(), 'first', 30)), 'second', 99), 'second', 99), nothing(99, rows.buy('value not seen')));
  assert.deepEqual(await told(open(buy(buy(open(shop(), 'first', 30), 'one'), 'two'), 'second', 99), 'second', 99), nothing(99, rows.buy('value not seen'), rows.buy('value not seen')), 'two purchases');
  assert.deepEqual(await told(open(buy(save(shop(), 'one', 30)), 'second', 99), 'second', 99), nothing(99, rows.buy('value not seen'), rows.save(30)), 'the app has written the 30');
  // Somebody set it to 80 before the purchase, or to 79 after it.
  assert.deepEqual(await told(open(buy(open(shop(), 'first', 30)), 'second', 79), 'second', 79), nothing(79, rows.buy('value not seen')));
});

test('what a sum must have left is known without a look: so is who wrote the value after some of them', async () => {
  const w = open(buy(buy(buy(open(shop(), 'first', 30), 'one'), 'two'), 'three'), 'last', 27);
  assert.deepEqual(await told(w, 'last', 27), { written: BUY, before: `value not seen, ${BUY}`, history: [rows.buy(27), rows.buy('value not seen'), rows.buy('value not seen')] });
  const many = open(Array.from({ length: 400 }).reduce((w, _, i) => buy(w, `buy${i}`), open(shop(), 'first', 1_000)), 'last', 600);
  assert.equal((await told(many, 'last', 600)).written, BUY, 'more than anybody follows');
});

test('a sum has to come out exactly, not only to the decimals that are shown', async () => {
  const site = 'app/api/items/route.ts:7', shopOf = (type) => {
    const prices = world({ items: { id: 'int4!', price: type } });
    const price = (id, value) => prices.request(id, 'GET /api/items').sql(id, site, 'SELECT id, price FROM items', [], { table: 'items', rows: [{ id: 1, price: value }] }).response(id);
    const raise = (id, by) => prices.request(id, 'POST /api/raise', { click: 'Raise' }).sql(id, 'raise.ts:3', 'UPDATE items SET price = price + $1 WHERE id = $2', [by, 1], { rowCount: 1 }).response(id);
    return { prices, price, raise };
  };
  /** The value before, the amounts, and what the page shows then: whether the card names the last of them, and with which value. */
  const said = async (type, before, amounts, value) => {
    const { prices, price, raise } = shopOf(type), evidence = [inReact('price', { id: 1, price: value }, { row: 'bound' })];
    price('first', before);
    amounts.forEach((by, i) => raise(`raise${i}`, by));
    price('last', value);
    const { writerSeen, writes } = await prices.card(shownAs(String(value), { origin: 'state', evidence }), ['last'], value);
    return [writerSeen, writes[0]?.value];
  };
  assert.deepEqual(await said('numeric', '19.99', ['0.01'], '20.00'), [true, '20.00']);
  assert.deepEqual(await said('numeric', '19.99', ['0.5'], '20.49'), [true, '20.49']);
  assert.deepEqual(await said('numeric', '19.99', ['0.5'], '20.00'), [false, undefined], 'psql has set it to 20');
  assert.deepEqual(await said('numeric', '20', [0.105], '20.11'), [false, undefined], 'this column does not round');
  assert.deepEqual(await said('float8', 4, [0.4], 4.4), [true, 4.4]);
  assert.deepEqual(await said('float8', 4, [0.4], 5), [false, undefined], 'psql has set it to 5');
  // JavaScript makes 0.30000000000000004 of these three.
  assert.deepEqual(await said('numeric', '0.3', ['-0.1', '-0.1', '-0.1'], '0'), [true, '0']);
  assert.deepEqual(await said('numeric', '0', Array(100).fill('0.1'), '10'), [true, '10']);
  assert.deepEqual(await said('float8', 1000.3, [-0.1, -0.1, -0.1, -1000], 0), [true, 0]);
});

test('somebody saw another value while the write was on its way: nobody knows what it added to', async () => {
  const PLUS = 'jobs/stock.ts:3', plus = (w, id = null) => w.sql(id, PLUS, 'UPDATE products SET stock = stock + 1 WHERE id = $1', [4], { rowCount: 1 });
  // Somebody set it to 99, a job added 1 right after a page had seen that.
  assert.deepEqual(await told(open(plus(open(open(save(shop(), 'one', 40), 'first', 40).wait(1_000), 'second', 99).wait(100)).wait(1_000), 'third', 100), 'third', 100),
    { written: 'not seen', history: [rows.nobody(100), `value not seen | outside a request | ${PLUS}`, rows.save(40)] });
  // The server hung before it could tell of its write. Another one had shown what it left.
  const hung = open(open(shop(), 'first', 30).request('buy', 'POST /api/buy', { click: 'Buy now' }).wait(1_000), 'poll', 31).wait(1_000);
  assert.equal((await told(open(plus(hung, 'buy').response('buy').wait(1_000), 'last', 31), 'last', 31)).written, `"Buy now", ${PLUS}`);
  // Polls that go on seeing the same value say nothing against it.
  const polled = open(open(shop(), 'first', 30).request('buy', 'POST /api/buy', { click: 'Buy now' }).wait(1_000), 'poll', 30).wait(1_000);
  assert.equal((await told(open(plus(polled, 'buy').response('buy').wait(1_000), 'last', 99), 'last', 99)).written, 'not seen');
});

test('another expression, or nobody knows what was there before: the write is named, but not what it left', async () => {
  const w = open(clamp(open(shop(), 'first', 30)), 'second', 29);
  assert.deepEqual(await told(w, 'second', 29), { written: `"Take", ${CLAMP}`, before: `30, ${SEEN}`, history: [rows.clamp, rows.seen(30)] });
  assert.deepEqual(await told(open(w, 'third', 99), 'third', 99), { written: 'not seen', before: `29, ${SEEN}`, notes: [UNSEEN(99)], history: [rows.nobody(99), rows.seen(29), rows.clamp] }, 'the page had read 29');
  assert.deepEqual(await told(open(buy(shop()), 'second', 29), 'second', 29), { written: BUY, history: [rows.buy('value not seen')] }, 'the first look of all');
  assert.deepEqual(await told(open(buy(open(buy(shop(), 'one'), 'second', 29), 'two'), 'third', 28), 'third', 28), { written: BUY, before: `29, ${SEEN}`, history: [rows.buy(28), rows.seen(29), rows.buy('value not seen')] }, 'from there on it is known');
});

test('the request of the purchase itself has read what is left, before or after its COMMIT', async () => {
  const after = (w) => look(w, 'buy', 29);
  assert.deepEqual(await told(open(buy(open(shop(), 'first', 30), 'buy', after), 'third', 99), 'third', 99), { written: 'not seen', before: `29, ${BUY}`, notes: [UNSEEN(99)], history: [rows.nobody(99), rows.buy(29)] });
  const inside = shop().request('buy', 'POST /api/buy', { click: 'Buy now' }).tx('t', 'begin');
  look(take(inside, 'buy', { tx: 't' }), 'buy', 29, { tx: 't' }).tx('t', 'commit').response('buy');
  assert.deepEqual(await told(open(inside, 'third', 99), 'third', 99), { written: 'not seen', before: `29, ${BUY}`, notes: [UNSEEN(99)], history: [rows.nobody(99), rows.buy(29)] });
});

test('the request sends the purchase and the read at the same time: the read shows the old value and proves nothing', async () => {
  const w = open(buy(open(shop(), 'first', 30), 'buy', (w) => look(w, 'buy', 30)), 'third', 29);
  assert.deepEqual(await told(w, 'third', 29), { written: BUY, before: `30, ${SEEN}`, history: [rows.buy(29), rows.seen(30)] });
});

test('a read that began before the purchase and came back after it shows the old value: it proves nothing', async () => {
  const w = take(open(shop(), 'first', 30).request('slow', 'GET /api/products').request('buy', 'POST /api/buy', { click: 'Buy now' }), 'buy').response('buy');
  open(look(w, 'slow', 30).response('slow'), 'third', 29);
  assert.deepEqual(await told(w, 'third', 29), { written: BUY, before: `30, ${SEEN}`, history: [rows.buy(29), rows.seen(30)] });
  assert.equal((await told(open(save(w, 'again', 50), 'fourth', 50), 'fourth', 50)).before, `29, ${BUY}`, 'the slow answer does not stand between the purchase and the next save');
  assert.deepEqual(await told(w, 'slow', 30, 50), { written: 'not seen', then: [`50, ${SAVED}`, `29, ${BUY}`], history: [rows.save(50), rows.buy(29), rows.nobody(30)] }, 'the page that shows the slow answer');
});

test('the page reads while two buttons save: the write it did not see comes after it', async () => {
  const w = set(save(shop(), 'one', 20).request('slow', 'GET /api/products').request('two', 'PUT /api/products/4', { click: 'Save' }), 'two', 50).response('two');
  look(w, 'slow', 20).response('slow');
  assert.deepEqual(await told(w, 'slow', 20, 50), { written: SAVED, then: [`50, ${SAVED}`], history: [rows.save(50), rows.save(20)] });
});

test('nothing is known from before, and the read began before the purchase was there: nobody can tell', async () => {
  const w = take(shop().request('slow', 'GET /api/products').request('buy', 'POST /api/buy', { click: 'Buy now' }), 'buy').response('buy');
  look(w, 'slow', 29).response('slow');
  assert.deepEqual(await told(w, 'slow', 29), { written: 'not seen', history: [rows.nobody(29), rows.buy('value not seen')] });
});

test('before the write stood what the page showed, not what the app wrote last', async () => {
  const w = save(open(save(shop(), 'one', 25), 'seen', 19), 'two', 21);
  assert.deepEqual(await told(open(w, 'last', 21), 'last', 21), { written: SAVED, before: `19, ${SEEN}`, history: [rows.save(21), rows.seen(19), rows.save(25)] });
  assert.deepEqual(await told(open(save(open(save(shop(), 'one', 25), 'seen', 25), 'two', 21), 'last', 21), 'last', 21), { written: SAVED, before: `25, ${SAVED}`, history: [rows.save(21), rows.save(25)] }, 'the page showed what was written');
  assert.deepEqual(await told(w, 'seen', 19, 21), { written: 'not seen', before: `25, ${SAVED}`, then: [`21, ${SAVED}`], history: [rows.save(21), rows.nobody(19), rows.save(25)] }, 'the page that still shows 19');
});

test('somebody else put the old value back: who wrote it once did not write it now', async () => {
  const w = open(open(save(shop(), 'one', 20), 'seen', 35), 'last', 20);
  assert.deepEqual(await told(w, 'last', 20), { written: 'not seen', before: `35, ${SEEN}`, notes: [UNSEEN(20)], history: [rows.nobody(20), rows.seen(35), rows.save(20)] });
});

test('a job whose rows nobody knows may have changed the value: no line of the time before is certain', async () => {
  const MAYBE = (value) => `Current value: ${value}. I saw a write to this table but do not know which row: ${JOB}`;
  assert.deepEqual(await told(open(job(buy(open(shop(), 'first', 30))), 'last', 39), 'last', 39),
    { written: 'not seen', notes: [MAYBE(39)], history: [rows.nobody(39), rows.buy('value not seen')] }, 'the purchase may be the one that wrote it');
  assert.deepEqual(await told(open(job(open(buy(open(shop(), 'first', 30)), 'seen', 29)), 'last', 39), 'last', 39),
    { written: 'not seen', before: `29, ${BUY}`, notes: [MAYBE(39)], history: [rows.nobody(39), rows.buy(29)] }, 'the page had read what the purchase left');
  assert.deepEqual(await told(open(job(open(buy(open(shop(), 'first', 30)), 'seen', 29)), 'last', 29), 'last', 29),
    { written: BUY, before: `30, ${SEEN}`, history: [rows.buy(29), rows.seen(30)] }, 'the job left it alone');
  assert.deepEqual(await told(open(save(job(save(shop(), 'one', 30)), 'two', 12), 'last', 12), 'last', 12),
    { written: SAVED, history: [rows.save(12), rows.save(30)] }, 'between two writes');
  assert.deepEqual(await told(open(save(open(job(save(shop(), 'one', 30)), 'seen', 40), 'two', 12), 'last', 12), 'last', 12),
    { written: SAVED, before: `40, ${SEEN}`, history: [rows.save(12), rows.seen(40), rows.save(30)] }, 'the page has shown what came out of it');
  assert.deepEqual(await told(open(job(job(save(shop(), 'one', 30), 'job1'), 'job2'), 'last', 50), 'last', 50),
    { written: 'not seen', notes: [MAYBE(50)], history: [rows.nobody(50), rows.save(30)] }, 'two jobs: what stood between them is not known');
});

test('a transaction that is taken back, or still runs, shows itself what never was in the database', async () => {
  for (const [name, end] of [['rolled back', (w) => w.tx('t', 'rollback').response('other')], ['still open', (w) => w]]) {
    const w = buy(open(shop(), 'first', 30)).request('other', 'POST /api/reserve', { page: false }).tx('t', 'begin');
    end(look(take(w, 'other', { tx: 't' }), 'other', 28, { tx: 't' }));
    assert.deepEqual(await told(open(w, 'last', 29), 'last', 29), { written: BUY, before: `30, ${SEEN}`, history: [rows.buy(29), rows.seen(30)] }, name);
  }
  const reads = look(buy(open(shop(), 'first', 30)).request('other', 'POST /api/check', { page: false }).tx('t', 'begin'), 'other', 29, { tx: 't' }).tx('t', 'commit').response('other');
  assert.deepEqual(await told(open(reads, 'last', 99), 'last', 99), { written: 'not seen', before: `29, ${BUY}`, notes: [UNSEEN(99)], history: [rows.nobody(99), rows.buy(29)] }, 'one that only reads');
});

test('a value out of a cache is judged by the time when it was read', async () => {
  const w = open(open(buy(open(shop(), 'first', 30)), 'second', 29), 'third', 99);
  assert.deepEqual(await told(w, 'first', 30, 99), { written: 'not seen', then: [`29, ${BUY}`], notes: [UNSEEN(99)], history: [rows.buy(29), rows.nobody(30)] });
});

test('what a script has read outside of any request counts too', async () => {
  const script = (ms) => look(save(shop(), 'one', 25).wait(ms), null, 19).wait(2_000);
  assert.deepEqual(await told(open(save(script(0), 'two', 21), 'last', 21), 'last', 21), { written: SAVED, history: [rows.save(21), rows.save(25)] }, 'its query may have begun before the first save');
  const w = script(2_000);
  assert.deepEqual(await told(open(save(w, 'two', 21), 'last', 21), 'last', 21),
    { written: SAVED, before: `19, read outside a request, ${LIST}`, history: [rows.save(21), `19 | read outside a request | ${LIST}`, rows.save(25)] });
});

test('two purchases, and nobody has looked between them: the first one keeps its line, its result is not known', async () => {
  const w = open(buy(buy(open(shop(), 'first', 30), 'one'), 'two'), 'last', 28);
  assert.deepEqual(await told(w, 'last', 28), { written: BUY, before: `value not seen, ${BUY}`, history: [rows.buy(28), rows.buy('value not seen')] });
});

test('requests that overlap: their order is only told by a value that only one order can leave', async () => {
  const both = (...steps) => steps.reduce((w, step) => step(w), open(shop(), 'first', 30).request('save', 'PUT /api/products/4', { click: 'Save' }).request('buy', 'POST /api/buy', { click: 'Buy now' }))
    .response('save').response('buy');
  const saves = (w) => set(w, 'save', 21), buys = (w) => take(w, 'buy');
  for (const [name, w] of [['the purchase answered last', both(saves, buys)], ['the save answered last', both(buys, saves)]]) {
    assert.deepEqual(await told(open(w, 'last', 21), 'last', 21), { written: SAVED, before: `value not seen, ${BUY}`, history: [rows.save(21), rows.buy('value not seen')] }, name);
  }
  assert.deepEqual(await told(open(both(saves, buys), 'last', 20), 'last', 20), { written: BUY, before: `21, ${SAVED}`, history: [rows.buy('value not seen'), rows.save(21)] });
  assert.deepEqual(await told(open(both(buys, saves), 'last', 20), 'last', 20), { written: 'not seen', history: [rows.nobody(20), rows.save(21), rows.buy('value not seen')] }, 'the purchase, or somebody else');

  const restocks = (w) => w.sql('save', JOB, 'UPDATE products SET stock = stock + $1 WHERE id = $2', [5, 4], { rowCount: 1 });
  assert.deepEqual(await told(open(both(restocks, buys), 'last', 34), 'last', 34), { written: 'not seen', history: [rows.nobody(34), rows.buy('value not seen'), `value not seen | PUT /api/products/4 | ${JOB}`] }, 'two lines, and neither tells what it left');
  const twice = both((w) => take(w, 'save'), buys);
  assert.equal((await told(open(twice, 'last', 28), 'last', 28)).written, BUY, 'two clicks, one line');

  const fills = (w) => w.sql('save', JOB, 'UPDATE products SET stock = stock + 10 WHERE stock < $1', [50], { rowCount: 1 });
  const maybe = `Current value: 39. I saw a write to this table but do not know which row: ${JOB}`;
  assert.deepEqual(await told(open(both(fills, buys), 'last', 39), 'last', 39), { written: 'not seen', notes: [maybe], history: [rows.nobody(39), rows.buy('value not seen')] }, 'a job answered before the purchase');
});

test('a request that works for a while and then writes: a change in the meantime came before it, and a page has seen what it left', async () => {
  const w = look(open(shop(), 'first', 30).request('slow', 'PUT /api/products/4', { click: 'Save' }), 'slow', 30).wait(300);
  open(buy(w), 'between', 29).wait(1_200);
  set(w, 'slow', 21).response('slow');
  assert.deepEqual(await told(open(w, 'last', 21), 'last', 21), { written: SAVED, before: `29, ${BUY}`, history: [`${rows.save(21)} | (had read 30: route.ts:5)`, rows.buy(29)] });
  assert.deepEqual(await told(w, 'between', 29, 21), { written: BUY, before: `30, read with PUT /api/products/4, ${LIST}`, then: [`21, ${SAVED}`], history: [rows.save(21), rows.buy(29), `30 | read with PUT /api/products/4 | ${LIST}`] });
});

test('one request that stays open and reads the cell again and again sees every change, also those that nobody else has seen', async () => {
  const live = (w, ...stocks) => stocks.reduce((w, stock) => look(w.wait(1_500), 'live', stock), w);
  const stream = () => live(open(shop(), 'page', 30).request('live', 'GET /api/products/live'), 30, 30);
  assert.deepEqual(await told(live(buy(stream()), 29, 29), 'live', 29), { written: BUY, before: `30, ${LIVE}`, history: [rows.buy(29), rows.live(30)] });
  assert.deepEqual(await told(live(buy(stream()), 29, 29, 99), 'live', 99), { written: 'not seen', before: `29, ${BUY}`, notes: [UNSEEN(99)], history: [rows.nobody(99), rows.buy(29)] }, 'then psql');
  assert.deepEqual(await told(live(buy(live(buy(stream(), 'one'), 29, 29), 'two'), 28), 'live', 28), { written: BUY, before: `29, ${BUY}`, history: [rows.buy(28), rows.buy(29), rows.live(30)].slice(0, 2) }, 'two purchases');
  assert.deepEqual(await told(live(save(live(buy(stream()), 29), 'save', 50), 50), 'live', 50), { written: SAVED, before: `29, ${BUY}`, history: [rows.save(50), rows.buy(29)] });
  assert.deepEqual(await told(live(buy(stream()), 29, 99), 'page', 30, 99), { written: 'not seen', then: [`29, ${BUY}`], notes: [UNSEEN(99)], history: [rows.buy(29), rows.nobody(30)] }, 'the page as it was before');
});

test('a query that takes two seconds shows what was there when it began: nothing that came in between was there before', async () => {
  const slow = (between) => look(between(open(shop(), 'first', 30).request('slow', 'GET /api/report')).wait(2_000), 'slow', 30).response('slow');
  // Somebody had set it to 40 before.
  const old = (between) => look(between(open(shop(), 'first', 30).request('slow', 'GET /api/report').wait(100)).wait(2_000), 'slow', 40).response('slow');
  const from30 = { written: 'not seen', before: `30, ${SEEN}` };
  assert.deepEqual(await told(old((w) => open(w, 'other', 28)), 'slow', 40), { ...from30, history: [rows.nobody(40), rows.seen(30)] }, 'somebody has seen another value in between');
  const bought = await told(old((w) => open(buy(open(w, 'other', 28)), 'third', 27)), 'slow', 40);
  assert.deepEqual([bought.written, bought.before, bought.then], ['not seen', `30, ${SEEN}`, [`27, ${BUY}`]], 'and there was a purchase');
  for (const [name, between] of Object.entries({ 'a purchase': (w) => buy(w.wait(100)), 'a save': (w) => save(w.wait(100), 'save', 29), 'a purchase that somebody has seen': (w) => open(buy(w.wait(100)), 'other', 29) })) {
    const { written, before, history } = await told(slow(between), 'slow', 30);
    assert.deepEqual([written, before], ['not seen', undefined], name);
    assert.ok(!history.slice(1).some((row) => row.startsWith('29')), name);
  }
});

test('one request reads two values shortly after each other: something else has changed the cell', async () => {
  const report = (second, write = buy) => look(look(write(open(shop(), 'first', 30).request('report', 'GET /api/report')).wait(1_500), 'report', 29).wait(300), 'report', 99, second).response('report');
  assert.deepEqual(await told(report(), 'report', 99), { written: 'not seen', before: `29, ${BUY}`, notes: [UNSEEN(99)], history: [rows.nobody(99), rows.buy(29)] }, 'one line, one after the other');
  assert.deepEqual(await told(report({ line: 'app/api/report/route.ts:8' }), 'report', 99), { written: 'not seen', before: `29, ${BUY}`, notes: [UNSEEN(99)], history: [rows.nobody(99), rows.buy(29)] }, 'two lines');
  assert.deepEqual(await told(report({ line: 'app/api/report/route.ts:8' }, clamp), 'report', 99), { written: 'not seen', notes: [UNSEEN(99)], history: [rows.nobody(99), rows.clamp] }, 'two lines, maybe at the same time, and nobody knows what the write left');
  const after = open(buy(open(shop(), 'first', 30), 'one'), 'seen', 29).request('slow', 'GET /api/products').request('fast', 'GET /api/products');
  look(buy(look(after, 'slow', 29).response('slow'), 'two'), 'fast', 28).response('fast');
  assert.equal((await told(after, 'slow', 29, 28)).written, BUY, 'the second purchase came after this page, and explains the other value');
});

test('a query that takes long shows what was there when it began, also if a purchase has answered long before it', async () => {
  const slow = () => take(open(shop(), 'first', 30).request('report', 'GET /api/products').request('buy', 'POST /api/buy', { click: 'Buy now' }), 'buy').response('buy');
  assert.deepEqual(await told(look(slow().wait(2_500), 'report', 30).response('report'), 'report', 30, 29), { written: 'not seen', then: [`value not seen, ${BUY}`], history: [rows.buy('value not seen'), rows.nobody(30)] });
  const w = look(open(slow(), 'second', 29).wait(2_500), 'report', 30).response('report');
  assert.deepEqual(await told(w, 'report', 30, 29), { written: 'not seen', then: [`29, ${BUY}`], history: [rows.buy(29), rows.nobody(30)] }, 'another page has seen what came after');
  assert.deepEqual(await told(open(w, 'last', 29), 'last', 29), { written: BUY, before: `30, ${SEEN}`, history: [rows.buy(29), rows.seen(30)] });
});

test('a page that counts its views in a request of its own, at the same moment as it reads them: always the same line', async () => {
  const load = (w, n, views, between = (w) => w) => between(w.request(`view${n}`, 'POST /api/view').request(`page${n}`, 'GET /api/products')).sql(`view${n}`, VIEW, 'UPDATE products SET stock = stock + 1 WHERE id = $1', [4], { rowCount: 1 });
  const show = (w, n, views) => look(w, `page${n}`, views).response(`view${n}`).response(`page${n}`).wait(2_000);
  const VIEW = 'app/api/view/route.ts:3', views = (w, n, value) => show(load(w, n), n, value), written = async (w, n, value) => (await told(w, `page${n}`, value)).written;
  const w = views(shop(), 1, 101);
  assert.equal(await written(w, 1, 101), 'not seen', 'the first time it may have stood there before');
  assert.equal(await written(views(w, 2, 102), 2, 102), `POST /api/view, ${VIEW}`);
  assert.equal(await written(views(w, 3, 103), 3, 103), `POST /api/view, ${VIEW}`);
  assert.equal(await written(views(job(w), 4, 113), 4, 113), 'not seen', 'a job in between may have written it, and this view came too late');
  assert.equal(await written(views(buy(views(shop(), 1, 101)).wait(2_000), 2, 101), 2, 101), 'not seen', 'the purchase or the view');
});

test('a read that sees a write before its answer has come', async () => {
  const early = (w) => { const during = w.request('one', 'PUT /api/products/4', { click: 'Save' }).request('early', 'GET /api/products'); return set(look(during, 'early', 21), 'one', 21).response('early').response('one'); };
  assert.deepEqual(await told(early(open(shop(), 'first', 30)), 'early', 21), { written: SAVED, before: `30, ${SEEN}`, history: [rows.save(21), rows.seen(30)] });
  assert.deepEqual(await told(early(shop()), 'early', 21), { written: 'not seen', then: [`21, ${SAVED}`], history: [rows.save(21), rows.nobody(21)] }, 'it may have stood there before');
  assert.deepEqual(await told(early(buy(open(shop(), 'first', 22))), 'early', 21), { written: BUY, before: `22, ${SEEN}`, then: [`21, ${SAVED}`], history: [rows.save(21), rows.buy(21), rows.seen(22)] }, 'the purchase has left the same');
});

test('nobody has written it, and it is another value than before', async () => {
  const w = open(open(shop(), 'first', 30), 'second', 99);
  assert.deepEqual(await told(w, 'second', 99), { written: 'not seen', before: `30, ${SEEN}`, history: [rows.nobody(99), rows.seen(30)] });
  assert.deepEqual(await told(open(open(shop(), 'first', 30), 'second', 30), 'second', 30), { written: 'not seen', history: [] });
});

test('the value from before is hidden like the value itself', async () => {
  const users = world({ users: { id: 'int4!', pin: 'int4' } }), read = (id, pin) => users.request(id, 'GET /api/me')
    .sql(id, 'app/api/me/route.ts:5', 'SELECT id, pin AS digits FROM users WHERE id = $1', [1], { table: 'users', rows: [{ id: 1, pin }], as: { pin: 'digits' } }).response(id);
  read('first', 4711);
  read('second', 8052);
  const card = await users.card(shownAs('8052', { origin: 'state', evidence: [inReact('digits', { id: 1, digits: 8052 }, { row: 'bound' })] }), ['second'], 8052);
  assert.ok(card.before);
  assert.doesNotMatch(JSON.stringify(card), /\b(?:4711|8052)\b/);
});
