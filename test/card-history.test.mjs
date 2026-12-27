import test from 'node:test';
import assert from 'node:assert/strict';
import { shownAs } from './support/history.mjs';
import { inAnswer, inReact, world } from './support/world.mjs';

// Flows that only the real history delivers: child requests, rows that come back from a write, table writes whose row is known.

// ---- Stale: a fixed text that equals the old value

const ORDERS = 'app/api/orders/[id]/route.ts', order = (status) => ({ id: 12, status, customer: 'Ali' });
const orders = () => world({ orders: { id: 'int4!', status: 'text', customer: 'text' } });
const read = (w, id, line, status, options) => w.request(id, line, options)
  .sql(id, `${ORDERS}:6`, 'SELECT id, status, customer FROM orders WHERE id = $1', [12], { table: 'orders', rows: [order(status)] }).response(id);
const RETURNED = 'UPDATE orders SET status = $1 WHERE id = $2 RETURNING id, status, customer';
const change = (w, id, line, status, options) => w.request(id, line, options).sql(id, `${ORDERS}:14`, RETURNED, [status, 12], { table: 'orders', rows: [order(status)] });
/** The page fetched the order, then somebody clicked "shipped". The PUT answers with the new order. */
const shipped = () => change(read(orders(), 'open', 'GET /api/orders/12', 'pending'), 'ship', 'PUT /api/orders/12', 'shipped', { click: 'shipped' }).response('ship');
const oldAnswer = (more) => [inAnswer('open', 'status', order('pending'), more)];

test('three fixed buttons pending, shipped, delivered, after "shipped" was clicked: nothing is stale', async () => {
  const w = shipped(), page = ['open', 'ship'];
  assert.equal(await w.cause('shipped', page, 'shipped', { origin: 'state', evidence: [inReact('status', order('shipped')), inAnswer('ship', 'status', order('shipped'))] }), 'no');
  assert.equal(await w.cause('pending', page, 'shipped', { origin: null, evidence: oldAnswer(), rowHints: ['pending'], rival: true }), 'no', 'made from a list');
  assert.equal(await w.cause('pending', page, 'shipped', { origin: null, evidence: oldAnswer() }), 'no', 'written out');
  assert.equal(await w.cause('pending', page, 'shipped', { origin: null }), 'no', 'without evidence');
  assert.equal(await w.cause('pending', page, 'shipped', { origin: null, evidence: oldAnswer({ row: 'loose' }), rowHints: ['pending'] }), 'no', 'the heading of a board');
});

test('a fixed bar 10 20 30, after the rating went from 30 to 50: 30 is not stale', async () => {
  const w = world({ reviews: { id: 'int4!', rating: 'int4' } });
  const rated = (id, line, rating, text, params, click) => w.request(id, line, { click }).sql(id, 'app/api/reviews/[id]/route.ts:3', text, params, { table: 'reviews', rows: [{ id: 7, rating }] }).response(id);
  rated('open', 'GET /api/reviews/7', 30, 'SELECT id, rating FROM reviews WHERE id = $1', [7]);
  rated('rate', 'PUT /api/reviews/7', 50, 'UPDATE reviews SET rating = $1 WHERE id = $2 RETURNING id, rating', [50, 7], '50');
  assert.equal(await w.cause(30, ['open', 'rate'], 50, { origin: null, evidence: [inAnswer('open', 'rating', { id: 7, rating: 30 })], rowHints: ['30'], rival: true }), 'no');
});

test('the page keeps the old value in its state: stale, also if only an answer shows where it came from', async () => {
  const buy = shipped();
  for (const origin of ['state', undefined]) assert.equal(await buy.cause('pending', ['open', 'ship'], 'shipped', { origin, evidence: oldAnswer() }), `stale: ${ORDERS}:14`, String(origin));
  const fetchedAgain = read(shipped(), 'again', 'GET /api/orders/12', 'shipped');
  for (const origin of ['state', undefined]) assert.equal(await fetchedAgain.cause('pending', ['open', 'ship', 'again'], 'shipped', { origin, evidence: oldAnswer() }), 'no', `${origin}, fetched again`);
});

test('made by a server component: stale until the page itself was rendered again', async () => {
  const opened = () => read(orders(), 'open', 'GET /orders/12', 'pending');
  const said = (w, page) => w.cause('pending', page, 'shipped', { origin: 'server' });
  const byRoute = change(opened(), 'ship', 'POST /api/orders/12/ship', 'shipped', { click: 'Ship' }).response('ship');
  assert.equal(await said(byRoute, ['open', 'ship']), `stale: ${ORDERS}:14`, 'a route answers with the new value, nobody asked for the page again');
  assert.equal(await said(read(byRoute, 'refresh', 'GET /orders/12', 'shipped'), ['open', 'ship', 'refresh']), 'no', 'router.refresh()');

  const byAction = () => change(opened(), 'ship', 'POST /orders/12', 'shipped', { click: 'Ship' });
  assert.equal(await said(byAction().response('ship'), ['open', 'ship']), `stale: ${ORDERS}:14`, 'a server action without revalidatePath()');
  const rendered = byAction().sql('ship', 'app/orders/[id]/page.tsx:9', 'SELECT id, status, customer FROM orders WHERE id = $1', [12], { table: 'orders', rows: [order('shipped')] }).response('ship');
  assert.equal(await said(rendered, ['open', 'ship']), 'no', 'a server action that rendered the page again');
});

test('the page was rendered again, and its server asked another route for the value', async () => {
  const w = world({ orders: { id: 'int4!', status: 'text', customer: 'text' } });
  const render = (id, status) => read(w.request(id, 'GET /orders/12'), `${id} data`, 'POST /api/graphql', status, { parent: id }).response(id);
  render('open', 'pending');
  change(w, 'ship', 'POST /api/ship', 'shipped', { click: 'Ship' }).response('ship');
  assert.equal(await w.cause('pending', ['open', 'ship'], 'shipped', { origin: 'server' }), `stale: ${ORDERS}:14`);
  render('refresh', 'shipped');
  assert.equal(await w.cause('pending', ['open', 'ship', 'refresh'], 'shipped', { origin: 'server' }), 'no');
});

// ---- Stale: who changed the value

const POSTS = 'app/api/posts/[id]/route.ts', VIEW = 'app/api/view/route.ts';
/** A page that reads 10 views. `count`: the request that then adds one. */
const viewed = () => world({ posts: { id: 'int4!', title: 'text', views: 'int4' } }).request('open', 'GET /api/posts/7')
  .sql('open', `${POSTS}:6`, 'SELECT id, title, views FROM posts WHERE id = $1', [7], { table: 'posts', rows: [{ id: 7, title: 'Hello', views: 10 }] });
const count = (w, id, options, returned = true) => w.request(id, 'POST /api/view', options)
  .sql(id, `${VIEW}:4`, `UPDATE posts SET views = views + 1 WHERE id = $1${returned ? ' RETURNING views' : ''}`, [7], returned ? { table: 'posts', rows: [{ views: 11 }] } : { rowCount: 1 }).response(id);
const views = { origin: 'state', evidence: [inReact('views', { id: 7, title: 'Hello', views: 10 })] };

test('the page counts its own visit: not stale', async () => {
  for (const returned of [true, false]) {
    const byEffect = count(viewed().response('open'), 'view', {}, returned);
    assert.equal(await byEffect.cause(10, ['open', 'view'], 11, views), 'no', 'an effect sends POST /api/view');
    const byServer = count(viewed(), 'view', { parent: 'open' }, returned).response('open');
    assert.equal(await byServer.cause(10, ['open'], 11, views), 'no', 'the server counts while it answers');
    const later = count(viewed().response('open').request('event', 'POST /api/event'), 'view', { parent: 'event' }, returned).response('event');
    assert.equal(await later.cause(10, ['open', 'event'], 11, views), 'no', 'a request that no click started led to the one that counts');
  }
});

test('somebody else changed the value: stale', async () => {
  const opened = () => viewed().response('open');
  assert.equal(await count(opened(), 'view', { click: 'Like' }).cause(10, ['open', 'view'], 11, views), `stale: ${VIEW}:4`, 'a click on this page');
  assert.equal(await count(opened(), 'view', { page: false }).cause(10, ['open'], 11, views), `stale: ${VIEW}:4`, 'another page, or a webhook');
  assert.equal(await opened().cause(10, ['open'], 11, views), 'stale: unseen', 'psql');
  const job = opened().sql(null, 'jobs/count.ts:8', 'UPDATE posts SET views = $1 WHERE id = $2', [500, 7], { rowCount: 1 });
  assert.equal(await job.cause(10, ['open'], 500, views), 'stale: jobs/count.ts:8', 'a job');
});

test('the page counted its own visit, and somebody else changed the value too: stale', async () => {
  const counted = () => count(viewed().response('open'), 'view');
  assert.equal(await counted().cause(10, ['open', 'view'], 500, views), 'stale: unseen', 'psql, after the visit was counted');
  const before = count(count(viewed().response('open'), 'like', { click: 'Like' }), 'view');
  assert.equal(await before.cause(10, ['open', 'like', 'view'], 11, views), `stale: ${VIEW}:4`, 'a click, before the visit was counted');
});

test('a job changed the value: the sentences say so', async () => {
  const w = viewed().response('open').sql(null, 'jobs/count.ts:8', 'UPDATE posts SET views = $1 WHERE id = $2', [500, 7], { rowCount: 1 });
  for (const now of [500, undefined]) {
    const { prompt } = await w.card(shownAs('10', views), ['open'], now);
    assert.match(prompt, /^Likely cause: stale screen\. The page read this value with GET \/api\/posts\/7\. Code outside a request then wrote: 500\. The screen still shows the old value\.$/m, String(now));
  }
});

// ---- Stale: the row is gone

const ITEMS = 'app/api/items/route.ts', ITEM = 'app/api/items/[id]/route.ts';
const shop = () => world({ items: { id: 'int4!', name: 'text' } }, { Item: ['items', { id: 'Int', name: 'String' }] });
const list = (w, id, ...names) => w.request(id, 'GET /api/items').sql(id, `${ITEMS}:5`, 'SELECT id, name FROM items', [], { table: 'items', rows: names.map(([key, name]) => ({ id: key, name })) }).response(id);
const mug = { id: 1, name: 'Old mug' }, before = [[1, 'Old mug'], [2, 'Plate']];

test('"Old mug was deleted. Undo", with the row that the DELETE gave back: not stale', async () => {
  const removals = {
    'DELETE … RETURNING': (w) => w.sql('del', `${ITEM}:7`, 'DELETE FROM items WHERE id = $1 RETURNING id, name', [1], { table: 'items', rows: [mug] }),
    'Prisma delete': (w) => w.prisma('del', `${ITEM}:7`, 'Item', 'delete', { where: { id: 1 } }, mug),
    'inside a transaction': (w) => w.tx('t1', 'begin').sql('del', `${ITEM}:7`, 'DELETE FROM items WHERE id = $1 RETURNING id, name', [1], { table: 'items', rows: [mug], tx: 't1' }).tx('t1', 'commit'),
  };
  for (const [name, remove] of Object.entries(removals)) {
    const w = list(remove(list(shop(), 'list', ...before).request('del', 'DELETE /api/items/1', { click: 'Delete' })).response('del'), 'again', [2, 'Plate']);
    assert.equal(await w.cause('Old mug', ['list', 'del', 'again'], 'gone', { origin: 'state', evidence: [inReact('name', mug), inAnswer('del', 'name', mug)] }), 'no', name);
  }
});

test('the list still shows a row that was deleted: stale', async () => {
  const w = list(shop(), 'list', ...before).request('del', 'DELETE /api/items/1', { click: 'Delete' }).sql('del', `${ITEM}:7`, 'DELETE FROM items WHERE id = $1', [1], { rowCount: 1 }).response('del');
  assert.equal(await w.cause('Old mug', ['list', 'del'], 'gone', { origin: 'state', evidence: [inReact('name', mug)] }), `stale: ${ITEM}:7`);
});

// ---- Lost writes: what the request that wrote last knew about the value

const BUY = 'app/api/buy/route.ts', DAILY = 'app/api/daily/route.ts';
const users = () => world({ users: { id: 'text!', name: 'text', coins: 'int4', level: 'int4' } }, { User: ['users', { id: 'String', name: 'String', coins: 'Int', level: 'Int' }] });
const SELECT = 'SELECT id, coins FROM users WHERE id = $1', SET = 'UPDATE users SET coins = $1 WHERE id = $2';
const look = (w, id, place, coins, options, more = '') => w.sql(id, place, SELECT + more, ['u1'], { table: 'users', rows: [{ id: 'u1', coins }], ...options });
const wallet = (w, id, coins) => look(w.request(id, 'GET /api/me'), id, 'app/api/me/route.ts:6', coins).response(id);
/** The page shows what is left. */
const left = (w, coins, ids = ['me', 'buy', 'daily', 'again']) => wallet(w, 'again', coins).cause(coins, ids, coins, { origin: 'state', evidence: [inReact('coins', { id: 'u1', coins })] });
/** "Buy" and "Daily reward" are at work at the same time, and both have read 50. */
const both = () => {
  const w = wallet(users(), 'me', 50).request('buy', 'POST /api/buy', { click: 'Buy' }).request('daily', 'POST /api/daily', { click: 'Daily reward' });
  return look(look(w, 'buy', `${BUY}:20`, 50), 'daily', `${DAILY}:8`, 50);
};
const LOST = `lost: ${BUY}:31 over ${DAILY}:12`;

test('an atomic write gave the fresh value back, then a limit was written: nothing is lost', async () => {
  const add = (w, returned) => w.sql('daily', `${DAILY}:12`, `UPDATE users SET coins = coins + 100 WHERE id = $1${returned ? ' RETURNING coins' : ''}`, ['u1'], returned ? { table: 'users', rows: [{ coins: 150 }] } : { rowCount: 1 }).response('daily');
  for (const returned of [true, false]) {
    const take = add(both(), returned).sql('buy', `${BUY}:25`, 'UPDATE users SET coins = coins - 30 WHERE id = $1 RETURNING coins', ['u1'], { table: 'users', rows: [{ coins: 120 }] });
    assert.equal(await left(take.sql('buy', `${BUY}:31`, SET, [100, 'u1'], { rowCount: 1 }).response('buy'), 100), 'no', 'coins - 30 RETURNING coins, then at most 100');
    const blind = add(both(), returned).sql('buy', `${BUY}:31`, SET, [20, 'u1'], { rowCount: 1 }).response('buy');
    assert.equal(await left(blind, 20), LOST, 'for comparison: without the atomic write');
  }
});

test('two clicks on Buy, each with an atomic write, then the balance is kept at 0 or more', async () => {
  const w = wallet(users(), 'me', 50);
  for (const id of ['one', 'two']) look(w.request(id, 'POST /api/buy', { click: 'Buy' }), id, 'lib/auth.ts:5', 50);
  for (const [id, coins] of [['one', 20], ['two', -10]]) w.sql(id, `${BUY}:20`, 'UPDATE users SET coins = coins - $1 WHERE id = $2 RETURNING coins', [30, 'u1'], { table: 'users', rows: [{ coins }] });
  w.sql('two', `${BUY}:22`, SET, [0, 'u1'], { rowCount: 1 }).response('one').response('two');
  assert.equal(await left(w, 0, ['me', 'one', 'two', 'again']), 'no');
});

test('Prisma: decrement gives the fresh value back, then the value is capped', async () => {
  const user = (coins, level = 1) => ({ id: 'u1', name: 'Ali', coins, level }), save = (w, id, place, data, result) => w.prisma(id, place, 'User', 'update', { where: { id: 'u1' }, data }, result);
  const w = save(both(), 'daily', `${DAILY}:12`, { coins: { increment: 100 } }, user(150)).response('daily');
  save(w, 'buy', `${BUY}:25`, { coins: { decrement: 30 } }, user(120));
  assert.equal(await left(save(w, 'buy', `${BUY}:31`, { coins: 100, level: 2 }, user(100, 2)).response('buy'), 100), 'no');
});

test('a write to another column gave the fresh value back: nothing is lost', async () => {
  const daily = () => both().sql('daily', `${DAILY}:12`, SET, [150, 'u1'], { rowCount: 1 }).response('daily');
  const told = daily().sql('buy', `${BUY}:25`, 'UPDATE users SET level = 2 WHERE id = $1 RETURNING coins', ['u1'], { table: 'users', rows: [{ coins: 150 }] });
  assert.equal(await left(told.sql('buy', `${BUY}:31`, SET, [120, 'u1'], { rowCount: 1 }).response('buy'), 120), 'no');
  const untold = daily().sql('buy', `${BUY}:25`, SET, [45, 'u1'], { rowCount: 1 });
  assert.equal(await left(untold.sql('buy', `${BUY}:31`, SET, [20, 'u1'], { rowCount: 1 }).response('buy'), 20), LOST, 'what it wrote itself before tells it nothing');
});

test('SELECT … FOR UPDATE waited for the other COMMIT, which was recorded only after it: nothing is lost', async () => {
  const add = 'UPDATE users SET coins = coins + 100 WHERE id = $1';
  /** `seen`: whether the page read the value before. `read`: what the locked read brought. */
  const race = (seen, read, { returned = false } = {}) => {
    const w = seen ? wallet(users(), 'me', 50) : users();
    w.request('daily', 'POST /api/daily', { click: 'Daily reward' }).tx('t1', 'begin').sql('daily', `${DAILY}:12`, returned ? `${add} RETURNING coins` : add, ['u1'], { tx: 't1', ...(returned ? { table: 'users', rows: [{ coins: 150 }] } : { rowCount: 1 }) });
    look(w.request('buy', 'POST /api/buy', { click: 'Buy' }).tx('t2', 'begin'), 'buy', `${BUY}:20`, read, { tx: 't2' }, ' FOR UPDATE');
    return w.tx('t1', 'commit').response('daily').sql('buy', `${BUY}:31`, SET, [read - 30, 'u1'], { rowCount: 1, tx: 't2' }).tx('t2', 'commit').response('buy');
  };
  for (const returned of [true, false]) assert.equal(await left(race(true, 150, { returned }), 120), 'no', 'it read 150, which only the other request can have written');
  assert.equal(await left(race(false, 150), 120), 'no', 'nobody knows what was there before');
  assert.equal(await left(race(true, 50), 20), LOST, 'a plain SELECT does not wait: it read the 50 that was there before');
});

test('two processes, and the one with the atomic write records it a little late: the value tells whether Buy saw it', async () => {
  const flow = (before, read, wait) => {
    const w = look(wallet(users(), 'me', before).request('daily', 'POST /api/daily', { click: 'Daily reward' }).request('buy', 'POST /api/buy', { click: 'Buy' }), 'buy', `${BUY}:20`, read);
    return w.wait(wait).sql('daily', `${DAILY}:12`, 'UPDATE users SET coins = coins + 100 WHERE id = $1', ['u1'], { rowCount: 1 }).response('daily')
      .sql('buy', `${BUY}:31`, SET, [read - 30, 'u1'], { rowCount: 1 }).response('buy');
  };
  assert.equal(await left(flow(50, 150, 5), 120), 'no', 'it read the 150 that the atomic write had left');
  assert.equal(await left(flow(50, 50, 5), 20), LOST, 'it read the 50 from before');
  assert.equal(await left(flow(50, 80, 1_500), 50), LOST, 'somebody had set 80 in psql, and the atomic write came long after the read');
});

test('one locked read did not see the other write because it came first: the other one waited, nothing is lost', async () => {
  const w = wallet(users(), 'me', 50).request('buy', 'POST /api/buy', { click: 'Buy' }).request('daily', 'POST /api/daily', { click: 'Daily reward' });
  look(w.tx('t2', 'begin'), 'buy', `${BUY}:20`, 50, { tx: 't2' }, ' FOR UPDATE').sql('buy', `${BUY}:31`, SET, [20, 'u1'], { rowCount: 1, tx: 't2' }).tx('t2', 'commit').response('buy');
  w.sql('daily', `${DAILY}:12`, 'UPDATE users SET coins = coins + 100 WHERE id = $1', ['u1'], { rowCount: 1 }).response('daily');
  assert.equal(await left(w, 120), 'no');
});

// ---- An app that reads a timestamp without a zone as UTC: `setTypeParser(1114, (text) => new Date(text + 'Z'))`

test('Postgres holds 09:00, the app read it as UTC in Istanbul: nothing has changed, and the write was seen', async () => {
  const MOVE = 'app/api/meetings/[id]/route.ts:9', asRead = '2026-12-27T12:00:00.000+03:00', shown = shownAs('12/27/2026, 12:00:00 PM', { origin: 'state', evidence: [inReact('starts_at', { id: 1, starts_at: '2026-12-27T09:00:00.000Z' })] });
  const meeting = () => world({ meetings: { id: 'int4!', starts_at: 'timestamp' } });
  const open = (w) => w.request('open', 'GET /api/meetings/1').sql('open', 'app/api/meetings/[id]/route.ts:4', 'SELECT id, starts_at FROM meetings WHERE id = $1', [1], { table: 'meetings', rows: [{ id: 1, starts_at: asRead }] }).response('open');
  const move = (w, to) => w.request('move', 'PUT /api/meetings/1', { click: 'Move' }).sql('move', MOVE, 'UPDATE meetings SET starts_at = $1 WHERE id = $2', [to, 1], { rowCount: 1 }).response('move');
  const say = async (w, ids, now) => { const { unseen, writerSeen, diagnoses } = await w.card(shown, ids, now); return [unseen, writerSeen, diagnoses.length]; };

  assert.deepEqual(await say(open(meeting()), ['open'], '2026-12-27 09:00:00.000'), ['no', false, 0], 'no write was seen, none is missing');
  assert.deepEqual(await say(open(move(meeting(), '2026-12-27T09:00:00.000Z')), ['move', 'open'], '2026-12-27 09:00:00.000'), ['no', true, 0], 'the write is the one that wrote it');
  assert.deepEqual(await say(open(meeting()), ['open'], '2026-12-27 09:30:00.000'), ['yes', false, 1], 'half an hour later is a change');
  const again = move(open(meeting()), '2026-12-27T09:00:00.000Z');
  assert.equal(await again.cause(shown.text, ['open', 'move'], '2026-12-27 09:00:00.000', shown), 'no', 'the same moment was written again');
});

// ---- The pages of fixtures/scenarios, as data: what their requests do, and what the page shows

const cents = (value) => `€${(value / 100).toFixed(2)}`;
const fetched = (key, row, id) => ({ origin: 'state', evidence: [inReact(key, row), ...(id ? [inAnswer(id, key, row)] : [])] });

const EVENTS = 'app/events/page.tsx:9', JOIN = 'app/api/events/[id]/join/route.ts:9';
/** /events: the server renders the page, and nothing asks for it again after a click on "Join". */
function events(going) {
  const w = world({ events: { id: 'int4!', title: 'text', going: 'int4' } });
  w.request('page', 'GET /events').sql('page', EVENTS, 'select "id", "title", "going" from "events" order by "events"."id" asc', [],
    { table: 'events', rows: [{ id: 1, title: 'Catan night', going }, { id: 2, title: 'Co-op Sunday', going: 3 }] }).response('page');
  return w.request('join', 'POST /api/events/1/join', { click: 'Join' })
    .sql('join', JOIN, 'update "events" set "going" = "events"."going" + 1 where "events"."id" = $1 returning "going"', [1], { table: 'events', rows: [{ going: going + 1 }] }).response('join');
}

test('E1 /events with 17 people: stale, with the line that wrote and the line that read; 7 is a single digit without a proof', async () => {
  const w = events(17);
  assert.equal(await w.cause('17', ['page', 'join'], 18, { origin: 'server' }), `stale: ${JOIN}`);
  const { read, source, prompt } = await w.card(shownAs('17', { origin: 'server' }), ['page', 'join'], 18);
  assert.deepEqual([`${read.site.file}:${read.site.line}`, source.read.cell.column, source.read.cell.key], [EVENTS, 'going', { id: '1' }]);
  assert.match(prompt, /^Likely cause: stale screen\. The page read this value with GET \/events\. POST \/api\/events\/1\/join then wrote: 18\. The screen still shows the old value\.$/m);
  for (const text of ['Catan night', 'Co-op Sunday', '3']) assert.equal(await w.cause(text, ['page', 'join'], text, { origin: 'server' }), 'no', text);
  assert.equal(await events(7).cause('7', ['page', 'join'], 8, { origin: 'server' }), 'no');
});

test('E2 /library: the row keeps a copy of the game in its state', async () => {
  const w = world({ games: { id: 'int4!', title: 'text', copies: 'int4' } }, { Game: ['games', { id: 'Int', title: 'String', copies: 'Int' }] });
  const azul = (copies) => ({ id: 1, title: 'Azul', copies }), other = { id: 2, title: 'Carcassonne', copies: 5 };
  const games = (id, copies) => w.request(id, 'GET /api/games').prisma(id, 'app/api/games/route.ts:4', 'Game', 'findMany', { orderBy: { id: 'asc' } }, [azul(copies), other]).response(id);
  games('list', 3);
  w.request('borrow', 'POST /api/games/1/borrow', { click: 'Borrow' })
    .prisma('borrow', 'app/api/games/[id]/borrow/route.ts:5', 'Game', 'update', { where: { id: 1 }, data: { copies: { decrement: 1 } } }, azul(2)).response('borrow');
  games('again', 2);
  const page = ['list', 'borrow', 'again'];
  assert.equal(await w.cause('3', page, 2, fetched('copies', azul(3))), 'stale: app/api/games/[id]/borrow/route.ts:5');
  assert.equal(await w.cause('5', page, 5, fetched('copies', other, 'again')), 'no');
});

test('E3 /tab: nothing is fetched after the POST', async () => {
  const w = world({ tabs: { id: 'text!', table_name: 'text', cups: 'int4', total_cents: 'int4' } }), t4 = { id: 't4', table_name: 'Table 4', cups: 2, total_cents: 640 };
  w.request('tab', 'GET /api/tab').sql('tab', 'app/api/tab/route.ts:6', 'SELECT id, table_name, cups, total_cents FROM tabs WHERE id = $1', ['t4'], { table: 'tabs', rows: [t4] }).response('tab');
  w.request('add', 'POST /api/tab', { click: 'Add a coffee' }).sql('add', 'app/api/tab/route.ts:11',
    'UPDATE tabs SET cups = cups + 1, total_cents = total_cents + $1 WHERE id = $2 RETURNING cups', [320, 't4'], { table: 'tabs', rows: [{ cups: 3 }] }).response('add');
  const page = ['tab', 'add'];
  assert.equal(await w.cause('2', page, 3, fetched('cups', t4)), 'stale: app/api/tab/route.ts:11');
  assert.equal(await w.cause(cents(640), page, 960, fetched('total_cents', t4)), 'stale: app/api/tab/route.ts:11');
  assert.equal(await w.cause('Table 4', page, 'Table 4', fetched('table_name', t4)), 'no');
});

test('E4 /menu: a cached list, a plain form, a full reload', async () => {
  const w = world({ menu_items: { id: 'int4!', name: 'text', price_cents: 'int4' } });
  w.request('before', 'GET /menu', { page: false }).sql('before', 'app/menu/page.tsx:8', 'select "id", "name", "price_cents" from "menu_items" order by "menu_items"."id" asc', [],
    { table: 'menu_items', as: { price_cents: 'priceCents' }, rows: [{ id: 1, name: 'Flat white', price_cents: 320 }, { id: 2, name: 'Cinnamon bun', price_cents: 275 }] }).response('before');
  w.request('save', 'POST /api/menu', { page: false }).sql('save', 'app/api/menu/route.ts:10', 'update "menu_items" set "price_cents" = $1 where "menu_items"."id" = $2', [350, 1], { rowCount: 1 }).response('save', 303);
  w.request('page', 'GET /menu').response('page');
  assert.equal(await w.cause(cents(320), ['page'], 350, { origin: 'server' }), 'stale: app/api/menu/route.ts:10');
  assert.equal((await w.card(shownAs(cents(320), { origin: 'server' }), ['page'], 350)).source.kind, 'cache');
  assert.equal(await w.cause(cents(275), ['page'], 275, { origin: 'server' }), 'no');
});

test('Y1 /wallet: Buy reads 50, the daily reward adds 100, Buy writes 20', async () => {
  const w = world({ wallets: { id: 'text!', owner: 'text', coins: 'int4' } }), wallet = (coins) => ({ id: 'm1', owner: 'Ada', coins });
  const read = (id, place, coins) => w.sql(id, place, 'select "id", "owner", "coins" from "wallets" where "wallets"."id" = $1', ['m1'], { table: 'wallets', rows: [wallet(coins)] });
  w.request('open', 'GET /api/wallet'); read('open', 'app/api/wallet/route.ts:6', 50).response('open');
  w.request('buy', 'POST /api/wallet/buy', { click: 'Buy' }); read('buy', 'app/api/wallet/buy/route.ts:11', 50);
  w.request('reward', 'POST /api/wallet/reward', { click: 'Daily reward' }).sql('reward', 'app/api/wallet/reward/route.ts:8', 'update "wallets" set "coins" = "wallets"."coins" + 100 where "wallets"."id" = $1', ['m1'], { rowCount: 1 }).response('reward');
  w.sql('buy', 'app/api/wallet/buy/route.ts:16', 'update "wallets" set "coins" = $1 where "wallets"."id" = $2', [20, 'm1'], { rowCount: 1 }).response('buy');
  w.request('again', 'GET /api/wallet'); read('again', 'app/api/wallet/route.ts:6', 20).response('again');
  const page = ['open', 'buy', 'reward', 'again'];
  assert.equal(await w.cause('20', page, 20, fetched('coins', wallet(20), 'again')), 'lost: app/api/wallet/buy/route.ts:16 over app/api/wallet/reward/route.ts:8');
  assert.equal(await w.cause('Ada', page, 'Ada', fetched('owner', wallet(20), 'again')), 'no');
});

test('Y2 /stamps: the page shows what the POST gave back', async () => {
  const w = world({ stamp_cards: { id: 'text!', holder: 'text', stamps: 'int4' } }, { StampCard: ['stamp_cards', { id: 'String', holder: 'String', stamps: 'Int' }] }), card = (stamps) => ({ id: 'c1', holder: 'Ada', stamps });
  const find = (id, place, stamps) => w.prisma(id, place, 'StampCard', 'findUnique', { where: { id: 'c1' } }, card(stamps));
  w.request('open', 'GET /api/stamps'); find('open', 'app/api/stamps/route.ts:4', 12).response('open');
  w.request('redeem', 'POST /api/stamps/redeem', { click: 'Redeem a free coffee' }); find('redeem', 'app/api/stamps/redeem/route.ts:9', 12);
  w.request('add', 'POST /api/stamps', { click: 'Add a stamp' }).prisma('add', 'app/api/stamps/route.ts:9', 'StampCard', 'update', { where: { id: 'c1' }, data: { stamps: { increment: 1 } } }, card(13)).response('add');
  w.prisma('redeem', 'app/api/stamps/redeem/route.ts:14', 'StampCard', 'update', { where: { id: 'c1' }, data: { stamps: 2 } }, card(2)).response('redeem');
  assert.equal(await w.cause('2', ['open', 'redeem', 'add'], 2, fetched('stamps', card(2), 'redeem')), 'lost: app/api/stamps/redeem/route.ts:14 over app/api/stamps/route.ts:9');
});

test('Y3 /tickets: the server renders the page again', async () => {
  const w = world({ shows: { id: 'text!', title: 'text', seats_left: 'int4' } });
  const page = (id, seats) => w.request(id, 'GET /tickets').sql(id, 'app/tickets/page.tsx:7', 'SELECT id, title, seats_left FROM shows WHERE id = $1', ['quiz'], { table: 'shows', rows: [{ id: 'quiz', title: 'Winter quiz night', seats_left: seats }] }).response(id);
  page('open', 18);
  w.request('book', 'POST /api/tickets/book', { click: 'Book 2 seats' }).sql('book', 'app/api/tickets/book/route.ts:7', 'SELECT seats_left FROM shows WHERE id = $1', ['quiz'], { table: 'shows', rows: [{ seats_left: 18 }] });
  w.request('release', 'POST /api/tickets/release', { click: 'Release 1 seat' }).sql('release', 'app/api/tickets/release/route.ts:4', 'UPDATE shows SET seats_left = seats_left + 1 WHERE id = $1', ['quiz'], { rowCount: 1 }).response('release');
  w.sql('book', 'app/api/tickets/book/route.ts:13', 'UPDATE shows SET seats_left = $1 WHERE id = $2', [16, 'quiz'], { rowCount: 1 }).response('book');
  page('again', 16);
  const said = (text) => w.cause(text, ['open', 'book', 'release', 'again'], text, { origin: 'server' });
  assert.deepEqual([await said('16'), await said('Winter quiz night')], ['lost: app/api/tickets/book/route.ts:13 over app/api/tickets/release/route.ts:4', 'no']);
});

test('Y4 /account: a new nickname writes the whole record back', async () => {
  const w = world({ accounts: { id: 'text!', nickname: 'text', points: 'int4' } }, { Account: ['accounts', { id: 'String', nickname: 'String', points: 'Int' }] });
  const account = (nickname, points) => ({ id: 'm1', nickname, points }), find = (id, place, row) => w.prisma(id, place, 'Account', 'findUnique', { where: { id: 'm1' } }, row);
  w.request('open', 'GET /api/account'); find('open', 'app/api/account/route.ts:7', account('Ada', 120)).response('open');
  w.request('save', 'POST /api/account', { click: 'Save' }); find('save', 'app/api/account/route.ts:15', account('Ada', 120));
  w.request('bonus', 'POST /api/account/bonus', { click: 'Claim bonus' }).prisma('bonus', 'app/api/account/bonus/route.ts:4', 'Account', 'update', { where: { id: 'm1' }, data: { points: { increment: 50 } } }, account('Ada', 170)).response('bonus');
  w.prisma('save', 'app/api/account/route.ts:18', 'Account', 'update', { where: { id: 'm1' }, data: account('DiceKing', 120) }, account('DiceKing', 120)).response('save');
  w.request('again', 'GET /api/account'); find('again', 'app/api/account/route.ts:7', account('DiceKing', 120)).response('again');
  const said = (text, key) => w.cause(text, ['open', 'save', 'bonus', 'again'], text, fetched(key, account('DiceKing', 120), 'again'));
  assert.deepEqual([await said('120', 'points'), await said('DiceKing', 'nickname')], ['lost: app/api/account/route.ts:18 over app/api/account/bonus/route.ts:4', 'no']);
});

const notSaved = async (w) => { const { diagnosis, request } = await w.last(); return diagnosis && `${diagnosis.reason}${request.rolledBack ? `, rolled back at ${request.rolledBack.line}` : ''}`; };

test('K1 to K4: why the last action saved nothing', async () => {
  const bookings = world({ bookings: { id: 'int4!', guest: 'text', phone: 'text' } }).request('book', 'POST /api/bookings', { click: 'Book' })
    .sql('book', 'app/api/bookings/route.ts:19', 'insert into "bookings" ("id", "guest", "phone") values (default, $1, default) returning "id", "guest", "phone"', ['Dora'],
      { error: { code: '23502', message: 'null value in column "phone" of relation "bookings" violates not-null constraint' } }).response('book', 500);
  assert.equal(await notSaved(bookings), 'error', 'K1');

  const profile = world({ members: { id: 'text!', handle: 'text', city: 'text' } }, { Member: ['members', { id: 'String', handle: 'String', city: 'String' }] }).request('save', 'POST /api/profile', { click: 'Save' })
    .prisma('save', 'app/api/profile/route.ts:14', 'Member', 'updateMany', { where: { handle: 'm1' }, data: { city: 'York' } }, { count: 0 }).response('save');
  assert.equal(await notSaved(profile), 'zero-rows', 'K2');

  const settings = world({ subscriptions: { id: 'text!', digest: 'text' } }).request('save', 'POST /settings', { click: 'Save' })
    .sql('save', 'app/settings/actions.ts:8', 'UPDATE subscriptions SET digest = $1 WHERE id = $2', ['daily', null], { rowCount: 0 }).response('save');
  assert.equal(await notSaved(settings), 'zero-rows', 'K3');

  const gift = world({ point_balances: { id: 'text!', points: 'int4' } }, { PointBalance: ['point_balances', { id: 'String', points: 'Int' }] }).request('send', 'POST /api/gift', { click: 'Send to Bruno' }).tx('t1', 'begin')
    .prisma('send', 'app/api/gift/route.ts:16', 'PointBalance', 'update', { where: { id: 'm1' }, data: { points: { decrement: 500 } } }, { id: 'm1', points: -400 }, { tx: 't1' }).tx('t1', 'rollback').response('send', 400);
  assert.equal(await notSaved(gift), 'error, rolled back at 16', 'K4');
});

test('S1 to S6, healthy: no cause anywhere', async () => {
  const jar = world({ jars: { id: 'text!', label: 'text', coins: 'int4' } }), tips = (coins) => ({ id: 'tips', label: 'Staff tip jar', coins });
  const look = (id, coins) => jar.request(id, 'GET /api/jar').sql(id, 'app/api/jar/route.ts:4', 'SELECT id, label, coins FROM jars WHERE id = $1', ['tips'], { table: 'jars', rows: [tips(coins)] }).response(id);
  look('open', 300);
  for (const id of ['one', 'two']) jar.request(id, 'POST /api/jar', { click: 'Tip for both of us' });
  for (const id of ['one', 'two']) jar.sql(id, 'app/api/jar/route.ts:9', 'UPDATE jars SET coins = coins + 100 WHERE id = $1', ['tips'], { rowCount: 1 }).response(id);
  look('again', 500);
  assert.equal(await jar.cause('500', ['open', 'one', 'two', 'again'], 500, fetched('coins', tips(500), 'again')), 'no', 'S3: two atomic writes at once');

  const cart = world({ cart_items: { id: 'int4!', name: 'text', price_cents: 'int4', quantity: 'int4' } }), dice = (quantity) => ({ id: 1, name: 'Dice set', price_cents: 850, quantity });
  const items = (id, quantity) => cart.request(id, 'GET /api/cart').sql(id, 'app/api/cart/route.ts:6', 'select "id", "name", "price_cents", "quantity" from "cart_items" order by "cart_items"."id" asc', [],
    { table: 'cart_items', as: { price_cents: 'priceCents' }, rows: [dice(quantity), { id: 2, name: 'Card sleeves', price_cents: 400, quantity: 3 }] }).response(id);
  items('open', 2);
  cart.request('more', 'POST /api/cart/1', { click: 'One more Dice set' }).sql('more', 'app/api/cart/[id]/route.ts:9', 'update "cart_items" set "quantity" = "cart_items"."quantity" + 1 where "cart_items"."id" = $1', [1], { rowCount: 1 }).response('more');
  items('again', 3);
  for (const [text, now, key] of [['3', 3, 'quantity'], ['€8.50', 850, 'priceCents'], ['Dice set', 'Dice set', 'name']]) {
    const { price_cents: priceCents, ...rest } = dice(3);
    assert.equal(await cart.cause(text, ['open', 'more', 'again'], now, fetched(key, { ...rest, priceCents }, 'again')), 'no', `S4: ${text}`);
  }
  const feedback = world({ feedback: { id: 'int4!', author: 'text', rating: 'int4', comment: 'text' } }), entry = { id: 1, author: 'Dora', rating: 5, comment: 'Great coffee' };
  feedback.request('send', 'POST /api/feedback', { click: 'Send' }).sql('send', 'app/api/feedback/route.ts:8', 'INSERT INTO feedback (author, rating, comment) VALUES ($1, $2, $3) RETURNING id, author, rating, comment', ['Dora', 5, 'Great coffee'],
    { table: 'feedback', rows: [entry] }).response('send', 201);
  feedback.request('stats', 'GET /api/feedback/stats', { click: 'Send' }).sql('stats', 'app/api/feedback/stats/route.ts:5', 'SELECT responses, average_rating FROM feedback_summary', [], { error: { code: '42P01', message: 'relation "feedback_summary" does not exist' } }).response('stats', 500);
  for (const key of ['author', 'rating', 'comment']) assert.equal(await feedback.cause(String(entry[key]), ['send', 'stats'], entry[key], fetched(key, entry, 'send')), 'no', `S6: ${key}`);
  assert.equal(await notSaved(feedback), null, 'S6: the feedback was saved, only the statistics failed');
});
