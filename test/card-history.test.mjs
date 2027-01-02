import test from 'node:test';
import assert from 'node:assert/strict';
import { shownAs } from './support/history.mjs';
import { allowed } from './support/speed.mjs';
import { actionView, cardPrompt, cardView } from '../dist/shared/sentences.js';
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

// What the server gives a component stays in its props for good. The component often copies it, `useState(order)`, and only the copy gets the new value.
const inProps = (more) => ({ origin: 'server', evidence: [inReact('status', order('pending'))], ...more });

test('the page holds the new value in a state of its own: a button, a tab or a heading that says "pending" is not stale', async () => {
  const w = shipped(), page = ['open', 'ship'], said = (more, now = 'shipped') => w.cause('pending', page, now, more);
  assert.equal(await said(inProps({ held: ['shipped'] })), 'no', 'a button that is written out');
  assert.equal(await said(inProps({ held: ['shipped'] }), undefined), 'no', 'the database gives no answer');
  assert.equal(await said({ origin: 'state', evidence: oldAnswer({ row: 'loose' }), held: ['shipped'] }), 'no', 'the tab of a filter');
  for (const held of [undefined, [], ['delivered', true, null, 12], 'shipped', [['shipped'], { status: 'shipped' }]]) assert.equal(await said(inProps({ held })), `stale: ${ORDERS}:14`, `the new value is nowhere: ${JSON.stringify(held)}`);
});

test('an order has left the filtered list: the word "pending" above the list names the filter and is not stale', async () => {
  const w = shipped(), stale = `stale: ${ORDERS}:14`, said = (evidence, origin = 'state') => w.cause('pending', ['open', 'ship'], 'shipped', { origin, evidence });
  assert.equal(await said(oldAnswer({ row: 'loose' })), 'no');
  assert.equal(await said(oldAnswer()), stale, 'the answer was this one order');
  assert.equal(await said([...oldAnswer({ row: 'loose' }), inReact('status', order('pending'), { row: 'loose' })]), stale, 'the list still has it');
  assert.equal(await said(oldAnswer({ row: 'loose' }), 'server'), stale, 'without React no row is tied to its text');
  // The filter from the address of the page is an object with one field, and a heading gets it as a prop.
  const param = inReact('status', { status: 'pending' }, { distance: 2 }), heading = inReact('text', { text: 'pending', size: 'big' }, { asProp: true });
  assert.equal(await said([heading, param, ...oldAnswer({ row: 'loose' })]), 'no', 'neither the prop nor the parameter is a row');
  assert.equal(await said([inReact('status', { status: 'pending', id: 12 }, { asProp: true }), ...oldAnswer({ row: 'loose' })]), stale, 'the props are the row');
  assert.equal(await said([heading, param]), stale, 'no answer had a list');
  assert.equal(await said([inReact('initialStatus', { initialStatus: 'pending' })]), stale, 'the server gave the status alone, and the component copied it');
  // A number can be a filter too: the bookings of room 12. The price: nothing is said after `setCoins(rows[0].coins)`, where the answer is a list of one row.
  const users = world({ users: { id: 'text!', coins: 'int4' } }).request('me', 'GET /api/me').sql('me', 'app/api/me/route.ts:5', 'SELECT id, coins FROM users WHERE id = $1', ['u1'], { table: 'users', rows: [{ id: 'u1', coins: 20 }] }).response('me')
    .request('buy', 'POST /api/buy', { click: 'Buy' }).sql('buy', 'app/api/buy/route.ts:9', 'UPDATE users SET coins = $1 WHERE id = $2', [5, 'u1'], { rowCount: 1 }).response('buy');
  assert.equal(await users.cause('20', ['me', 'buy'], 5, { origin: 'state', evidence: [inAnswer('me', 'coins', { id: 'u1', coins: 20 }, { row: 'loose' })] }), 'no');
  assert.equal(await users.cause('20', ['me', 'buy'], 5, { origin: 'state', evidence: [inAnswer('me', 'coins', { id: 'u1', coins: 20 })] }), 'stale: app/api/buy/route.ts:9', 'the answer was this one user');
});

test('the page has loaded the filtered list again without the order: the word "pending" above the list is not stale', async () => {
  const LIST = 'app/api/orders/route.ts:5', stale = `stale: ${ORDERS}:14`, param = inReact('status', { status: 'pending' });
  const load = (w, id, rows, { path = '/api/orders', line = LIST } = {}) => w.request(id, `GET ${path}`).sql(id, line, 'SELECT id, status, customer FROM orders WHERE status = $1', ['pending'], { table: 'orders', rows }).response(id);
  const ship = (w) => w.request('ship', 'PUT /api/orders/12', { click: 'Ship' }).sql('ship', `${ORDERS}:14`, 'UPDATE orders SET status = $1 WHERE id = $2', ['shipped', 12], { rowCount: 1 }).response('ship');
  const said = (w, evidence, ids = ['open', 'ship', 'again']) => w.cause('pending', ids, 'shipped', { origin: 'state', evidence });
  const reloaded = (more) => load(ship(load(orders(), 'open', [order('pending')])), 'again', [], more);
  assert.equal(await said(reloaded(), []), 'no', 'a state of its own');
  assert.equal(await said(reloaded(), [param]), 'no', 'a parameter of the address');
  assert.equal(await said(reloaded(), [inReact('status', order('pending'))]), stale, 'a panel beside the list still has the order');
  assert.equal(await said(reloaded({ path: '/api/stats' }), []), stale, 'another address');
  assert.equal(await said(reloaded({ line: 'app/api/orders/route.ts:30' }), []), stale, 'another query');
  assert.equal(await said(ship(load(orders(), 'open', [order('pending')])), [], ['open', 'ship']), stale, 'nobody loaded it again');
});

test('the server has made the filtered list again without the order: the word "pending" above the list is not stale', async () => {
  const LIST = 'lib/orders.ts:6', SHIP = 'app/orders/actions.ts:9', stale = `stale: ${SHIP}`;
  const list = (w, id, rows) => w.sql(id, LIST, 'SELECT id, status, customer FROM orders WHERE status = $1', ['pending'], { table: 'orders', rows });
  const ship = (w, id) => w.sql(id, SHIP, 'UPDATE orders SET status = $1 WHERE id = $2', ['shipped', 12], { rowCount: 1 });
  const open = () => list(orders().request('page', 'GET /orders'), 'page', [order('pending')]).response('page');
  const said = (w, ids, origin = 'server') => w.cause('pending', ids, 'shipped', { origin });
  // A server action answers with the page itself. Without `revalidatePath` it does not.
  const action = (w) => w.request('act', 'POST /orders', { click: 'Ship' });
  assert.equal(await said(list(ship(action(open()), 'act'), 'act', []).response('act'), ['page', 'act']), 'no', 'the action made the page again');
  assert.equal(await said(ship(action(open()), 'act').response('act'), ['page', 'act']), stale, 'the action forgot the page');
  assert.equal(await said(ship(list(action(open()), 'act', [order('pending')]), 'act').response('act'), ['page', 'act']), stale, 'the action read the list before it changed the order');
  const badge = { origin: 'server', evidence: [inReact('status', { status: 'pending' }, { asProp: true })] };
  assert.equal(await list(ship(action(open()), 'act'), 'act', []).response('act').cause('pending', ['page', 'act'], 'shipped', badge), 'no', 'the heading is a component of the browser');
  // All queries of this app go through one line. Nobody can tell what the second action asked for.
  const HELPER = 'lib/db.ts:3', shop = world({ users: { id: 'text!', coins: 'int4' } })
    .request('page', 'GET /shop').sql('page', HELPER, 'SELECT id, coins FROM users WHERE id = $1', ['u1'], { table: 'users', rows: [{ id: 'u1', coins: 20 }] }).response('page')
    .request('buy', 'POST /shop', { click: 'Buy' }).sql('buy', HELPER, 'UPDATE users SET coins = coins - 5 WHERE id = $1', ['u1'], { rowCount: 1 }).response('buy')
    .request('note', 'POST /shop', { click: 'Add note' }).sql('note', HELPER, 'SELECT 1').response('note');
  assert.equal(await shop.cause('20', ['page', 'buy', 'note'], 15, { origin: 'server' }), `stale: ${HELPER}`);
  const route = () => ship(open().request('put', 'PUT /api/orders/12', { click: 'Ship' }), 'put').response('put');
  assert.equal(await said(list(route().request('again', 'GET /orders'), 'again', []).response('again'), ['page', 'put', 'again']), 'no', 'router.refresh()');
  assert.equal(await said(list(route().request('other', 'GET /api/count'), 'other', []).response('other'), ['page', 'put', 'other']), stale, 'another address used the same line');
  assert.equal(await said(route(), ['page', 'put']), stale, 'nobody refreshed it');
});

test('the text is the React key of its place: an item of a list that the code wrote is not stale', async () => {
  const w = shipped(), page = ['open', 'ship'];
  assert.equal(await w.cause('pending', page, 'shipped', inProps({ rowHints: ['pending'], rival: true })), 'no');
  assert.equal(await w.cause(' pending ', page, 'shipped', inProps({ rowHints: ['12', 'pending'] })), 'no', 'further out');
  assert.equal(await w.cause('pending', page, 'shipped', inProps({ rowHints: ['12'] })), `stale: ${ORDERS}:14`, 'the row of the order');
});

test('the page took the new value, then somebody else changed it again: only the text that shows the order is stale', async () => {
  const w = change(shipped(), 'other', 'POST /api/admin/orders/12', 'delivered', { page: false }).response('other'), page = ['open', 'ship'];
  assert.equal(await w.cause('shipped', page, 'delivered', { origin: 'state', evidence: [inReact('status', order('shipped'))] }), `stale: ${ORDERS}:14`);
  assert.equal(await w.cause('pending', page, 'delivered', inProps({ held: ['shipped'] })), 'no', 'the button');
});

test('the new value in another form is the same value', async () => {
  for (const [type, before, after, stored, held] of [['int4', 30, 40, '40', 40], ['numeric', '19.90', '24.50', '24.50', 24.5], ['bool', true, false, 'false', false],
    ['timestamptz', '2026-12-27T09:00:00.000Z', '2026-12-28T09:00:00.000Z', '2026-12-28 09:00:00+00', '2026-12-28T09:00:00.000Z'], ['text', 'Bora', null, null, null]]) {
    const w = world({ things: { id: 'int4!', thing: type } }), thing = { id: 7, thing: before };
    w.request('open', 'GET /things/7').sql('open', 'app/things/page.tsx:4', 'SELECT id, thing FROM things WHERE id = $1', [7], { table: 'things', rows: [thing] }).response('open');
    w.request('save', 'PUT /api/things/7', { click: 'Save' }).sql('save', 'app/api/things/route.ts:9', 'UPDATE things SET thing = $1 WHERE id = $2 RETURNING thing', [after, 7], { table: 'things', rows: [{ thing: after }] }).response('save');
    const said = (more) => w.card(shownAs(String(before), { origin: 'server', evidence: [inReact('thing', thing)], ...more }), ['open', 'save'], stored);
    assert.deepEqual((await said({ held: [held] })).diagnoses, [], type);
    assert.deepEqual((await said({ held: [] })).diagnoses.map(({ kind }) => kind), ['stale'], `${type}, for comparison`);
  }
});

test('a row of a list that nobody refreshed is stale, although another row says the new value', async () => {
  const w = world({ orders: { id: 'int4!', status: 'text', customer: 'text' } }), other = { id: 13, status: 'shipped', customer: 'Bora' }, page = ['list', 'ship'];
  w.request('list', 'GET /api/orders').sql('list', `${ORDERS}:4`, 'SELECT id, status, customer FROM orders', [], { table: 'orders', rows: [order('pending'), other] }).response('list');
  change(w, 'ship', 'PUT /api/orders/12', 'shipped', { click: 'Ship' }).response('ship');
  const inRow = (row) => ({ origin: 'state', rowHints: [String(row.id)], evidence: [inReact('status', row, { row: 'bound' }), inAnswer('list', 'status', row, { row: 'bound' })] });
  assert.equal(await w.cause('pending', page, 'shipped', { ...inRow(order('pending')), held: [] }), `stale: ${ORDERS}:14`);
  assert.equal(await w.cause('shipped', page, 'shipped', { ...inRow(other), held: ['pending'] }), 'no');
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

test('"Free returns for 30 days" on the page of a product with 30 in stock: no cause on the card, in the text for the AI and in the X-ray, whatever happens to the stock', async () => {
  const products = () => world({ products: { id: 'int4!', name: 'text', stock: 'int4' } }).request('open', 'GET /api/products/4').sql('open', 'app/api/products/route.ts:6', 'SELECT id, name, stock FROM products WHERE id = $1', [4], { table: 'products', rows: [{ id: 4, name: 'Mug', stock: 30 }] }).response('open');
  const buy = (w, id, left) => w.request(id, 'POST /api/buy', { page: false }).sql(id, 'app/api/buy/route.ts:9', 'UPDATE products SET stock = $1 WHERE id = $2', [left, 4], { rowCount: 1 }).response(id);
  const row = { id: 4, name: 'Mug', stock: 30 }, shown = { evidence: [inReact('stock', row), inAnswer('open', 'stock', row)] }, fixed = { evidence: [inReact('stock', row)], literal: true };
  // Two people buy at the same time: both read 31, one writes 29, the other 30.
  const lost = products().request('one', 'POST /api/buy', { page: false }).request('two', 'POST /api/buy', { page: false });
  for (const id of ['one', 'two']) lost.sql(id, 'app/api/buy/route.ts:7', 'SELECT id, stock FROM products WHERE id = $1', [4], { table: 'products', rows: [{ id: 4, stock: 31 }] });
  buy(buy(lost, 'one', 29), 'two', 30).request('again', 'GET /api/products/4').sql('again', 'app/api/products/route.ts:6', 'SELECT id, name, stock FROM products WHERE id = $1', [4], { table: 'products', rows: [row] }).response('again');
  for (const [w, ids, now, cause] of [[buy(products(), 'there', 29), ['open'], 29, 'stale'], [lost, ['again'], 30, 'lost-update']]) for (const lang of ['en', 'tr']) {
    const real = await w.card(shownAs('30', { ...shown, evidence: shown.evidence.map((one) => ({ ...one, requestId: one.requestId && ids[0] })) }), ids, now, { lang });
    assert.deepEqual([real.source.kind, real.diagnoses.map(({ kind }) => kind)], ['strong', [cause]], cause);
    const healthy = await w.card(shownAs('30', fixed), ids, now, { lang, label: 'Free returns for' }), [mark] = await w.xray([shownAs('30', fixed)], ids);
    assert.deepEqual([healthy.source.kind, healthy.diagnoses, mark], ['weak', [], { kind: 'weak', stale: false }], cause);
    assert.doesNotMatch(healthy.prompt, /Likely cause|Olası neden|Bu nedeni|confirm this cause/);
  }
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

// ---- Under load an app drops rows: where the history knows that it lacks something, it names no cause
const GAP = { en: 'My history has gaps here, so I name no cause.', tr: 'Geçmişimde burada boşluk var, bu yüzden sebep söylemiyorum.' };
const purse = () => world({ wallets: { id: 'int4!', coins: 'int4' } });
const readWallet = (w, id, line, value) => w.sql(id, line, 'SELECT id, coins FROM wallets WHERE id = $1', [1], { table: 'wallets', rows: [{ id: 1, coins: value }] });
const writeWallet = (w, id, line, value) => w.sql(id, line, 'UPDATE wallets SET coins = $1 WHERE id = $2', [value, 1], { rowCount: 1 });
const walletText = (value, request) => shownAs(String(value), { evidence: [inAnswer(request, 'coins', { id: 1, coins: value })] });
/** What the card, the text for the AI and the X-ray say about the coins. */
async function verdictOn(w, value, ids, now, { reader = ids[0], ...more } = {}) {
  const shown = walletText(value, reader), said = [];
  for (const lang of ['en', 'tr']) {
    const card = await w.card(shown, ids, now, { lang, ...more }), { notes, causes } = cardView(card, lang);
    assert.equal(card.source.kind, 'strong');
    assert.deepEqual([notes.includes(GAP[lang]), causes.length], [card.prompt.split('\n').includes(GAP[lang]), card.diagnoses.length], card.prompt);
    said.push([...card.diagnoses.map(({ kind }) => kind), ...(notes.includes(GAP[lang]) ? ['gap'] : [])].join(' + ') || 'nothing');
  }
  assert.equal(said[0], said[1]);
  return said[0];
}

test('a purchase that read the balance again right before it wrote is no lost write, also if that read was dropped', async () => {
  // `again`: what became of the second read. `gap`: the request that dropped something.
  const buy = ({ again = true, gap } = {}) => {
    const w = purse().request('buy', 'POST /buy', { click: 'Buy' }).request('daily', 'POST /daily', { page: false });
    writeWallet(readWallet(readWallet(w, 'buy', 'buy.ts:3', 100), 'daily', 'daily.ts:3', 100), 'daily', 'daily.ts:4', 200).response('daily');
    if (again) readWallet(w, 'buy', 'buy.ts:5', 200);
    if (gap) w.dropped(gap);
    writeWallet(w, 'buy', 'buy.ts:6', 170).response('buy').request('me', 'GET /me');
    return readWallet(w, 'me', 'me.ts:2', 170).response('me');
  };
  assert.equal(await verdictOn(buy(), 170, ['me'], 170), 'nothing', 'everything has arrived');
  assert.equal(await verdictOn(buy({ again: false, gap: 'buy' }), 170, ['me'], 170), 'gap');
  assert.equal(await verdictOn(buy({ again: false, gap: 'daily' }), 170, ['me'], 170), 'lost-update', 'what the other request read does not matter');
  assert.equal(await verdictOn(buy({ again: false }), 170, ['me'], 170), 'lost-update', 'it never read the balance again');
  assert.equal(await verdictOn(buy({ gap: 'buy' }), 170, ['me'], 170), 'nothing', 'no cause was held back');
  assert.equal(await verdictOn(buy({ again: false, gap: 'buy' }), 170, ['me'], 999), 'stale', 'one cause is held back and another one is named');
});

test('the page has dropped what it read later: its text is not called stale, on the card and in the X-ray', async () => {
  const page = (gap) => {
    const w = readWallet(purse().request('one', 'GET /me'), 'one', 'me.ts:2', 100).response('one').request('buy', 'POST /buy', { click: 'Buy' });
    writeWallet(w, 'buy', 'buy.ts:6', 70).response('buy').request('two', 'GET /other');
    return (gap ? w.dropped('two') : w).response('two');
  };
  const ids = ['one', 'buy', 'two'];
  for (const [gap, said] of [[true, 'gap'], [false, 'stale']]) {
    assert.equal(await verdictOn(page(gap), 100, ids, 70), said);
    assert.deepEqual(await page(gap).xray([walletText(100, 'one')], ids), [{ kind: 'strong', stale: !gap }]);
  }
  assert.equal(await verdictOn(page(true), 100, ['one', 'buy'], 70), 'stale', 'the request that lacks something belongs to another page');
});

test('a write that does not say what it left: the text for the AI gives the current value too, and not as the result of that write', async () => {
  const says = async (lang, now, update = 'coins = coins - 1', more = {}) => {
    const w = readWallet(purse().request('me', 'GET /me'), 'me', 'me.ts:2', 41).response('me').request('buy', 'POST /buy', { click: 'Buy' }).sql('buy', 'buy.ts:6', `UPDATE wallets SET ${update} WHERE id = $1`, [1], { rowCount: 1, ...more }).response('buy');
    return (await w.card(walletText(41, 'me'), ['me', 'buy'], now, { lang })).prompt.split('\n').filter((line) => /^(Likely cause|Olası sebep|Current value|Şimdiki değer)/.test(line));
  };
  assert.deepEqual(await says('en', 40), ['Likely cause: stale screen. The page read this value with GET /me. POST /buy then wrote another value. Current value: 40. The screen still shows the old value.']);
  assert.deepEqual(await says('tr', 40), ['Olası sebep: ekran eski. Sayfa bu değeri GET /me ile okudu. Sonra POST /buy başka bir değer yazdı. Şimdiki değer: 40. Ekranda hâlâ eskisi duruyor.']);
  assert.deepEqual(await says('en', 40, 'coins = 40'), ['Likely cause: stale screen. The page read this value with GET /me. POST /buy then wrote: 40. The screen still shows the old value.'], 'the write says it itself');
  assert.doesNotMatch((await says('en', undefined)).join('\n'), /Current value/, 'the database did not answer');
  const w = readWallet(purse().request('me', 'GET /me'), 'me', 'me.ts:2', 41).response('me').request('buy', 'POST /buy', { click: 'Buy' }).sql('buy', 'buy.ts:6', 'UPDATE wallets SET coins = coins - 1 WHERE id = $1', [1], { rowCount: 1 }).response('buy')
    .request('bonus', 'POST /bonus').sql('bonus', 'bonus.ts:3', 'UPDATE wallets SET coins = 500 WHERE coins > $1', [3], { rowCount: 4 }).response('bonus');
  const { prompt } = await w.card(walletText(41, 'me'), ['me', 'buy', 'bonus'], 500);
  assert.deepEqual([prompt.match(/Current value: 500\./g).length, prompt.includes('I saw a write to this table but do not know which row: bonus.ts:3')], [1, true], 'said once, with the write that may have been the last one');
});

test('a lost write: the cause names the value that the card and the history name for the overwritten write', async () => {
  // Buy reads 50, the reward adds 100 without telling the result, Buy writes 20. `seen`: the page read the wallet in between.
  const say = async (lang, { seen = true, column = 'coins' } = {}) => {
    const w = world({ wallets: { id: 'int4!', [column]: 'int4' } });
    const read = (id, line, value) => w.sql(id, line, `SELECT id, ${column} FROM wallets WHERE id = $1`, [1], { table: 'wallets', rows: [{ id: 1, [column]: value }] });
    w.request('open', 'GET /me'); read('open', 'me.ts:2', 50).response('open');
    w.request('buy', 'POST /buy', { click: 'Buy' }); read('buy', 'buy.ts:3', 50);
    w.wait(400).request('daily', 'POST /daily', { click: 'Daily reward' }).sql('daily', 'daily.ts:4', `UPDATE wallets SET ${column} = ${column} + 100 WHERE id = $1`, [1], { rowCount: 1 }).response('daily');
    if (seen) { w.wait(400).request('mid', 'GET /me'); read('mid', 'me.ts:2', 150).response('mid'); }
    w.wait(400).sql('buy', 'buy.ts:6', `UPDATE wallets SET ${column} = $1 WHERE id = $2`, [20, 1], { rowCount: 1 }).response('buy');
    w.request('again', 'GET /me'); read('again', 'me.ts:2', 20).response('again');
    const card = await w.card(shownAs('20', { evidence: [inAnswer('again', column, { id: 1, [column]: 20 })] }), ['open', 'buy', 'daily', ...(seen ? ['mid'] : []), 'again'], 20, { lang });
    const { lines, causes } = cardView(card, lang), prompt = card.prompt.split('\n');
    return [lines.find(({ name }) => /^(Before|Önceki)$/.test(name)).text, causes[0].text[0], prompt.find((line) => line.includes('POST /daily')).trim(), prompt.find((line) => /^(Likely cause|Olası sebep)/.test(line))];
  };
  assert.deepEqual(await say('en'), ['150, "Daily reward", daily.ts:4', '"Buy" read 50, then "Daily reward" wrote 150.', '150  POST /daily  daily.ts:4', 'Likely cause: lost write. /buy overwrote the 150 written by /daily without seeing it.']);
  assert.deepEqual(await say('tr'), ['150, "Daily reward", daily.ts:4', '"Buy" 50 okudu, araya "Daily reward" girip 150 yazdı.', '150  POST /daily  daily.ts:4', 'Olası sebep: kayıp yazma. /daily 150 yazdı, /buy bunu görmeden üstüne yazdı.']);
  assert.deepEqual(await say('en', { column: 'pin' }), ['•••, "Daily reward", daily.ts:4', '"Buy" read •••, then "Daily reward" wrote •••.', '•••  POST /daily  daily.ts:4', 'Likely cause: lost write. /buy overwrote the ••• written by /daily without seeing it.']);
  assert.deepEqual(await say('en', { seen: false }), ['value not seen, "Daily reward", daily.ts:4', '"Buy" read 50, then "Daily reward" wrote another value.', 'value not seen  POST /daily  daily.ts:4', 'Likely cause: lost write. /buy overwrote the value written by /daily without seeing it.']);
});

test('a write that does not say what it left, and the value of now is known: the card and the history do not call the value unknown', async () => {
  const say = async (lang, { seen = false, column = 'coins' } = {}) => {
    const w = world({ wallets: { id: 'int4!', [column]: 'int4' } });
    const read = (id, value) => w.request(id, 'GET /me').sql(id, 'me.ts:2', `SELECT id, ${column} FROM wallets WHERE id = $1`, [1], { table: 'wallets', rows: [{ id: 1, [column]: value }] }).response(id);
    read('me', 50).wait(400).request('buy', 'POST /buy', { click: 'Buy' }).sql('buy', 'buy.ts:6', `UPDATE wallets SET ${column} = ${column} - 30 WHERE id = $1`, [1], { rowCount: 1 }).response('buy');
    if (seen) { w.wait(400); read('other', 20); }
    const card = await w.card(shownAs('50', { evidence: [inAnswer('me', column, { id: 1, [column]: 50 })] }), ['me', 'buy'], 20, { lang }), { lines, causes } = cardView(card, lang, card.later[0].at + 2_000), prompt = card.prompt.split('\n');
    return [lines.find(({ name }) => /^(Then|Sonra)$/.test(name)).text, causes[0].text[0], prompt.find((line) => line.includes('buy.ts:6')).trim(), prompt.find((line) => /^(Likely cause|Olası sebep)/.test(line))];
  };
  assert.deepEqual(await say('en'), ['value not seen, 2 s ago, "Buy", buy.ts:6', 'After the page read this value, the record changed to 20. The screen still shows the old value.', 'value not seen  POST /buy  buy.ts:6',
    'Likely cause: stale screen. The page read this value with GET /me. POST /buy then wrote another value. Current value: 20. The screen still shows the old value.']);
  assert.deepEqual(await say('tr'), ['değeri görmedim, 2 sn önce, "Buy", buy.ts:6', 'Sayfa bu değeri okuduktan sonra kayıt değişti: 20. Ekranda hâlâ eskisi duruyor.', 'değeri görmedim  POST /buy  buy.ts:6',
    'Olası sebep: ekran eski. Sayfa bu değeri GET /me ile okudu. Sonra POST /buy başka bir değer yazdı. Şimdiki değer: 20. Ekranda hâlâ eskisi duruyor.']);
  assert.deepEqual(await say('en', { seen: true }), ['20, 2 s ago, "Buy", buy.ts:6', 'After the page read this value, the record changed to 20. The screen still shows the old value.', '20  POST /buy  buy.ts:6',
    'Likely cause: stale screen. The page read this value with GET /me. POST /buy then wrote: 20. The screen still shows the old value.'], 'another page has read what it left');
  assert.doesNotMatch((await say('en', { seen: true, column: 'pin' })).join('\n'), /\b[25]0\b/);
});

test('an open stream, a slow request and a page that asks every two seconds keep their causes', async () => {
  const open = (limits) => readWallet(world({ wallets: { id: 'int4!', coins: 'int4' }, ticks: { id: 'int4!', count: 'int4' } }, {}, limits).request('one', 'GET /me'), 'one', 'me.ts:2', 100).response('one');
  for (const line of ['GET /events', 'POST /slow']) {
    const w = writeWallet(open().request('open', line).request('buy', 'POST /buy', { click: 'Buy' }), 'buy', 'buy.ts:6', 70).response('buy');
    assert.equal(await verdictOn(w, 100, ['one', 'open', 'buy'], 70), 'stale', line);
    assert.equal(await verdictOn(w, 100, ['one', 'open', 'buy'], 70, { late: true }), 'gap', 'the app is so busy that not everything has arrived');
    assert.equal(await verdictOn(w, 100, ['one', 'open', 'buy'], 70), 'stale', 'and now it has');
  }
  const w = open({ requests: 50 }), ids = ['one'];
  for (let i = 0; i < 400; i++) {
    ids.push(`tick ${i}`);
    w.request(`tick ${i}`, 'GET /ticks').sql(`tick ${i}`, 'ticks.ts:3', 'SELECT id, count FROM ticks', [], { table: 'ticks', rows: [{ id: 1, count: 1_000 + i }] }).response(`tick ${i}`);
    if (i % 20 === 0) await w.arrive();
  }
  writeWallet(w.request('buy', 'POST /buy', { click: 'Buy' }), 'buy', 'buy.ts:6', 70).response('buy');
  assert.equal(await verdictOn(w, 100, [...ids, 'buy'], 70), 'stale', 'after 400 more requests');
});

test('what a page asked for before it read the value may be forgotten, or be older than the tool: the value keeps its cause', async () => {
  const w = world({ wallets: { id: 'int4!', coins: 'int4' }, posts: { id: 'int4!', title: 'text' } }, {}, { requests: 50 }), before = [];
  for (let i = 0; i < 120; i++) {
    before.push(`post ${i}`);
    w.request(`post ${i}`, `GET /posts/${i}`).sql(`post ${i}`, 'posts.ts:3', 'SELECT id, title FROM posts WHERE id = $1', [i], { table: 'posts', rows: [{ id: i, title: `Post ${i}` }] }).response(`post ${i}`);
    if (i % 20 === 0) await w.arrive();
  }
  writeWallet(readWallet(w.request('one', 'GET /me'), 'one', 'me.ts:2', 100).response('one').request('buy', 'POST /buy', { click: 'Buy' }), 'buy', 'buy.ts:6', 70).response('buy');
  assert.equal(await verdictOn(w, 100, [...before, 'one', 'buy'], 70, { reader: 'one' }), 'stale');
  assert.equal(await verdictOn(w, 100, ['never heard of', 'one', 'buy'], 70, { reader: 'one' }), 'stale');
  assert.equal(await verdictOn(w, 100, ['one', 'buy', 'never heard of'], 70), 'gap', 'another process has answered it');
  assert.equal(await verdictOn(w, 100, ['one', 'buy', before[3]], 70), 'gap', 'asked for afterwards, and forgotten');
});

test('an action of which something was dropped is not called unsaved', async () => {
  const order = (build, status = 200) => build(world({ orders: { id: 'int4!', state: 'text' }, coupons: { id: 'int4!', used: 'bool' } }).request('order', 'POST /order', { click: 'Order' })).response('order', status);
  const none = (w, tx) => w.sql('order', 'order.ts:4', 'UPDATE coupons SET used = true WHERE id = $1', [9], { rowCount: 0, tx });
  const saves = (w, tx) => w.sql('order', 'order.ts:3', 'UPDATE orders SET state = $1 WHERE id = $2', ['new', 1], { rowCount: 1, tx });
  for (const [name, build, status] of [
    ['0 rows', (w) => none(w), 200], ['rolled back', (w) => saves(w.tx('t', 'begin'), 't').tx('t', 'rollback'), 200],
    ['a write failed', (w) => w.sql('order', 'order.ts:5', 'UPDATE coupons SET used = $1', [null], { error: { code: '23502', message: 'null value' } }), 200], ['500', (w) => w, 500]]) {
    const whole = await order(build, status).last(['order']);
    assert.equal(whole.diagnosis?.kind, 'not-saved', name);
    for (const lang of ['en', 'tr']) {
      const last = await order((w) => build(w.dropped('order')), status).last(['order'], '/', lang), { notes, causes } = actionView(last, lang);
      assert.deepEqual([last.diagnosis, causes, notes.at(-1), last.prompt.split('\n').includes(GAP[lang])], [null, [], GAP[lang], true], name);
      assert.equal(last.line, `"Order", POST /order, ${status}, ${lang === 'en' ? 'not all of it seen' : 'hepsi görülmedi'}`, name);
    }
  }
  const saved = await order((w) => saves(w.dropped('order'))).last(['order']);
  assert.deepEqual([saved.line, saved.diagnosis, actionView(saved, 'en').notes], ['"Order", POST /order, 200, 1 write seen', null, []]);
});

// ---- One click that sends several requests: all of them are the action
const checks = { code: '23514', message: 'new row for relation "orders" violates check constraint "paid"' };
const till = () => world({ orders: { id: 'int4!', status: 'text' }, logs: { id: 'int4!', text: 'text' }, stock: { id: 'int4!', left: 'int4' } });
/** Pay sends the payment and a line for the log, in this order. */
const pays = (pay, { track = 'POST /api/track', logs = (w) => w.sql('track', 'track.ts:2', 'INSERT INTO logs (text) VALUES ($1)', ['paid'], { rowCount: 1 }), status = 200, tracked = 200, first = 'pay' } = {}) => {
  const steps = { pay: (w, more) => { const paying = pay(w.request('pay', 'POST /api/pay', { click: 'Pay', ...more })); return status === null ? paying : paying.response('pay', status); }, track: (w, more) => logs(w.request('track', track, { click: 'Pay', ...more })).response('track', tracked) };
  return steps[first === 'pay' ? 'track' : 'pay'](steps[first](till()), { sameClick: true });
};
const marksPaid = (more) => (w) => w.sql('pay', 'pay.ts:9', 'UPDATE orders SET status = $1 WHERE id = $2', ['paid', 12], { rowCount: 1, ...more });
const nothing = (w) => w;
/** The corner, the card and the text for the AI about the last click. */
const clicked = async (w, lang = 'en') => { const last = await w.last(['pay', 'track'], '/shop', lang); return { ...last, view: actionView(last, lang) }; };

test('Pay writes the order and then a line for the log: both are named, whichever came first', async () => {
  const last = await clicked(pays(marksPaid()));
  assert.equal(last.line, '"Pay", POST /api/pay, 200, 1 write seen; POST /api/track, 200, 1 write seen');
  assert.deepEqual([last.view.title, last.view.lines, last.view.causes], ['"Pay", POST /api/pay, 200, 1 write seen', [{ name: 'Wrote to', text: 'orders table, pay.ts:9' },
    { name: 'Same click', text: 'POST /api/track, 200, 1 write seen' }, { name: 'Wrote to', text: 'logs table, track.ts:2' }], []]);
  assert.equal(last.prompt, `Last action: "Pay", POST /api/pay, 200 (page /shop)
Result: 1 write seen.
Wrote to: orders table, pay.ts:9
Same click: POST /api/track, 200, 1 write seen
Wrote to: logs table, track.ts:2
Task: Find the cause in the code, then fix it. Do not touch unrelated code.`);
  assert.equal((await clicked(pays(marksPaid(), { first: 'track' }))).line, '"Pay", POST /api/track, 200, 1 write seen; POST /api/pay, 200, 1 write seen');
});

test('the database refuses the payment and the log is written: the payment comes first, with its error, and is not called saved', async () => {
  const says = { en: ['Only part of this click was saved: POST /api/pay returned 500, I saw no write.', 'Same click: POST /api/track, 200, 1 write seen'],
    tr: ['Bu tıklamanın yalnız bir kısmı kaydedildi: POST /api/pay 500 döndü, yazma görmedim.', 'Aynı tıklama: POST /api/track, 200, 1 yazma görüldü'] };
  for (const [lang, [cause, other]] of Object.entries(says)) for (const first of ['pay', 'track']) {
    const last = await clicked(pays(marksPaid({ error: checks }), { status: 500, first }), lang), error = last.view.causes[0].text[0];
    assert.match(last.line, /^"Pay", POST \/api\/pay, 500, .*; POST \/api\/track, 200, 1 /);
    assert.ok(error.includes(checks.message) && error.endsWith('(pay.ts:9)'), error);
    assert.deepEqual([last.view.causes.map(({ title }) => title), last.view.lines.map(({ name, text }) => `${name}: ${text}`)[0]], [[cause], other]);
    const lines = last.prompt.split('\n');
    assert.deepEqual([lines[1], lines[2], lines[3]], [cause, error, other]);
  }
  const back = (w) => marksPaid({ tx: 't' })(w.tx('t', 'begin')).tx('t', 'rollback');
  assert.equal((await clicked(pays(back))).view.causes[0].title, 'Only part of this click was saved: POST /api/pay returned 200 and its write was rolled back (pay.ts:9).');
  assert.equal((await clicked(pays(marksPaid({ rowCount: 0 }), { status: 409 }))).view.causes[0].title, 'Only part of this click was saved: the write at pay.ts:9 changed 0 rows.');
  assert.equal((await clicked(pays(marksPaid({ error: checks })))).view.causes[0].title, 'Only part of this click was saved: POST /api/pay returned 200 but its write failed.');
});

test('the statistics fail and the payment is saved: the failure comes first, and the payment does not look unsaved', async () => {
  const silent = await clicked(pays(marksPaid(), { logs: nothing, tracked: 500 }));
  assert.equal(silent.line, '"Pay", POST /api/track, 500, no write seen; POST /api/pay, 200, 1 write seen');
  assert.deepEqual([silent.diagnosis, silent.view.causes], [null, []]);
  assert.doesNotMatch(silent.prompt, /not saved|only part/i);
  assert.match(silent.prompt, /^Same click: POST \/api\/pay, 200, 1 write seen\nWrote to: orders table, pay\.ts:9$/m);

  const refused = await clicked(pays(marksPaid(), { logs: (w) => w.sql('track', 'track.ts:2', 'INSERT INTO logs (text) VALUES ($1)', [null], { error: { code: '23502', message: 'null value in column "text"' } }), tracked: 500 }));
  assert.equal(refused.view.causes[0].title, 'Only part of this click was saved: POST /api/track returned 500, I saw no write.');
  assert.match(refused.prompt, /^Same click: POST \/api\/pay, 200, 1 write seen\nWrote to: orders table, pay\.ts:9$/m);
});

test('the log is written and the payment has no answer yet: the corner says so', async () => {
  const last = await clicked(pays(nothing, { status: null }));
  assert.equal(last.line, '"Pay", POST /api/track, 200, 1 write seen; POST /api/pay, still running');
  assert.deepEqual(last.view.causes, []);
});

test('two requests of one click fail: each one is named with its own error', async () => {
  const last = await clicked(pays(marksPaid({ error: checks }), { status: 500, logs: (w) => w.sql('track', 'track.ts:2', 'INSERT INTO logs (text) VALUES ($1)', [null], { error: { code: '23502', message: 'null value in column "text"' } }), tracked: 503 }));
  assert.equal(last.view.causes[0].title, 'Not saved: the request returned 500, I saw no write.');
  assert.ok(last.view.notes.includes('POST /api/track: Database error: null value in column "text" (track.ts:2)'), last.view.notes.join('\n'));
  assert.match(last.prompt, /^Same click: POST \/api\/track, 503, no write seen\nDatabase error: null value in column "text" \(track\.ts:2\)$/m);
});

test('of many requests of one click the corner names three that failed or wrote, the card six, and both stay small', async () => {
  const w = till();
  for (let i = 0; i < 40; i++) {
    w.request(`r${i}`, `POST /api/part/${i}`, { click: 'Upload', sameClick: i > 0 });
    if (i >= 30) w.sql(`r${i}`, 'part.ts:3', 'INSERT INTO logs (text) VALUES ($1)', ['x'], { rowCount: 1 });
    w.response(`r${i}`, i === 20 ? 500 : 200);
  }
  const last = await w.last([]), view = actionView(last, 'en');
  assert.equal(last.line, '"Upload", POST /api/part/20, 500, no write seen; POST /api/part/30, 200, 1 write seen; POST /api/part/31, 200, 1 write seen');
  assert.deepEqual(view.lines.filter(({ name }) => name === 'Same click').map(({ text }) => text), [30, 31, 32, 33, 34].map((i) => `POST /api/part/${i}, 200, 1 write seen`).concat('34 more requests'));
  assert.match(last.prompt, /^Same click: 34 more requests$/m);
  assert.match((await w.last([], '/', 'tr')).prompt, /^Aynı tıklama: 34 istek daha$/m);
  assert.ok(JSON.stringify(last).length < 8_000, `${JSON.stringify(last).length} characters`);
});

test('no request of the click shows a secret: not in its address, its error or its key', async () => {
  const TOKEN = 'q7Zk2mXv9LpR4tWn8sBd', w = pays(marksPaid({ error: checks }), { status: 500, track: `POST /api/track/${TOKEN}`,
    logs: (one) => one.sql('track', 'track.ts:2', 'INSERT INTO logs (text) VALUES ($1)', [TOKEN], { error: { code: '23505', message: `Key (text)=(${TOKEN}) already exists.` } }), tracked: 500 });
  const last = await w.last(['pay', 'track'], '/shop');
  assert.ok(!JSON.stringify(last).includes(TOKEN.slice(0, 8)), JSON.stringify(last));
  assert.match(last.prompt, /^Same click: POST \/api\/track\/•••, 500/m);

  // Only WHERE has seen this one, and only an error of the database that one.
  const door = await world({ invites: { token: 'text!', used: 'bool' } }).request('pay', 'POST /api/pay', { click: 'Pay' }).sql('pay', 'pay.ts:9', 'SELECT 1', [], { error: { code: 'P0001', message: 'the invite maple-leaf-door was used by 5b1c9d2e7f3a4b6c' } }).response('pay', 500)
    .request('track', 'POST /api/track', { click: 'Pay', sameClick: true }).sql('track', 'track.ts:2', 'UPDATE invites SET used = true WHERE token = $1', ['maple-leaf-door'], { rowCount: 0 })
    .sql('track', 'track.ts:3', 'SELECT 1', [], { error: { code: '22P02', message: `invalid input syntax for type uuid: "${TOKEN}"` } }).sql('track', 'track.ts:4', 'SELECT 1', [], { error: { code: 'P0001', message: `no ${TOKEN} here` } }).response('track', 500).last(['pay', 'track']);
  assert.ok(!JSON.stringify(door).includes('maple-leaf') && !JSON.stringify(door).includes(TOKEN.slice(0, 8)), door.prompt);
});

test('one request of the click has lost its writes under load: another one that failed without a write is not called unsaved', async () => {
  const last = await clicked(pays(nothing, { status: 500, logs: (w) => w.dropped('track') }));
  assert.deepEqual([last.diagnosis, last.view.notes.includes(GAP.en)], [null, true]);
  const refused = await clicked(pays(marksPaid({ error: checks }), { status: 500, logs: (w) => w.dropped('track') }));
  assert.equal(refused.view.causes[0]?.title, 'Not saved: the request returned 500, I saw no write.', 'the database refused it, whatever the other one did');
});

// ---- An app that reads a timestamp without a zone as UTC: `setTypeParser(1114, (text) => new Date(text + 'Z'))`

test('Postgres holds 09:00, the app read it as UTC in Istanbul: nothing has changed, and the write was seen', async (t) => {
  const { TZ } = process.env;
  t.after(() => { if (TZ === undefined) delete process.env.TZ; else process.env.TZ = TZ; });
  process.env.TZ = 'Europe/Istanbul';                        // the app and the tool run on one computer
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

  // Another part of the app leaves the clock as it is.
  const listed = (at) => meeting().request('list', 'GET /api/meetings').sql('list', 'lib/meetings.ts:7', 'SELECT id, starts_at FROM meetings', [], { table: 'meetings', rows: [{ id: 1, starts_at: at }] }).response('list');
  const before = async (at) => (await open(listed(at)).card(shown, ['list', 'open'], '2026-12-27 09:00:00.000')).before?.stored ?? null;
  assert.deepEqual([await before('2026-12-27T09:00:00.000+03:00'), await before('2026-12-26T09:00:00.000+03:00')], [null, '2026-12-26 09:00:00.000'], 'the same moment, and the day before');
});

// ---- Who changed it, if the history does not say: a write whose row is not known may have

const players = () => world({ users: { id: 'text!', name: 'text', coins: 'int4', level: 'int4' }, gifts: { id: 'int4!', user_id: 'text' } }, { User: ['users', { id: 'String', name: 'String', coins: 'Int', level: 'Int' }] });
const LOGIN = 'lib/auth.ts:12', BONUS = 'app/api/admin/bonus/route.ts:9';
const signIn = (w, id) => w.request('login', 'POST /api/auth/callback').prisma('login', LOGIN, 'User', 'upsert', { where: { id }, update: { name: 'Bora' }, create: { id, name: 'Bora' } }, { id, name: 'Bora', coins: 50, level: 1 }).response('login');
const gift = (w, id) => w.request('gift', 'POST /api/gift').sql('gift', 'app/api/gift/route.ts:8', 'WITH g AS (UPDATE users SET coins = 10 WHERE id = $1 RETURNING id) INSERT INTO gifts (user_id) SELECT id FROM g', [id], { rowCount: 1 }).response('gift');
const bonus = (w, column = 'coins') => w.request('bonus', 'POST /api/admin/bonus').sql('bonus', BONUS, `UPDATE users SET ${column} = 500 WHERE level >= $1`, [3], { rowCount: 4 }).response('bonus');
const buy = (w, set = 'coins - 30') => w.request('buy', 'POST /api/buy', { click: 'Buy' }).sql('buy', `${BUY}:31`, `UPDATE users SET coins = ${set} WHERE id = $1`, ['u1'], { rowCount: 1 }).response('buy');
/** What the card and the text for the AI say about the writer of the value and about the current one. */
async function told(w, coins, now, { ids = ['me', 'buy', 'again'], lang = 'en' } = {}) {
  await w.arrive();
  const card = await w.card(shownAs(String(coins), { origin: 'state', evidence: [inReact('coins', { id: 'u1', coins })] }), ids.filter((id) => w.store.request(id)), now, { lang });
  const { lines, notes } = cardView(card, lang), line = (name) => lines.find((one) => one.name === name)?.text.replace(/^(just now|\d+ .*? ago|0 s), /, '');
  if (notes.length && !card.diagnoses.length) assert.ok(card.prompt.includes(notes[0]), card.prompt);
  return { unseen: card.unseen, written: line('Written'), before: line('Before'), notes };
}
const UNKNOWN_ROW = `Current value: 500. I saw a write to this table but do not know which row: ${BONUS}`;

test('a write that surely went to another row is no suspect', async () => {
  for (const [name, write] of [['upsert', signIn], ['UPDATE inside of WITH', gift]]) {
    const other = wallet(write(wallet(players(), 'me', 50), 'u2'), 'again', 500);
    assert.deepEqual(await told(other, 500, 500), { unseen: 'no', written: 'not seen', before: '50, read with GET /api/me, app/api/me/route.ts:6', notes: [] }, `${name}: changed in Prisma Studio`);
    const after = write(wallet(buy(players(), '50'), 'again', 50), 'u2');
    assert.deepEqual(await told(after, 50, 500), { unseen: 'yes', written: `"Buy", ${BUY}:31`, before: undefined, notes: ['Current value: 500. I did not see this change.'] }, name);
  }
});

test('a write to the same row whose effect is not known is one, and the card does not say that the row is unknown', async () => {
  for (const [write, place] of [[signIn, LOGIN], [gift, 'app/api/gift/route.ts:8']]) {
    const w = () => write(wallet(players(), 'me', 50), 'u1');
    assert.deepEqual(await told(w(), 50, 500), { unseen: 'maybe', written: 'not seen', before: undefined, notes: [`Current value: 500. I saw a write to this row but do not know if it changed this value: ${place}`] });
    assert.deepEqual((await told(w(), 50, 500, { lang: 'tr' })).notes, [`Şimdiki değer: 500. Bu satıra bir yazma gördüm, bu değeri değiştirip değiştirmediğini bilmiyorum: ${place}`]);
  }
});

test('the key of a row has two columns', async () => {
  const line = { order_id: 7, no: 2, amount: 3 }, items = () => world({ order_items: { order_id: 'int4!', no: 'int4!', amount: 'int4' }, log: { id: 'int4!' } }).request('open', 'GET /api/orders/7')
    .sql('open', 'app/api/orders/[id]/route.ts:4', 'SELECT order_id, no, amount FROM order_items', [], { table: 'order_items', rows: [line] }).response('open');
  const unseen = async (no) => {
    const w = items().request('pack', 'POST /api/pack').sql('pack', 'app/api/pack/route.ts:6', 'WITH p AS (UPDATE order_items SET amount = 9 WHERE no = $1 AND order_id = $2) INSERT INTO log DEFAULT VALUES', [no, 7], { rowCount: 1 }).response('pack');
    return (await w.card(shownAs('3', { evidence: [inAnswer('open', 'amount', line)] }), ['open'], 9)).unseen;
  };
  assert.deepEqual([await unseen(2), await unseen(1)], ['maybe', 'yes']);
});

test('an atomic write, then an UPDATE for a whole level: Buy may not be the one who wrote the value', async () => {
  const after = (w, coins = 500) => wallet(w, 'again', coins), start = () => wallet(players(), 'me', 100);
  const unsure = { unseen: 'maybe', written: 'not seen', before: undefined, notes: [UNKNOWN_ROW] };          // Buy may have written it, so it is not named as the one before
  assert.deepEqual(await told(after(bonus(buy(start()))), 500, 500), unsure);
  assert.deepEqual(await told(after(bonus(buy(start(), '70'))), 500, 500), { ...unsure, before: `70, "Buy", ${BUY}:31` }, 'for comparison: a plain number');
  const sure = { unseen: 'no', written: `"Buy", ${BUY}:31`, before: '100, read with GET /api/me, app/api/me/route.ts:6', notes: [] };
  assert.deepEqual(await told(after(bonus(buy(start()), 'level'), 70), 70, 70), sure, 'another column');
  assert.deepEqual(await told(after(buy(bonus(start())), 470), 470, 470), { ...sure, before: undefined }, 'Buy came after it, and nobody knows what it found');
  assert.deepEqual(await told(after(buy(wallet(bonus(players()), 'me', 100)), 70), 70, 70), sure, 'the level came first, and the page read what it left');
  assert.deepEqual(await told(after(bonus(start())), 500, 500), { ...sure, unseen: 'maybe', written: 'not seen', notes: [UNKNOWN_ROW] }, 'only the level came in between, and it may be what changed the value');
  for (const text of ["INSERT INTO users (name) VALUES ('Bora')", 'DELETE FROM users WHERE level < 0']) {
    assert.deepEqual(await told(after(buy(start().request('other', 'POST /api/other').sql('other', BONUS, text, [], { rowCount: 1 }).response('other')), 70), 70, 70), sure, text);
  }
  assert.deepEqual(await told(bonus(after(buy(start()), 70)), 70, 70), sure, 'the page had read it before, and it is still the same');
  assert.deepEqual(await told(after(bonus(buy(start()))), 500, undefined), { ...unsure, unseen: 'no', notes: ['I could not read the current value.'] }, 'the database gives no answer');
  assert.deepEqual(await told(bonus(after(buy(start()), 70)), 70, 500), { ...sure, unseen: 'maybe', notes: [UNKNOWN_ROW] }, 'changed after the page read it');
  assert.deepEqual(await told(after(buy(start()), 70), 70, 500), { ...sure, unseen: 'yes', notes: ['Current value: 500. I did not see this change.'] }, 'the page read what Buy left, so somebody else did it');
});

const CART = 'app/api/cart/route.ts', PLUS = 'app/api/cart/plus/route.ts:9', PRISMA = { CartItem: ['cart_items', { id: 'Int', product: 'String', qty: 'Int' }] };
const mugs = (qty) => ({ id: 5, product: 'Mug', qty });
const showCart = (w, id, rows) => w.request(id, 'GET /api/cart').sql(id, `${CART}:5`, 'SELECT id, product, qty FROM cart_items ORDER BY id', [], { table: 'cart_items', rows }).response(id);
const plus = (w) => w.sql('plus', PLUS, 'UPDATE cart_items SET qty = qty + 1 WHERE id = $1', [5], { rowCount: 1 });
const cart = () => world({ cart_items: { id: 'int4!', product: 'text', qty: 'int4' } }, PRISMA);
/** Who wrote the number in the row of this item, and what the card is not sure about. */
const inCart = async (w, item, ids, now = item.qty) => {
  const card = await w.card(shownAs(String(item.qty), { origin: 'state', evidence: [inReact('qty', item, { row: 'bound' })], rowHints: [`item-${item.id}`] }), ids, now), { lines, notes } = cardView(card, 'en');
  return [lines.find(({ name }) => name === 'Written').text.replace(/^.*(ago|now|0 s), /, ''), card.unseen, ...notes];
};

test('an atomic write, then something happens to other rows of the table: the write keeps its value', async () => {
  const OTHER = 'app/api/cart/other/route.ts:12', by = `POST /api/cart/plus, ${PLUS}`;
  const flow = (step, sameRequest) => {
    const w = plus(cart().request('plus', 'POST /api/cart/plus'));
    if (!sameRequest) w.response('plus').request('other', 'POST /api/cart/other');
    step(w, sameRequest ? 'plus' : 'other');
    return showCart(w.response(sameRequest ? 'plus' : 'other'), 'list', [mugs(3)]);
  };
  const add = 'INSERT INTO cart_items (product, qty) VALUES ($1, 1)';
  for (const [name, step] of Object.entries({
    INSERT: (w, id) => w.sql(id, OTHER, add, ['Plate'], { rowCount: 1 }),
    'INSERT … ON CONFLICT DO NOTHING': (w, id) => w.sql(id, OTHER, `${add} ON CONFLICT DO NOTHING`, ['Plate'], { rowCount: 1 }),
    DELETE: (w, id) => w.sql(id, OTHER, 'DELETE FROM cart_items WHERE qty <= 0', [], { rowCount: 2 }),
    createMany: (w, id) => w.prisma(id, OTHER, 'CartItem', 'createMany', { data: [{ product: 'Plate', qty: 1 }, { product: 'Cup', qty: 1 }] }, { count: 2 }),
    deleteMany: (w, id) => w.prisma(id, OTHER, 'CartItem', 'deleteMany', { where: { qty: { lte: 0 } } }, { count: 2 }),
  })) for (const sameRequest of [false, true]) assert.deepEqual(await inCart(flow(step, sameRequest), mugs(3), ['list']), [by, 'no'], `${name}, ${sameRequest ? 'the same request' : 'another one'}`);
  for (const [name, step] of Object.entries({
    UPDATE: (w, id) => w.sql(id, OTHER, 'UPDATE cart_items SET qty = 9 WHERE product LIKE $1', ['M%'], { rowCount: 3 }),
    'INSERT … ON CONFLICT DO UPDATE': (w, id) => w.sql(id, OTHER, `${add} ON CONFLICT (product) DO UPDATE SET qty = cart_items.qty + 1`, ['Mug'], { rowCount: 1 }),
    updateMany: (w, id) => w.prisma(id, OTHER, 'CartItem', 'updateMany', { where: { product: 'Mug' }, data: { qty: 9 } }, { count: 3 }),
  })) assert.deepEqual(await inCart(flow(step, false), mugs(3), ['list']), ['not seen', 'maybe', `Current value: 3. I saw a write to this table but do not know which row: ${OTHER}`], name);
});

test('a new row without its id: the INSERT may have written it, but not a row that was there before', async () => {
  const plate = { id: 6, product: 'Plate', qty: 1 }, ADD = 'app/api/cart/add/route.ts:12', may = ['not seen', 'maybe', `Current value: 1. I saw a write to this table but do not know which row: ${ADD}`];
  const added = (render) => {
    const w = showCart(cart(), 'first', [mugs(2)]).request('add', 'POST /api/cart/add', { click: 'Add' }).sql('add', ADD, 'INSERT INTO cart_items (product, qty) VALUES ($1, 1)', ['Plate'], { rowCount: 1 });
    if (render) w.sql('add', `${CART}:5`, 'SELECT id, product, qty FROM cart_items ORDER BY id', [], { table: 'cart_items', rows: [mugs(2), plate] });
    return showCart(w.response('add'), 'again', [mugs(2), plate]);
  };
  for (const render of [false, true]) for (const [name, ids] of [['the same page', ['first', 'add', 'again']], ['loaded again', ['again']]]) {
    assert.deepEqual(await inCart(added(render), plate, ids), may, `the new row, ${name}`);
    assert.deepEqual(await inCart(added(render), mugs(2), ids), ['not seen', 'no'], `the old row, ${name}`);
    assert.deepEqual(await inCart(added(render), mugs(2), ids, 7), ['not seen', 'yes', 'Current value: 7. I did not see this change.'], `the old row, changed by psql, ${name}`);
  }
});

test('the request looks at the old rows and then adds one: the INSERT did not write the old ones', async () => {
  const plate = { id: 6, product: 'Plate', qty: 1 }, ADD = 'app/api/cart/add/route.ts:12', not = ['not seen', 'no'], may = (qty) => ['not seen', 'maybe', `Current value: ${qty}. I saw a write to this table but do not know which row: ${ADD}`];
  const look = (w, id, rows, tx) => w.sql(id, `${CART}:5`, 'SELECT id, product, qty FROM cart_items ORDER BY id', [], { table: 'cart_items', rows, tx });
  const insert = (w, tx) => w.sql('add', ADD, 'INSERT INTO cart_items (product, qty) VALUES ($1, 1)', ['Plate'], { rowCount: 1, tx });
  const rename = (w, tx) => w.sql('add', 'app/api/cart/add/route.ts:9', 'UPDATE cart_items SET product = $1 WHERE id = $2', ['Mug', 5], { rowCount: 1, tx });
  for (const tx of [null, 'tx']) {
    // What the request does, and then the list. Nobody has seen a row before.
    const flow = (...steps) => {
      const w = cart().request('add', 'POST /api/cart/add', { click: 'Add' });
      if (tx) w.tx(tx, 'begin');
      for (const step of steps) step(w, tx);
      if (tx) w.tx(tx, 'commit');
      return showCart(w.response('add'), 'list', [mugs(2), plate]);
    };
    const before = (w) => look(w, 'add', [mugs(2)], tx), after = (w) => look(w, 'add', [mugs(2), plate], tx), about = async (w, item) => inCart(w, item, ['add', 'list']), where = tx ? 'in a transaction' : 'without one';
    assert.deepEqual(await about(flow(before, insert), mugs(2)), not, `looked first, the old row, ${where}`);
    assert.deepEqual(await about(flow(before, insert), plate), may(1), `looked first, the new row, ${where}`);
    assert.deepEqual(await about(flow(insert, after), plate), may(1), `looked afterwards, the new row, ${where}`);
    assert.deepEqual(await about(flow(rename, insert), mugs(2)), not, `changed another cell of the old row first, ${where}`);
  }
  // Another request cannot see the new row before the COMMIT, so what it sees was there.
  const w = cart().request('add', 'POST /api/cart/add', { click: 'Add' }).tx('tx', 'begin');
  look(insert(w, 'tx').request('other', 'GET /api/cart'), 'other', [mugs(2)], null).response('other').tx('tx', 'commit').response('add');
  assert.deepEqual(await inCart(showCart(w, 'list', [mugs(2), plate]), mugs(2), ['add', 'list']), not, 'seen by another request between the INSERT and the COMMIT');
});

test('a row is gone: a DELETE for many rows may have done it, an INSERT or an UPDATE did not', async () => {
  const gone = async (text) => (await inCart(showCart(cart(), 'list', [mugs(0)]).request('other', 'POST /api/cart/other').sql('other', 'app/api/cart/other/route.ts:12', text, [], { rowCount: 2 }).response('other'), mugs(0), ['list'], 'gone')).slice(1);
  assert.deepEqual(await gone('DELETE FROM cart_items WHERE qty <= 0'), ['maybe', 'This row no longer exists. I saw a write to this table but do not know which row: app/api/cart/other/route.ts:12']);
  for (const text of ["INSERT INTO cart_items (product, qty) VALUES ('Cup', 1), ('Jug', 1)", "UPDATE cart_items SET qty = 1 WHERE product = 'Cup'"]) assert.deepEqual(await gone(text), ['yes', 'This row no longer exists. I did not see this change.'], text);
});

test('one DELETE took many rows, and the page still names one: it may be the receipt. Any other way to lose the row, or another value in it, is stale', async () => {
  const PAY = 'app/api/pay/route.ts:12', bought = mugs(2), many = ['DELETE FROM cart_items WHERE product <> $1', ['none']];
  const says = async (steps, now = 'gone') => {
    const w = steps(showCart(cart(), 'list', [bought]).request('pay', 'POST /api/pay', { click: 'Pay' })).response('pay');
    return w.cause('Mug', ['list', 'pay'], now, { origin: 'state', evidence: [inReact('product', bought, { row: 'bound' })], rowHints: ['5'] });
  };
  const removes = (rowCount) => (w) => w.sql('pay', PAY, ...many, { rowCount });
  assert.equal(await says(removes(3)), 'no');
  assert.equal(await says(removes(null)), 'no', 'nobody said how many');
  assert.equal(await says(removes(1)), 'stale: unseen', 'it took a single row');
  assert.equal(await says((w) => w.sql('pay', PAY, "UPDATE cart_items SET qty = 0 WHERE product <> 'none'", [], { rowCount: 3 })), 'stale: unseen', 'no DELETE');
  assert.equal(await says((w) => removes(3)(w.sql('pay', 'app/api/pay/route.ts:9', 'DELETE FROM cart_items WHERE id = $1', [5], { rowCount: 1 }))), 'stale: app/api/pay/route.ts:9', 'another DELETE named the row');
  assert.equal(await says((w) => w.sql('pay', PAY, 'DELETE FROM cart_items WHERE id = $1', [9], { rowCount: null })), 'stale: unseen', 'a DELETE of another row, and nobody said how many');
  assert.equal(await says(removes(3), 'Cup'), 'stale: unseen', 'the row is still there and holds something else');
  const older = showCart(cart().request('pay', 'POST /api/pay', { click: 'Pay' }).sql('pay', PAY, ...many, { rowCount: 3 }).response('pay'), 'list', [bought]);
  assert.equal(await older.cause('Mug', ['pay', 'list'], 'gone', { origin: 'state', evidence: [inReact('product', bought, { row: 'bound' })], rowHints: ['5'] }), 'stale: unseen', 'the page read the row after it');
});

test('the history had no room for all that the page read: the card says so, and not that the list was too long', async () => {
  const rows = (from) => Array.from({ length: 20 }, (_, i) => ({ id: from + i, name: `Player ${from + i}` }));
  const read = (w, id, from, options) => w.request(id, `GET /api/${id}`).sql(id, 'app/api/players/route.ts:4', 'SELECT id, name FROM players', [], { table: 'players', rows: rows(from), ...options }).response(id);
  const ask = async (cells, lang, name = 'Player 1', options) => {
    const w = read(read(world({ players: { id: 'int4!', name: 'text' } }, {}, { requests: 100, cells }), 'old', 1), 'new', 101, options);
    const card = await w.card(shownAs(name, { evidence: [inAnswer('old', 'name', { id: 1, name })] }), ['old', 'new'], undefined, { lang }), { notes } = cardView(card, lang);
    for (const note of notes) assert.ok(card.prompt.split('\n').includes(note), card.prompt);
    return [card.source.kind, card.truncated, card.incomplete, notes];
  };
  assert.deepEqual(await ask(60, 'en'), ['missing', true, true, ['I do not have everything the page read.']]);
  assert.deepEqual(await ask(60, 'tr'), ['missing', true, true, ['Sayfanın okuduklarının hepsi bende yok.']]);
  assert.deepEqual(await ask(1_000, 'en', 'Player 999', { truncated: true }), ['missing', true, false, ['I could only look at the first 200 rows of the list.']], 'a list with more rows than came');
  assert.deepEqual((await ask(1_000, 'en')).slice(0, 3), ['strong', false, false], 'room for all of it');
});

// ---- Not saved: the write that failed is named, not one that had nothing to change

const ADDRESSES = 'app/api/addresses/route.ts';
const addresses = () => world({ addresses: { id: 'int4!', user_id: 'text', city: 'text', is_default: 'bool' } }, { Address: ['addresses', { id: 'Int', user_id: 'String', city: 'String', is_default: 'Boolean' }] });
const saveAddress = (w) => w.request('save', 'POST /api/addresses', { click: 'Save' });
/** The first line and the cause, as the card and the text for the AI give them. */
async function lastOf(w, lang = 'en') {
  const last = await w.last(['save'], '/addresses', lang), [cause] = actionView(last, lang).causes;
  assert.ok(last.prompt.includes(cause.title), last.prompt);
  return [last.line, cause.title, ...cause.text];
}

test('the first address of a user: "unset the old default" changes 0 rows, then the INSERT fails', async () => {
  const nothing = 'UPDATE addresses SET is_default = false WHERE user_id = $1', insert = 'INSERT INTO addresses (user_id, city, is_default) VALUES ($1, $2, true)';
  const run = (error, tx) => {
    const w = tx ? saveAddress(addresses()).tx(tx, 'begin') : saveAddress(addresses());
    w.sql('save', `${ADDRESSES}:12`, nothing, ['u1'], { rowCount: 0, tx }).sql('save', `${ADDRESSES}:15`, insert, ['u1', null], { tx, error });
    return (tx ? w.tx(tx, 'rollback') : w).response('save', 500);
  };
  const missing = { code: '23502', message: 'null value in column "city" violates not-null constraint' }, twice = { code: '23505', message: 'duplicate key value violates unique constraint "addresses_pkey"' };
  for (const tx of ['t1', null]) for (const error of [missing, twice]) assert.deepEqual(await lastOf(run(error, tx)), ['"Save", POST /api/addresses, 500, no write seen',
    'Not saved: the request returned 500, I saw no write.', `Database error: ${error.message} (${ADDRESSES}:15)`]);
  assert.deepEqual(await lastOf(run(missing, 't1'), 'tr'), ['"Save", POST /api/addresses, 500, yazma görülmedi', 'Kayıt olmadı: istek 500 döndü, yazma görmedim.', `Veritabanı hatası: ${missing.message} (${ADDRESSES}:15)`]);
});

test('no write failed: the last one that changed 0 rows made the request fail', async () => {
  const guard = saveAddress(addresses()).sql('save', `${ADDRESSES}:12`, 'UPDATE addresses SET is_default = false WHERE user_id = $1', ['u1'], { rowCount: 0 })
    .sql('save', `${ADDRESSES}:19`, 'UPDATE addresses SET city = $1 WHERE id = $2', ['Bursa', 99], { rowCount: 0 }).response('save', 404);
  assert.deepEqual(await lastOf(guard), ['"Save", POST /api/addresses, 404, 0 rows changed', `Not saved: the write at ${ADDRESSES}:19 changed 0 rows.`]);

  // Prisma: a row that is not there is an error, too.
  const message = 'An operation failed because it depends on one or more records that were required but not found. No record was found for an update.';
  const prisma = saveAddress(addresses()).prisma('save', `${ADDRESSES}:12`, 'Address', 'updateMany', { where: { user_id: 'u1' }, data: { is_default: false } }, { count: 0 })
    .prisma('save', `${ADDRESSES}:19`, 'Address', 'update', { where: { id: 99 }, data: { city: 'Bursa' } }, null, { error: { code: 'P2025', message } }).response('save', 500);
  const [line, title] = await lastOf(prisma);
  assert.deepEqual([line, title], ['"Save", POST /api/addresses, 500, 0 rows changed', `Not saved: the write at ${ADDRESSES}:19 changed 0 rows.`]);
});

test('the app rolls everything back and still answers 200: not saved, with the line of the write', async () => {
  const buy = () => world({ orders: { id: 'int4!', status: 'text' } }).request('pay', 'POST /api/pay', { click: 'Pay' }).tx('t', 'begin')
    .sql('pay', 'app/api/pay/route.ts:9', 'UPDATE orders SET status = $1 WHERE id = $2', ['paid', 12], { rowCount: 1, tx: 't' });
  for (const [lang, line, text, task] of [
    ['en', '"Pay", POST /api/pay, 200, write rolled back', 'Not saved: the request returned 200 and its write was rolled back (app/api/pay/route.ts:9).', /^Task: First confirm this cause/m],
    ['tr', '"Pay", POST /api/pay, 200, yazma geri alındı', 'Kayıt olmadı: istek 200 döndü, yazma geri alındı (app/api/pay/route.ts:9).', /^Görev: Önce /m]]) {
    const last = await buy().tx('t', 'rollback').response('pay').last(['pay'], '/', lang);
    assert.deepEqual([last.line, last.diagnosis.reason, actionView(last, lang).causes], [line, 'rolled-back', [{ title: text, text: [] }]]);
    assert.ok(last.prompt.includes(text) && task.test(last.prompt), last.prompt);
  }
  // Why it was rolled back says more.
  const empty = await buy().sql('pay', 'app/api/pay/route.ts:14', 'UPDATE orders SET status = $1 WHERE id = $2', ['sent', 99], { rowCount: 0, tx: 't' }).tx('t', 'rollback').response('pay').last(['pay']);
  assert.deepEqual(actionView(empty, 'en').causes, [{ title: 'Not saved: the write at app/api/pay/route.ts:14 changed 0 rows.', text: [] }]);
  const saved = await buy().tx('t', 'commit').response('pay').last(['pay']);
  assert.deepEqual([saved.line, saved.diagnosis], ['"Pay", POST /api/pay, 200, 1 write seen', null]);
});

// ---- What the tool cannot see: a database that it does not watch, a server that runs without it

const CANNOT_SEE = { en: "I cannot see this app's database", tr: 'bu uygulamanın veritabanını göremiyorum' };
const FIND = { en: 'Task: Find the cause in the code, then fix it. Do not touch unrelated code.', tr: 'Görev: Sebebi koddan bul, sonra düzelt. İlgisiz koda dokunma.' };
const stockShop = (tables = null) => world(tables).request('open', 'GET /').response('open'), WATCHED = { products: { id: 'int4!', stock: 'int4' } };
const queries = (w, id, line) => w.request(id, line).sql(id, 'api/server.ts:7', 'SELECT id, stock FROM products', [], { table: 'products', rows: [{ id: 1, stock: 87 }] });
const seesQuery = (w) => queries(w, 'list', 'GET /api/products').response('list');
const buys = (w, status, { answered } = {}) => {
  w.request('buy', 'POST /api/buy', { click: 'Buy' });
  if (answered !== undefined) w.beyond('buy', { answered });
  return status === null ? w : w.response('buy', status);
};
/** All that the last action says: the line, the card without its title, the text for the AI. */
async function lastSaid(w, lang) {
  const last = await w.last(['open', 'list', 'buy'], '/', lang), { title, ...view } = actionView(last, lang);
  assert.equal(title, last.line);
  return { line: last.line, view, prompt: last.prompt };
}
const nothingElse = { lines: [], list: null, notes: [], causes: [] };

test('a database that is not watched: the order was stored and the mail failed. Nobody says "not saved", and a good save is not "no write seen"', async () => {
  for (const status of [500, 404, 200]) {
    assert.deepEqual(await lastSaid(buys(stockShop(), status), 'en'), { line: `"Buy", POST /api/buy, ${status}, ${CANNOT_SEE.en}`, view: nothingElse,
      prompt: `Last action: "Buy", POST /api/buy, ${status} (page /)\nResult: ${CANNOT_SEE.en}.\n${FIND.en}` });
    assert.deepEqual(await lastSaid(buys(stockShop(), status), 'tr'), { line: `"Buy", POST /api/buy, ${status}, ${CANNOT_SEE.tr}`, view: nothingElse,
      prompt: `Son işlem: "Buy", POST /api/buy, ${status} (sayfa /)\nSonuç: ${CANNOT_SEE.tr}.\n${FIND.tr}` });
  }
  assert.equal((await lastSaid(buys(stockShop(), null), 'en')).line, '"Buy", POST /api/buy, still running');
  assert.equal((await lastSaid(buys(seesQuery(stockShop(WATCHED)), 500), 'en')).view.causes[0].title, 'Not saved: the request returned 500, I saw no write.', 'a query of the app was seen');
  assert.equal((await lastSaid(buys(seesQuery(stockShop(WATCHED)), 200), 'en')).line, '"Buy", POST /api/buy, 200, no write seen');
});

const WITHOUT = {
  en: { data: 'The data comes from a server that runs without But Why. Put npx @dotgist/but-why in front of that command too.', request: 'This request went on to a server that runs without But Why. Put npx @dotgist/but-why in front of that command too.' },
  tr: { data: 'Veri, But Why olmadan çalışan bir sunucudan geliyor. O komutun başına da npx @dotgist/but-why ekle.', request: 'Bu istek, But Why olmadan çalışan bir sunucuya gitti. O komutun başına da npx @dotgist/but-why ekle.' },
};

test('the tool stands in front of only one of two terminals: the last action says so, and what to do', async () => {
  for (const known of [stockShop, () => seesQuery(stockShop(WATCHED))]) for (const status of [200, 500]) {
    assert.deepEqual(await lastSaid(buys(known(), status, { answered: true }), 'en'), { line: `"Buy", POST /api/buy, ${status}, went on to a server without But Why`,
      view: { ...nothingElse, notes: [WITHOUT.en.request] }, prompt: `Last action: "Buy", POST /api/buy, ${status} (page /)\n${WITHOUT.en.request}\n${FIND.en}` });
    assert.deepEqual(await lastSaid(buys(known(), status, { answered: true }), 'tr'), { line: `"Buy", POST /api/buy, ${status}, But Why olmadan çalışan bir sunucuya gitti`,
      view: { ...nothingElse, notes: [WITHOUT.tr.request] }, prompt: `Son işlem: "Buy", POST /api/buy, ${status} (sayfa /)\n${WITHOUT.tr.request}\n${FIND.tr}` });
  }
  assert.equal((await lastSaid(buys(stockShop(), null, { answered: true }), 'en')).line, '"Buy", POST /api/buy, still running');
});

test('the last action went on to such a server, but what it did itself was seen: that is what it says', async () => {
  const w = stockShop(WATCHED).request('buy', 'POST /api/buy', { click: 'Buy' }).beyond('buy')
    .sql('buy', 'api/server.ts:12', 'UPDATE products SET stock = $1 WHERE id = $2', [86, 1], { rowCount: 1 }).response('buy');
  const { line, view, prompt } = await lastSaid(w, 'en');
  assert.deepEqual([line, view.notes], ['"Buy", POST /api/buy, 200, 1 write seen', []]);
  assert.doesNotMatch(prompt, /without But Why/);
});

test('a connection that broke says nothing about the server behind it: it may have the tool and only start again', async () => {
  assert.equal((await lastSaid(buys(stockShop(), 500, { answered: false }), 'en')).line, `"Buy", POST /api/buy, 500, ${CANNOT_SEE.en}`);
  const { line, view, prompt } = await lastSaid(buys(seesQuery(stockShop(WATCHED)), 500, { answered: false }), 'en');
  assert.deepEqual([line, view], ['"Buy", POST /api/buy, 500, no write seen', nothingElse], 'and nobody knows whether it was saved');
  assert.doesNotMatch(prompt, /without But Why/);
});

test('a value from a server without the tool: the card and the text for the AI say so, and what to do', async () => {
  const ask = (w, lang, evidence = [inAnswer('stock', 'stock', { id: 1, stock: 41 })]) => w.card(shownAs('41', { evidence }), ['open', 'list', 'stock'], undefined, { label: 'Azul', lang });
  const fromBeyond = (w, options) => w.request('stock', 'GET /api/stock').beyond('stock', options).response('stock');
  const source = (card, lang = 'en') => cardView(card, lang).lines[0].text;
  for (const known of [stockShop, () => seesQuery(stockShop(WATCHED))]) {
    const en = await ask(fromBeyond(known()), 'en'), tr = await ask(fromBeyond(known()), 'tr');
    assert.deepEqual([en.source.kind, cardView(en, 'en').lines, cardView(tr, 'tr').lines], ['missing', [{ name: 'Source', text: WITHOUT.en.data }], [{ name: 'Kaynak', text: WITHOUT.tr.data }]]);
    assert.ok(en.prompt.startsWith(`Value on screen: 41 (page /, next to "Azul")\nSource: ${WITHOUT.en.data}\n`), en.prompt);
    assert.ok(tr.prompt.startsWith(`Ekrandaki değer: 41 (sayfa /, "Azul" yazısının yanında)\nKaynak: ${WITHOUT.tr.data}\n`), tr.prompt);
  }

  const noQuery = 'I have not seen this app use a database library that I watch yet: pg, postgres.js, mysql2, better-sqlite3, Drizzle on one of these, Prisma on Postgres, MongoDB with its driver or Mongoose, or supabase-js in the browser.', missing = 'I did not find this value in what the page read.';
  assert.equal(source(await ask(fromBeyond(stockShop()), 'en', [])), WITHOUT.en.data, 'nobody knows which answer had it, and nothing else on the page could');
  assert.equal(source(await ask(fromBeyond(seesQuery(stockShop(WATCHED))), 'en', [])), missing, 'it may have come from the other answer');
  assert.match(source(await ask(fromBeyond(seesQuery(stockShop(WATCHED))), 'en', [inAnswer('list', 'total', { total: 41 })])), /^This did not come from the database as it is/, 'it did');
  assert.equal(source(await ask(fromBeyond(stockShop(), { answered: false }), 'en')), noQuery, 'the connection broke');
  const both = queries(stockShop(WATCHED), 'stock', 'GET /api/stock').beyond('stock').response('stock');
  assert.doesNotMatch((await ask(both, 'en')).prompt, /without But Why/, 'the request asked the database too');
});

// ---- Secrets: what the page or a request on the card has met does not leave the collector, wherever it stands

const hides = (answer, secret) => assert.ok(!JSON.stringify(answer).includes(secret.slice(0, 12)), `${secret} in ${JSON.stringify(answer)}`);
const LIVE = 'sk-live-4f9a8b7c6d5e', LONG = 'sk-proj-Zr8mK2vQ9xT4bN7cW1yL5hJ3gF6dS0aPqRtUvXz', TOKEN = '8f3b2c1d9e4a7f60', PHRASE = 'correct horse battery staple and a quiet river lamp';

test('a secret as the label of the value', async () => {
  const list = (key) => world({ api_keys: { id: 'int4!', key: 'text', uses: 'int4' } }).request('list', 'GET /api/keys')
    .sql('list', 'app/api/keys/route.ts:5', 'SELECT id, key, uses FROM api_keys', [], { table: 'api_keys', rows: [{ id: 1, key, uses: 20 }] }).response('list');
  // The page cuts a label after 40 characters.
  for (const [key, label, safe] of [[LIVE, LIVE, '•••'], ['K7P2QX', 'K7P2QX', '•••'], [LONG, LONG.slice(0, 40), '•••'], [LIVE, `Key ${LIVE} (old)`, 'Key ••• (old)'],
    [LONG, `Production ${LONG}`.slice(0, 40), 'Production •••'], [LIVE, 'Requests today', 'Requests today'], ['K7P2QX', 'K7P2QX-B, second door', '•••, second door'],
    // Nothing but words: only the database says that these are secrets.
    [PHRASE, PHRASE.slice(0, 40), '•••'], [PHRASE, `Production ${PHRASE}`.slice(0, 40), 'Production •••'], [PHRASE, `correct hat? ${PHRASE}`.slice(0, 40), 'correct hat? •••']]) {
    const card = await list(key).card(shownAs('20', { evidence: [inAnswer('list', 'uses', { id: 1, key, uses: 20 })] }), ['list'], 20, { label, page: '/keys' });
    assert.deepEqual([card.source.kind, card.text, card.label], ['strong', '20', safe]);
    if (safe !== label) hides(card, key);
    assert.ok(card.prompt.includes(`"${safe}"`), card.prompt);
  }
});

test('two keys that begin alike: the label shows nothing of either', async () => {
  const keys = [LIVE, 'sk-live-0a1b2c3d4e5f', 'sk-live-0a1b2c3d4e5f-old'], rows = keys.map((key, i) => ({ id: i + 1, key, uses: 20 + i }));
  const w = world({ api_keys: { id: 'int4!', key: 'text', uses: 'int4' } }).request('list', 'GET /api/keys').sql('list', 'app/api/keys/route.ts:5', 'SELECT id, key, uses FROM api_keys', [], { table: 'api_keys', rows }).response('list');
  for (const [label, safe] of [...keys.map((key) => [key, '•••']), [`${keys[1]} or ${keys[0]}`.slice(0, 40), '••• or •••'], ['sk-live keys', 'sk-live keys']]) {
    const card = await w.card(shownAs('20', { evidence: [inAnswer('list', 'uses', rows[0], { row: 'bound' })] }), ['list'], 20, { label });
    assert.deepEqual([card.source.kind, card.label], ['strong', safe], label);
  }
});

test('a secret beside the value that the database never gave: the code has opened it, or it comes from another service', async () => {
  const list = () => world({ api_keys: { id: 'int4!', key: 'text', uses: 'int4' } }).request('list', 'GET /api/keys');
  const closed = list().sql('list', 'app/api/keys/route.ts:5', 'SELECT id, key, uses FROM api_keys', [], { table: 'api_keys', rows: [{ id: 1, key: 'v1.aesgcm.9f8e7d6c5b4a', uses: 20 }] }).response('list'), elsewhere = list().response('list');
  for (const [name, secret] of [['key', LIVE], ['apiKey', 'K7P2QX'], ['secret', 'quiet-river-lamp'], ['accessToken', 'abcdefghijklmnop'], ['key', LONG]]) {
    for (const [w, kind] of [[closed, 'strong'], [elsewhere, 'missing']]) for (const [label, safe] of [[secret.slice(0, 40), '•••'], ['Requests today', 'Requests today']]) {
      const card = await w.card(shownAs('20', { evidence: [inReact('uses', { id: 1, [name]: secret, uses: 20 })] }), ['list'], 20, { label, page: '/keys' });
      assert.deepEqual([card.source.kind, card.label], [kind, safe], `${name}: ${secret}`);
      hides(card, secret);
    }
  }
  // The name of a setting stands in a column called `key` too, and so does what a query has read as an ordinary name.
  const setting = await elsewhere.card(shownAs('20', { evidence: [inReact('value', { key: 'siteName', value: 20 })] }), ['list'], 20, { label: 'siteName' });
  assert.equal(setting.label, 'siteName');
  const feature = world({ features: { key: 'text!', uses: 'int4' } }).request('list', 'GET /api/features').sql('list', 'app/api/features/route.ts:4', 'SELECT key, uses FROM features', [], { table: 'features', rows: [{ key: 'checkout', uses: 20 }] }).response('list');
  assert.equal((await feature.card(shownAs('20', { evidence: [inAnswer('list', 'uses', { key: 'checkout', uses: 20 })] }), ['list'], 20, { label: 'checkout' })).label, 'checkout');
});

test('what looks like a key is hidden in a label, wherever it comes from', async () => {
  const open = () => world({ orders: { id: 'text!', number: 'text', total: 'int4' } }).request('list', 'GET /api/orders');
  const label = async (w, text) => (await w.card(shownAs('20'), ['list'], 20, { label: text })).label;
  for (const [text, safe = text] of [[LIVE, '•••'], ['Key sk_test_abcdefgh', 'Key •••'], ['Key: sk-1234567890ab (new)', 'Key: ••• (new)'], ['ghp_abcdefghijklmnop', '•••'], ['whsec_abcdefghijkl', '•••'],
    ['Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOi', 'Bearer •••'], [`Session ${TOKEN}`, 'Session •••'], ['id=a8f3k2m9x7q1z5b4 of Ali', '••• of Ali'],
    ['sk-learn course'], ['Task-1234567890'], ['Order 2026-12-27'], ['iPhone 15 Pro Max 256GB'], ['SKU AB12CD34'], ['Room 12B'], ['checkout-button']]) assert.equal(await label(open().response('list'), text), safe, text);

  // The number of an order looks like a token, but a query has read it as an ordinary text. The page may have cut it.
  const number = 'ORD-2026-A7F3-9B21', id = '3f2b8c1e-7d4a-4c1b-9e2f-1a2b3c4d5e6f', cut = `Invoice for ${id}`.slice(0, 40);
  for (const text of [`Order ${number}`, cut]) {
    const read = open().sql('list', 'app/api/orders/route.ts:4', 'SELECT id, number, total FROM orders', [], { table: 'orders', rows: [{ id, number, total: 20 }] }).response('list');
    assert.deepEqual([await label(read, text), await label(open().response('list'), text)], [text, text.replace(/\S+$/, '•••')], text);
  }

  for (const lang of ['en', 'tr']) {
    const last = await users().request('open', 'GET /api/me').sql('open', 'app/api/me/route.ts:4', 'SELECT id FROM users', [], { table: 'users', rows: [{ id: 'u1' }] }).response('open')
      .request('copy', 'POST /api/copy', { click: `Copy ${LIVE}` }).response('copy').last(['open', 'copy'], '/', lang);
    assert.ok(last.line.startsWith('"Copy •••", POST /api/copy, 200'), last.line);
    hides(last, LIVE);
    const w = users().request('save', 'POST /api/coins', { click: `Use ${LIVE}` }).sql('save', 'app/api/coins/route.ts:9', 'UPDATE users SET coins = $1 WHERE id = $2', [20, 'u1'], { rowCount: 1 }).response('save')
      .request('me', 'GET /api/me').sql('me', 'app/api/me/route.ts:4', 'SELECT id, coins FROM users', [], { table: 'users', rows: [{ id: 'u1', coins: 20 }] }).response('me');
    const card = await w.card(shownAs('20', { evidence: [inAnswer('me', 'coins', { id: 'u1', coins: 20 })] }), ['me'], 20, { lang });
    assert.equal(card.requests.save.label, 'Use •••');
    hides(card, LIVE);
  }
});

const people = (row, columns = 'id, name, pin, visits') => world({ people: { id: 'int4!', name: 'text', pin: 'text', visits: 'int4' } }).request('list', 'GET /api/people')
  .sql('list', 'app/api/people/route.ts:5', `SELECT ${columns} FROM people`, [], { table: 'people', rows: [{ id: 1, name: 'Ali', visits: 20, ...row }] }).response('list');
const visits = (w, more, now = 20) => w.card(shownAs('20', { evidence: [inAnswer('list', 'visits', { id: 1, visits: 20 })] }), ['list'], now, more);

test('a secret that a query read is hidden in the words of the page at any length and wherever it stands', async () => {
  const cut = 'The secret word that opens the door is swordfish'.slice(0, 40);
  assert.ok(cut.endsWith(' s') && 'The bridges of this town and their names'.length === 40);
  for (const [secret, text, safe = text] of [
    ['hunter2', 'Password: hunter2', 'Password: •••'], ['hunter2', 'Copy hunter2', 'Copy •••'], ['hunter2', '(hunter2)', '(•••)'], ['hunter2', 'hunter2, hunter2!', '•••, •••!'],
    ['4821', 'Ali, PIN 4821', 'Ali, PIN •••'], ['ABC-123', 'Code ABC-123', 'Code •••'], ['7Q', 'Door 7Q', 'Door •••'],
    // Two elements side by side make one word. What is left of a word would tell the rest.
    ['hunter2', 'Copyhunter2', '•••'], ['hunter2', 'hunter2hunter', '•••'], ['dragon', 'Copydragon now', '••• now'],
    // The page writes it in another way.
    ['abc-123x', 'Code ABC-123X of Ali', 'Code ••• of Ali'], ['4242424242424242', 'Card 4242 4242 4242 4242 of Ali', 'Card ••• of Ali'], ['TR33 0006 1005 1978', 'To TR33000610051978', 'To •••'],
    ['quiet  river\nlamp', 'Phrase quiet river lamp', 'Phrase •••'], ['ab+c/d', 'https://a.com/?t=ab%2Bc%2Fd', 'https://a.com/?t=•••'], ['a"b\\c9', 'JSON {"pin":"a\\"b\\\\c9"}', 'JSON {"pin":"•••"}'], ['!Tr0ub4dor&3!', 'Password: !Tr0ub4dor&3', 'Password: •••'],
    // The page cuts a label after 40 letters.
    ['swordfish', cut, cut.replace(/s$/, '•••')], ['hunter2', 'The password of this account is: hunter2'.slice(0, 40), 'The password of this account is: •••'], ['hunter2', 'The password of the new account: hunter2'.slice(0, 37), 'The password of the new account: hunt'],
    ['swordfish', 'The bridges of this town and their names'],
    // Nothing of these is the secret.
    ['7Q', '7Quarters, room 17Q'], ['hunter2', 'Hunters'], ['4821', 'Room 482, 1 bed'], ['swordfish', 'Fresh swords'], ['', 'Visits'], ['true', 'It is true, 1 of 1'], ['1', 'Visits of floor 1']]) {
    const w = people({ pin: secret }).request('save', 'POST /api/visits', { click: text }).sql('save', 'app/api/visits/route.ts:9', 'UPDATE people SET visits = 20 WHERE id = $1', [1], { rowCount: 1 }).response('save');
    const card = await visits(w, { label: text }), last = await w.last(['list', 'save'], '/');
    assert.deepEqual([card.source.kind, card.label, last.request.label], ['strong', safe, safe], `${secret} in ${text}`);
    assert.ok(card.prompt.includes(`next to "${safe}"`) && last.prompt.includes(`"${safe}", POST`) && last.line.startsWith(`"${safe}", POST`), card.prompt + last.prompt);
  }
});

test('a secret is also hidden as Python writes it: in JSON, as the repr of a text, and as bytes', async () => {
  // As json.dumps and repr of Python 3.15 and 3.11 write them. Other tools write the digits of \u015e in capitals.
  const hidden = [['Şifre-gizli', String.raw`{"visits": 641, "password": "\u015eifre-gizli"}`], ['Şifre-gizli', String.raw`{"password": "\u015Eifre-gizli"}`], ['kedi ş ürkek', String.raw`["kedi \u015f \u00fcrkek"]`], ['gül😀bahçe', String.raw`"g\u00fcl\ud83d\ude00bah\u00e7e"`],
    ['gül😀bahçe', String.raw`"g\u00FCl\uD83D\uDE00bah\u00E7e"`], ['it\'s "ok" now', String.raw`ValueError: 'it\'s "ok" now'`], ['ş\'"\\bahçe', String.raw`ValueError: 'ş\'"\\bahçe'`], ['bah\uface', String.raw`"bah\uface"`], ['bah\uface', String.raw`"bah\uFACE"`], ['say "a\\b" twice', String.raw`ValueError: 'say "a\\b" twice'`], ['ab\u00a0cd\u200bef', String.raw`KeyError: 'ab\xa0cd\u200bef'`],
    ['Şifre-gizli', String.raw`got b'\xc5\x9eifre-gizli'`], ['gül😀"\'bahçe', String.raw`got b'g\xc3\xbcl\xf0\x9f\x98\x80"\'bah\xc3\xa7e'`], ['8f02415cff27', String.raw`got b"\x8f\x02A\\\xff'"`]];
  for (const [secret, text] of hidden) {
    const w = people({ pin: secret }), { error } = (await visits(w, {}, { error: text })).now;
    assert.ok(error.includes('•••') && !/gizli|kedi|rkek|bah|uface|now|twice|xa0cd|200bef|x8f|xff/i.test(error), `${secret} in ${text}: ${error}`);
  }
  // Bytes that are all letters have been found as a text before, and a number is no name for other letters.
  for (const [secret, text] of [['414243', 'ABC of Ali'], ['12345678', '4Vx of Ali'], ['Şifre-gizli', 'u015e is the sign of S']]) assert.equal((await visits(people({ pin: secret }), {}, { error: text })).now.error, text);
  // The row of a list that was read has it in its JSON.
  const config = String.raw`{"visits": 641, "password": "\u015eifre-gizli", "theme": "dark"}`, w = world({ people: { id: 'int4!', visits: 'int4', config: 'text' } }).request('list', 'GET /api/people')
    .sql('list', 'app.py:5', 'SELECT id, visits, config FROM people', [], { table: 'people', rows: [{ id: 1, visits: 20, config }] }).response('list');
  const card = await w.card(shownAs(config, { evidence: [inAnswer('list', 'config', { id: 1, visits: 20, config })] }), ['list'], config);
  assert.ok(!/ifre-gizli/.test(JSON.stringify(card)) && card.prompt.includes('"password": "•••", "theme": "dark"'), card.prompt);
});

test('a key or a password that stands beside the value is hidden everywhere, whatever its length', async () => {
  for (const [name, secret, text, safe] of [['password', 'hunter2', 'Password: hunter2', 'Password: •••'], ['pin', 4821, 'PIN 4821', 'PIN •••'], ['access_code', 'ABC-123', 'Code ABC-123', 'Code •••'], ['pin', 1, 'Floor 1', 'Floor 1']]) {
    const w = people({ pin: 'v1.aesgcm.9f8e7d6c5b4a' }), siblings = { id: 1, visits: 20, [name]: secret };
    const card = await w.card(shownAs('20', { evidence: [inAnswer('list', 'visits', siblings)] }), ['list'], { error: `no row for ${text}` }, { label: text, page: `/people/${secret}` });
    assert.deepEqual([card.label, card.now.error, card.page], [safe, `no row for ${safe}`, secret === 1 ? '/people/1' : '/people/•••'], name);
  }
});

test('no text of the card and of the text for the AI holds a secret, wherever it comes from', async () => {
  for (const secret of ['hunter2', '4821', LIVE]) {
    const row = { id: 1, name: 'Ali', pin: secret, visits: 20 };
    /** Every string that the page, the app or the database chooses, one after the other. */
    const places = {
      label: (w) => visits(w, { label: `Of ${secret}` }),
      page: (w) => visits(w, { page: `/people/${secret}` }),
      'part of the page': (w) => visits(w, { page: `/people/of-${secret}` }),
      path: (w) => visits(w.request('list', `GET /api/people/${secret}`).sql('list', 'app/api/people/route.ts:5', 'SELECT id, pin, visits FROM people', [], { table: 'people', rows: [{ id: 1, pin: secret, visits: 20 }] }).response('list')),
      'the error of the reader': (w) => visits(w, {}, { error: `no connection as ${secret}` }),
      'the text on screen': (w) => w.card(shownAs(`PIN: ${secret}`), ['list']),
      'a name in an answer': (w) => w.card(shownAs('88', { evidence: [inAnswer('list', secret, { [secret]: 88 })] }), ['list']),
      'another cell': (w) => w.sql('list', 'app/api/people/route.ts:6', 'SELECT id, name, visits FROM people', [], { table: 'people', rows: [{ id: 2, name: `Ayse ${secret}`, visits: 3 }] }).card(shownAs('77'), ['list']),
      button: (w) => w.request('save', 'POST /api/visits', { click: `Copy ${secret}` }).response('save').last(['list', 'save'], `/${secret}`),
      'an error': (w) => w.request('save', 'POST /api/visits', { click: 'Save' }).sql('save', 'b.ts:9', 'UPDATE people SET visits = $1', [secret], { error: { code: '22P02', message: `invalid input syntax for type integer: "${secret}"` } }).response('save', 500).last(['list', 'save']),
      'an error that is cut after 200 letters': (w) => w.request('save', 'POST /api/visits', { click: 'Save' })
        .sql('save', 'b.ts:9', 'UPDATE people SET visits = $1', [secret], { error: { code: '22P02', message: `${'x '.repeat(98)}${secret}` } }).response('save', 500).last(['list', 'save']),
      'a text that is cut after 200 letters': (w) => w.card(shownAs(`${'x '.repeat(98)}${secret}`), ['list']),
    };
    for (const [place, ask] of Object.entries(places)) {
      const answer = await ask(people(row)), all = JSON.stringify([answer, answer.prompt, answer.line ? actionView(answer, 'en') : cardView(answer, 'en')]);
      for (let length = secret.length; length > 2; length--) assert.ok(!all.includes(secret.slice(0, length)), `${place}: ${secret.slice(0, length)} in ${all}`);
      assert.ok(all.includes('•••'), `${place}: ${all}`);
    }
  }
});

test('what the database gave from another column stays readable, although it is as short as a secret', async () => {
  const w = people({ id: 12, pin: '12', visits: 12 }).request('open', 'GET /api/people/3').sql('open', 'app/api/people/route.ts:7', 'SELECT id, visits FROM people WHERE id = 3', [], { table: 'people', rows: [{ id: 3, visits: 12 }] }).response('open');
  const card = await w.card(shownAs('12', { evidence: [inAnswer('list', 'visits', { id: 12, visits: 12 })] }), ['list'], 12);
  assert.deepEqual([card.source.kind, card.text, card.source.read.cell.key, card.source.read.value, card.now], ['strong', '12', { id: '12' }, 12, { stored: '12' }]);
  // Three letters are no accident any more. A number is one too.
  const longer = await people({ id: 482, pin: '482', visits: 4482 }).card(shownAs('4482', { evidence: [inAnswer('list', 'visits', { id: 482, visits: 4482 })] }), ['list'], 4482);
  assert.deepEqual([longer.source.read.cell.key, longer.text, longer.source.read.value], [{ id: '•••' }, '4482', 4482]);
  const same = await people({ pin: '4482', visits: 4482 }).card(shownAs('4,482', { evidence: [inAnswer('list', 'visits', { id: 1, visits: 4482 })] }), ['list'], 4482);
  assert.deepEqual([same.source.kind, same.source.read.value, same.source.read.stored, same.now], ['strong', '•••', '•••', { stored: '•••' }]);
  // What the database, the code and the tool call something is no value.
  const names = await world({ strong: { id: 'int4!', password: 'text', local: 'int4' } }).request('list', 'GET /api/list').sql('list', 'app/api/list/route.ts:5', 'SELECT id, password, local FROM strong', [], { table: 'strong', rows: ['strong', 'local', 'list', 'public', 'GET'].map((password, id) => ({ id, password, local: 20 + id })) }).response('list')
    .card(shownAs('20', { evidence: [inAnswer('list', 'local', { id: 0, local: 20 })] }), ['list'], 20);
  assert.deepEqual([names.source.kind, names.source.read.cell.table, names.source.read.cell.column, names.requests.list.method, names.requests.list.path], ['strong', 'strong', 'local', 'GET', '/api/•••']);
  assert.match(names.prompt, /^Source: strong\.local, id = 0 \(strong match\)$/m);
});

test('the number of a row is no secret, although its column is called like one', async () => {
  for (const [column, number, isShown] of [['session_id', 12, true], ['customer_key', 482, true], ['key', 3, true], ['pin', 12, false], ['session_id', 4821, false], ['access_code', 482, false]]) {
    const row = { id: 7, [column]: number, visits: 20 }, w = world({ bookings: { id: 'int4!', [column]: 'int4', visits: 'int4' } }).request('list', 'GET /api/list');
    for (const [source, read] of [['strong', w.sql('list', 'app/api/list/route.ts:5', `SELECT id, ${column}, visits FROM bookings`, [], { table: 'bookings', rows: [row] }).response('list')], ['missing', world({ bookings: { id: 'int4!' } }).request('list', 'GET /api/list').response('list')]]) {
      const card = await read.card(shownAs('20', { evidence: [inAnswer('list', 'visits', row)] }), ['list'], 20, { label: `Room ${number}`, page: `/rooms/${number}` });
      assert.deepEqual([card.source.kind, card.label, card.page], [source, ...(isShown ? [`Room ${number}`, `/rooms/${number}`] : ['Room •••', '/rooms/•••'])], column);
    }
  }
  // Tables of components want a `key` in every row: often the id again, as a text.
  const w = world({ users: { id: 'int4!', visits: 'int4' } }).request('list', 'GET /api/users').sql('list', 'app/api/users/route.ts:5', 'SELECT id, visits FROM users', [], { table: 'users', rows: [{ id: 1042, visits: 20 }] }).response('list');
  const card = await w.card(shownAs('20', { evidence: [inReact('visits', { key: '1042', id: 1042, visits: 20 })] }), ['list'], 20, { label: 'User 1042', page: '/users/1042' });
  assert.deepEqual([card.label, card.page, card.source.read.cell.key], ['User 1042', '/users/1042', { id: '1042' }]);
});

test('a key, a token that somebody typed and the password in an address are hidden in every error and label', async () => {
  for (const [message, safe = message] of [
    [`invalid input syntax for type integer: "${LIVE}"`, 'invalid input syntax for type integer: "•••"'], ['permission denied for ghp_abcdefghijklmnop1234', 'permission denied for •••'],
    [`invalid input syntax for type uuid: "${TOKEN}"`, 'invalid input syntax for type uuid: "•••"'], ['cannot reach postgres://app:quiet-river@db.local/shop', 'cannot reach postgres://app:•••@db.local/shop'],
    ['invalid input syntax for type integer: "twelve"'], ['duplicate key value violates unique constraint "UQ_97672ac88f789774dd47f7c8be3"'], ['null value in column "password" of relation "users" violates not-null constraint'],
    ['Task-1234567890 and highs_and_lows']]) {
    const w = people({ pin: 'zz9' }).request('save', 'POST /api/visits', { click: 'Save' }).sql('save', 'b.ts:9', 'UPDATE people SET visits = $1', ['x'], { error: { code: '22P02', message } }).response('save', 500);
    const last = await w.last(['list', 'save']);
    assert.equal(last.request.errors[0].message, safe);
    assert.ok(last.prompt.includes(safe), last.prompt);
  }
  // A key that the page has cut, or that stands right behind a word.
  for (const [text, safe] of [['The key that this server uses is now sk_live_51Hq8ZbXyzAb'.slice(0, 40), 'The key that this server uses is now sk_'], ['This is the key of the shop: sk_live_51Hq8ZbXyzAb'.slice(0, 40), 'This is the key of the shop: •••'],
    ['To reset the password, open: 8f3b2c1d9e4a7f608f3b'.slice(0, 40), 'To reset the password, open: •••'], ['Copysk-live-4f9a8b7c6d5e', 'Copy•••'], ['iPhone 15 Pro Max 256GB Space Grey 12', 'iPhone 15 Pro Max 256GB Space Grey 12']]) {
    assert.equal((await visits(people({ pin: 'x9' }, 'id, name, visits'), { label: text })).label, safe);
  }
});

// In two parts, or a search for lost keys takes these for real ones.
const LETTERS = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8', HEX = '0123456789abcdef'.repeat(2);
const KEYS = { npm: 'npm' + `_${LETTERS}`, 'Hugging Face': 'hf' + `_${LETTERS.replace(/\d/g, 'x')}`, SendGrid: 'SG' + `.${LETTERS.slice(0, 22)}.${LETTERS}`, Shopify: 'shpat' + `_${HEX}`, 'an app of Slack': 'xapp' + '-1-A012-345-abcdef0123',
  'AWS for a while': 'ASIA' + 'Q3EGRT5UVWXY7Z89', 'Google, access': 'ya29' + `.${LETTERS}`, 'Google, client': 'GOCSPX' + `-${LETTERS.slice(0, 28)}`, DigitalOcean: 'dop_v1' + `_${HEX}`, PyPI: 'pypi' + `-AgEIcHlwaS5vcmc${LETTERS}`,
  bcrypt: '$2b' + `$10$${LETTERS}./abcdefghijklmno`, argon2: '$argon2id' + '$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$RdescudvJCsgt3ub+b7dWRWJTmaaJObG', 'crypt of Linux': '$6' + `$saltsalt$${LETTERS}`, Django: 'pbkdf2_sha256' + `$260000$salt$${LETTERS}=`,
  Telegram: '123456789' + `:AAE${LETTERS.slice(0, 32)}`, 'a webhook of Slack': 'https://hooks.slack.com' + '/services/T0123/B0123/abcdEFGH1234', 'a private key': `-----BEGIN RSA PRIVATE${' '}KEY-----\nMIIEpAIBAAKCAQEA1c7\nq83vASNFZ4k=\n-----END RSA PRIVATE KEY-----` };

for (const [name, key] of Object.entries(KEYS)) test(`a key is known by its form: ${name}`, async () => {
  const w = world({ integrations: { id: 'int4!', setup: 'text' } }).request('list', 'GET /api/list').sql('list', 'a.ts:4', 'SELECT id, setup FROM integrations', [], { table: 'integrations', rows: [{ id: 1, setup: key }] }).response('list');
  const inner = key.split(/[\n/$]/).filter((part) => part.length > 9).at(-1);
  hides(await w.card(shownAs(key, { evidence: [inAnswer('list', 'setup', { id: 1, setup: key })] }), ['list'], key), inner);
  const empty = world({ integrations: { id: 'int4!' } }).request('new', 'POST /api/new', { click: 'Save' });
  hides(await empty.card(shownAs(key), ['new'], undefined, { label: 'New key' }), inner);
  const last = await empty.sql('new', 'b.ts:9', 'SELECT 1', [], { error: { code: 'P0001', message: `The key ${key} is not valid` } }).response('new', 500).last(['new']);
  hides(last, inner);
  assert.match(last.request.errors[0].message, /^The key (?:https:\/\/)?••• is not valid$/);
});

test('a password in an address or beside its name is hidden in a text, and nothing else is', async () => {
  for (const [message, safe = message] of [
    ['cannot reach postgres://app:quiet@river/9@db.local/shop', 'cannot reach postgres://app:•••@db.local/shop'], ['Invalid URL: postgres://app:12/ab@db/shop now', 'Invalid URL: postgres://app:•••@db/shop now'],
    ['mysql://ada@shop:pa:ss@db:3306/shop', 'mysql://ada@shop:•••@db:3306/shop'], ['redis://:quiet-river@cache', 'redis://:•••@cache'], ['mongodb+srv://ada:quiet%40river@c0.x.net/?w=1', 'mongodb+srv://ada:•••@c0.x.net/?w=1'],
    ['GET http://localhost:3000/u/ada@x.y failed'], ['GET http://localhost:3000/?next=https://ada:river@x.y failed', 'GET http://localhost:3000/?next=https://ada:•••@x.y failed'], ['exp://10.0.0.2:8081/@ada/shop'], ['mail to ada@x.y: 12'],
    ['GET /pay?user=7&password=river-9&page=2', 'GET /pay?user=7&password=•••&page=2'], ['Server=db;User Id=sa;Password=river-9;Encrypt=true', 'Server=db;User Id=sa;Password=•••;Encrypt=true'],
    ['run with --api-key=abc123 --port=80', 'run with --api-key=••• --port=80'], ["DB_PASSWORD='quiet river' HOST=x", 'DB_PASSWORD=••• HOST=x'], ['https://s3.x/a.png?X-Amz-Signature=0a1b2c&X-Amz-Date=2026', 'https://s3.x/a.png?X-Amz-Signature=•••&X-Amz-Date=2026'],
    ['Authorization: Bearer abc-123-def was refused', 'Authorization: Bearer ••• was refused'], ['Bearer authentication is missing'],
    ['sort=name&key=price&dir=asc'], ['a=1, b=2 and tokens=120'], ['npm_config_cache is not set'], ['unknown option hf_hub_download_timeout_in_seconds'], ['SG.Company.Name is not known'], ['$2 and $10 for 12345678:90'], ['ASIA PACIFIC and EURASIA2026'], ['column pypi-server is missing'],
    ['-----BEGIN PUBLIC KEY-----MIIB']]) {
    const last = await people({ pin: 'zz9' }).request('save', 'POST /api/visits', { click: 'Save' }).sql('save', 'b.ts:9', 'UPDATE people SET visits = 1', [], { error: { code: 'P0001', message } }).response('save', 500).last(['list', 'save']);
    assert.equal(last.request.errors[0].message, safe);
  }
});

test('a long text that looks like the beginning of many keys takes no time', async () => {
  const from = performance.now();
  for (const piece of ['a', '--', '://a:', '-----BEGIN PRIVATE KEY-----', '$2b$10$', 'eyJ', 'npm_', 'token="', 'a://1:1/', 'x:1/@']) {
    await people({ pin: 'zz9' }).request('save', 'POST /api/visits', { click: 'Save' }).sql('save', 'b.ts:9', 'UPDATE people SET visits = 1', [], { error: { code: 'P0001', message: piece.repeat(20_000) } }).response('save', 500).last(['list', 'save']);
  }
  assert.ok(performance.now() - from < allowed(3_000), String(performance.now() - from));
});

test('a value that is written like a key is hidden, whatever its column is called, and also where the database never gave it', async () => {
  const w = world({ integrations: { id: 'int4!', provider: 'text', setup: 'text' } }).request('list', 'GET /api/integrations')
    .sql('list', 'app/api/integrations/route.ts:4', 'SELECT id, provider, setup FROM integrations', [], { table: 'integrations', rows: [{ id: 1, provider: 'stripe', setup: 'sk_live_51Hq8ZbXyz' }] }).response('list');
  const read = await w.card(shownAs('sk_live_51Hq8ZbXyz', { evidence: [inAnswer('list', 'setup', { id: 1, provider: 'stripe', setup: 'sk_live_51Hq8ZbXyz' })] }), ['list'], 'sk_live_51Hq8ZbXyz');
  assert.deepEqual([read.source.kind, read.text, read.now], ['strong', '•••', { stored: '•••' }]);
  hides(read, 'sk_live_51Hq8ZbXyz');
  for (const [page, safe] of [['/keys', '/keys'], [`/keys/${LIVE}`, '/keys/•••']]) {
    const created = await w.card(shownAs(LIVE), ['list'], undefined, { page });
    assert.deepEqual([created.source.kind, created.text, created.page], ['missing', '•••', safe]);
    hides(created, LIVE);
  }
});

const INVITE = 'app/api/invites/[token]/route.ts';
/** `columns`: what the SELECT asks for. */
const invites = (token, columns = ['id', 'email', 'token', 'used'], part = token) => {
  const row = { id: 7, email: 'ali@example.com', token, used: false };
  return world({ invites: { id: 'int4!', email: 'text', token: 'text', used: 'bool' } }).request('page', `GET /api/invites/${part}`)
    .sql('page', `${INVITE}:6`, `SELECT ${columns.join(', ')} FROM invites WHERE token = $1`, [token], { table: 'invites', rows: [Object.fromEntries(columns.map((column) => [column, row[column]]))] }).response('page');
};
const invited = (w, page, ids = ['page']) => w.card(shownAs('ali@example.com', { evidence: [inAnswer('page', 'email', { id: 7, email: 'ali@example.com' })] }), ids, 'ali@example.com', { label: 'Invited', page });

test('a secret in the address of the page and of its requests', async () => {
  const card = await invited(invites(TOKEN), `/invite/${TOKEN}`);
  hides(card, TOKEN);
  assert.deepEqual([card.text, card.page, card.requests.page.path], ['ali@example.com', '/invite/•••', '/api/invites/•••']);
  const encoded = await invited(invites('ab+/cd12==', undefined, 'ab%2B%2Fcd12%3D%3D'), '/invite/ab%2B%2Fcd12%3D%3D');
  assert.deepEqual([encoded.page, encoded.requests.page.path], ['/invite/•••', '/api/invites/•••'], 'written for an address');
  const mixed = await invited(invites('ab+/cd12==', undefined, 'ab%2b%2Fcd12=='), '/invite/file.ab%2b%2Fcd12==.pdf');
  assert.deepEqual([mixed.page, mixed.requests.page.path], ['/invite/•••', '/api/invites/•••'], 'written in another way, with something around it');
  const word = await invited(invites('hunter2', undefined, 'hunter2/mail?again=1'), '/of/a.hunter2/b?pin=hunter2#hunter2');
  assert.deepEqual([word.page, word.requests.page.path], ['/of/•••/b', '/api/invites/•••/mail'], 'a part of the address goes as a whole');
  const short = await invited(invites('4839'), '/verify/4839');
  assert.deepEqual([short.page, short.requests.page.path], ['/verify/•••', '/api/invites/•••'], 'four digits');
});

test('a secret in the address of the request that wrote the value, which belongs to another page', async () => {
  const w = invites(TOKEN).request('change', `POST /api/invites/${TOKEN}/email`, { page: false })
    .sql('change', `${INVITE}:31`, 'UPDATE invites SET email = $1 WHERE token = $2 RETURNING id, email, token', ['ayse@example.com', TOKEN], { table: 'invites', rows: [{ id: 7, email: 'ayse@example.com', token: TOKEN }] }).response('change')
    .request('open', 'GET /api/team').sql('open', 'app/api/team/route.ts:4', 'SELECT id, email FROM invites', [], { table: 'invites', rows: [{ id: 7, email: 'ayse@example.com' }] }).response('open');
  const card = await w.card(shownAs('ayse@example.com', { evidence: [inAnswer('open', 'email', { id: 7, email: 'ayse@example.com' })] }), ['open'], 'ayse@example.com', { page: '/team' });
  assert.equal(card.requests.change.path, '/api/invites/•••/email');
  hides(card, TOKEN);
});

test('a secret in the address of the last action, in its label and in its error', async () => {
  const accept = (w, { label = 'Accept', message = 'column "used" does not exist' } = {}) => w.request('accept', `POST /api/invites/${TOKEN}`, { click: label })
    .sql('accept', `${INVITE}:20`, 'UPDATE invites SET used = true WHERE token = $1', [TOKEN], { error: { code: '42703', message } }).response('accept', 500);
  for (const lang of ['en', 'tr']) for (const [more, line] of [[{}, '"Accept"'], [{ label: TOKEN }, '"•••"'], [{ message: `invalid input syntax for type uuid: "${TOKEN}"` }, '"Accept"']]) {
    const last = await accept(invites(TOKEN), more).last(['page', 'accept'], `/invite/${TOKEN}`, lang);
    hides(last, TOKEN);
    assert.ok(last.line.startsWith(`${line}, POST /api/invites/•••, 500`), last.line);
    assert.ok(last.prompt.includes('/invite/•••'), last.prompt);
  }
});

test('a token that only WHERE has seen is hidden too, the id of a row and the name of a post are not', async () => {
  const w = invites(TOKEN, ['id', 'email']);
  const card = await invited(w, `/invite/${TOKEN}`);
  hides(card, TOKEN);
  assert.equal(card.page, '/invite/•••');
  w.request('accept', `POST /api/invites/${TOKEN}`, { click: 'Accept' }).sql('accept', `${INVITE}:20`, 'UPDATE invites SET used = true WHERE token = $1', [TOKEN], { error: { code: '22P02', message: `invalid input syntax for type uuid: "${TOKEN}"` } }).response('accept', 500);
  hides(await w.last(['page', 'accept'], `/invite/${TOKEN}`), TOKEN);

  const id = '3f2b8c9e-1d4a-4c5b-9e8f-0a1b2c3d4e5f', order = world({ orders: { id: 'uuid!', status: 'text' } }).request('open', `GET /api/orders/${id}`)
    .sql('open', 'app/api/orders/[id]/route.ts:4', 'SELECT id, status FROM orders WHERE id = $1', [id], { table: 'orders', rows: [{ id, status: 'pending' }] }).response('open');
  const shown = shownAs('pending', { evidence: [inAnswer('open', 'status', { id, status: 'pending' })] });
  for (const page of [`/orders/${id}`, '/posts/10-tips-for-better-sleep-2024', '/orders/1042/items/20261227']) {
    const { page: said, requests } = await order.card(shown, ['open'], 'pending', { page });
    assert.deepEqual([said, requests.open.path], [page, `/api/orders/${id}`]);
  }
});

test('a row that names a secret: the name is shown, the other texts are not', async () => {
  const SETTINGS = 'app/api/settings/route.ts', secret = 'sk_live_51Hq8ZbXyz', old = 'sk_live_00Aa1BbCc';
  const flows = {
    'settings(key, value)': { key: 'text!', value: 'text' },
    'settings(id, name, value)': { id: 'int4!', name: 'text', value: 'text' },
    'ayarlar(id, anahtar, deger)': { id: 'int4!', anahtar: 'text', deger: 'text' },
  };
  for (const [name, columns] of Object.entries(flows)) {
    const [, table, names] = /(\w+)\((.*)\)/.exec(name), all = names.split(', '), [nameColumn, column] = all.slice(-2), byId = all.length === 3;
    const row = (id, key, value) => ({ ...(byId ? { id } : {}), [nameColumn]: key, [column]: value }), where = (key) => (byId ? 'id = $2' : `${nameColumn} = '${key}'`);
    const rows = [row(1, 'stripe_secret_key', secret), row(2, 'theme', 'dark')], key = byId ? { id: '1' } : { [nameColumn]: 'stripe_secret_key' };
    const open = () => world({ [table]: columns }).request('old', 'PUT /api/settings', { click: 'Save' })
      .sql('old', `${SETTINGS}:12`, `UPDATE ${table} SET ${column} = $1 WHERE ${where('stripe_secret_key')}`, byId ? [old, 1] : [old], { rowCount: 1 }).response('old')
      .request('s', 'GET /api/settings').sql('s', `${SETTINGS}:4`, `SELECT ${names} FROM ${table}`, [], { table, rows }).response('s');
    const ask = (text, [siblings], more) => open().card(shownAs(text, { evidence: [inAnswer('s', column, siblings)], ...more }), ['s'], text, { page: '/settings', label: 'stripe_secret_key' });

    const card = await ask(secret, rows);
    assert.deepEqual([card.source.kind, card.text, card.now, card.label, card.source.read.cell.key], ['strong', '•••', { stored: '•••' }, 'stripe_secret_key', key], name);
    hides(card, secret);
    hides(card, old);
    const { text } = cardView(card, 'en').lines[0];
    if (!byId) assert.ok(text.includes('key = stripe_secret_key') && card.prompt.includes('key = stripe_secret_key'), text);

    const theme = await ask('dark', rows.slice(1));
    assert.deepEqual([theme.text, theme.now], ['dark', { stored: 'dark' }], `${name}: an ordinary setting`);
    const total = await open().card(shownAs('77', { evidence: [inAnswer('s', 'total', { total: 77 })] }), ['s'], undefined, { page: '/settings' });
    hides(total, secret);
    assert.deepEqual([total.source.kind, cardView(total, 'en').list.rows[0].text.includes('stripe_secret_key'), cardView(total, 'en').list.rows[1].text.includes('dark')], ['computed', true, true], name);
    // The value came from a file, the answer names it all the same.
    const file = await open().card(shownAs('whsec_9QxT4b', { evidence: [inAnswer('s', column, row(9, 'webhook_secret', 'whsec_9QxT4b'))] }), ['s'], undefined, { page: '/settings' });
    assert.equal(file.text, '•••', name);
  }
});

test('salt is a product, and a list of keys keeps its keys', async () => {
  const goods = [{ id: 1, name: 'Sea salt', category: 'Spices' }, { id: 2, name: 'Salt', category: 'Basics' }];
  const shop = world({ products: { id: 'int4!', name: 'text', category: 'text' } }).request('list', 'GET /api/products')
    .sql('list', 'app/api/products/route.ts:3', 'SELECT id, name, category FROM products', [], { table: 'products', rows: goods }).response('list');
  for (const one of goods) assert.equal((await shop.card(shownAs(one.category, { evidence: [inAnswer('list', 'category', one)] }), ['list'], one.category)).text, one.category);
  const keys = [{ id: 1, name: 'Shop', key: 'secret_abcdefghijkl' }], list = world({ api_keys: { id: 'int4!', name: 'text', key: 'text' } }).request('list', 'GET /api/keys')
    .sql('list', 'app/api/keys/route.ts:5', 'SELECT id, name, key FROM api_keys', [], { table: 'api_keys', rows: keys }).response('list');
  const card = await list.card(shownAs(keys[0].key, { evidence: [inAnswer('list', 'key', keys[0])] }), ['list'], keys[0].key);
  assert.equal(card.text, '•••');
  hides(card, keys[0].key);
});

test('a column of keys is not taken for the names of settings, and "true" is no secret', async () => {
  const row = { id: 1, api_key: 'abcdefghijklmnop', data: 'eu', has_password: true };
  const w = world({ integrations: { id: 'int4!', api_key: 'text', data: 'text', has_password: 'bool' } }).request('list', 'GET /api/integrations/true')
    .sql('list', 'app/api/integrations/route.ts:5', 'SELECT id, api_key, data, has_password FROM integrations', [], { table: 'integrations', rows: [row] }).response('list');
  const card = await w.card(shownAs(row.api_key, { evidence: [inAnswer('list', 'api_key', row)] }), ['list'], row.api_key, { page: '/integrations/true' });
  assert.deepEqual([card.source.kind, card.text, card.page, card.requests.list.path], ['strong', '•••', '/integrations/true', '/api/integrations/true']);
  hides(card, row.api_key);
  // No column holds it, only the name in the object tells.
  const typed = await w.card(shownAs('hunter', { evidence: [inReact('password', { password: 'hunter', value: 3 })] }), ['list']);
  assert.equal(typed.text, '•••');
  assert.equal((await w.card(shownAs('theme', { evidence: [inReact('key', { key: 'theme', value: 'dark' })] }), ['list'])).text, 'theme');
});

/** The page asks what is switched on, then "Pay" changes an order. */
const checkout = (table, columns, rows) => world({ [table]: columns, orders: { id: 'int4!', total: 'int4' } })
  .request('start', 'GET /api/start').sql('start', 'lib/start.ts:3', `SELECT * FROM ${table}`, [], { table, rows }).response('start')
  .request('pay', 'POST /api/cart', { click: 'Pay' }).sql('pay', 'app/checkout/actions.ts:31', 'UPDATE orders SET total = $1 WHERE id = $2', [40, 12], { rowCount: 1 }).response('pay')
  .request('open', 'GET /api/orders/12').sql('open', 'app/dashboard/page.tsx:6', 'SELECT id, total FROM orders WHERE id = $1', [12], { table: 'orders', rows: [{ id: 12, total: 40 }] }).response('open');
const total = (w, more) => w.card(shownAs('40', { evidence: [inReact('total', { id: 12, total: 40 })] }), ['start', 'pay', 'open'], 40, more);
const failed = (w, requestId = 'bad') => w.request(requestId, 'POST /api/cart', { click: 'Pay' })
  .sql(requestId, 'app/checkout/actions.ts:44', 'INSERT INTO orders (total) VALUES ($1)', [null], { error: { code: '23502', message: 'null value in column "total"' } }).response(requestId, 500);

test('words in a column called key name a feature, a page or a right, and are shown', async () => {
  const words = ['checkout', 'dashboard', 'cart', 'new_invoice', 'orders:read', 'beta.search-box', 'app/checkout'];
  for (const [table, columns, row] of [
    ['feature_flags', { key: 'text!', enabled: 'bool' }, (key) => ({ key, enabled: true })],
    ['permissions', { id: 'int4!', key: 'text' }, (key, id) => ({ id, key })],
    ['menu_items', { key: 'text!', label: 'text' }, (key) => ({ key, label: key.toUpperCase() })],
    ['ozellikler', { anahtar: 'text!', acik: 'bool' }, (anahtar) => ({ anahtar, acik: true })],
  ]) {
    const w = checkout(table, columns, words.map(row)), card = await total(w, { page: '/dashboard', label: 'dashboard' });
    assert.deepEqual([card.page, card.label, card.requests.pay.path, card.writes[0].site], ['/dashboard', 'dashboard', '/api/cart', { file: 'app/checkout/actions.ts', line: 31 }], table);
    const last = await failed(w).last(['start', 'pay', 'open', 'bad'], '/dashboard');
    assert.ok(last.prompt.includes('app/checkout/actions.ts:44') && last.line.includes('POST /api/cart'), last.prompt);
    const name = 'key' in columns ? 'key' : 'anahtar';
    for (const [i, word] of words.entries()) {
      const one = await w.card(shownAs(word, { evidence: [inAnswer('start', name, row(word, i))] }), ['start'], word);
      assert.deepEqual([one.source.kind, one.text, one.now], ['strong', word, { stored: word }], `${table}: ${word}`);
    }
    hides([card, last], '•••');
  }
});

test('everything else in a column called key is hidden', async () => {
  const flags = { key: 'text!', enabled: 'bool' };
  for (const key of ['K7P2QX', 'sk_live_51Hq8ZbXyz', 'checkout2', 'Checkout', 'newCheckout', 'NEW_CHECKOUT', 'abcd efgh ijkl mnop', 'reset_password', 'cart-',
    'abcdefghijklmnop', 'abcd-efgh-ijkl-mnop', 'correct-horse-battery-staple']) {
    const w = checkout('feature_flags', flags, [{ key, enabled: true }]);
    const card = await w.card(shownAs(key, { evidence: [inAnswer('start', 'key', { key, enabled: true })] }), ['start'], key, { page: `/features/${encodeURIComponent(key)}` });
    assert.deepEqual([card.source.kind, card.text, card.now, card.page], ['strong', '•••', { stored: '•••' }, '/features/•••'], key);
    hides(card, key);
  }
  for (const [column, as] of [['api_key', {}], ['key', { key: 'secretKey' }]]) {
    const w = world({ apps: { id: 'int4!', [column]: 'text' } }).request('list', 'GET /api/apps').sql('list', 'app/api/apps/route.ts:4', `SELECT id, ${column} FROM apps`, [], { table: 'apps', rows: [{ id: 1, [column]: 'checkout' }], as }).response('list');
    assert.equal((await w.card(shownAs('checkout', { evidence: [inAnswer('list', as.key ?? column, { id: 1 })] }), ['list'], 'checkout')).text, '•••', as.key ?? column);
  }
});

test('a plain word in a column called key is hidden too if the table is one of keys, invites or sessions', async () => {
  const tables = ['api_keys', 'license_keys', 'licenses', 'Licence', 'invites', 'team_invites', 'TeamInvite', 'invitations', 'coupons', 'voucher_codes', 'credentials', 'userSessions', 'tokens',
    'app_secrets', 'webhooks', 'davetler', 'LİSANSLAR', 'kupon', 'share_links', 'sharedFiles', 'gift_cards', 'meetings', 'join_requests', 'rooms'];
  // With a value beside it the table looks like one of settings: a coupon and what it is worth.
  for (const table of tables) for (const columns of [{ id: 'int4!', key: 'text', uses: 'int4' }, { key: 'text!', value: 'int4' }]) for (const key of ['checkout', 'quiet-river-lamp', 'quietRiverLamp']) {
    const row = 'uses' in columns ? { id: 1, key, uses: 40 } : { key, value: 40 }, [number] = Object.keys(row).slice(-1), w = checkout(table, columns, [row]), name = `${table}(${Object.keys(columns)}): ${key}`;
    const value = await w.card(shownAs(key, { evidence: [inAnswer('start', 'key', row)] }), ['start'], key);
    assert.deepEqual([value.source.kind, value.text, value.now], ['strong', '•••', { stored: '•••' }], name);
    const beside = await w.card(shownAs('40', { evidence: [inAnswer('start', number, row)] }), ['start'], 40, { label: key, page: `/join/${key}` });
    assert.deepEqual([beside.source.kind, beside.label, beside.page], ['strong', '•••', '/join/•••'], name);
    // A folder may be called like the key. Files are never hidden.
    for (const card of [value, beside]) hides(key === 'checkout' ? { ...card, writes: [], requests: {}, prompt: card.prompt.replaceAll('app/checkout/', '') } : card, key);
  }
});

test('a row that was not read has no table, which may be one of keys: only the name of a setting beside its value is shown, and only if the page read no table of keys', async () => {
  for (const [table, siblings, key, isShown] of [['coupons', { on: true }, 'quiet-river-lamp'], ['coupons', { value: 40 }, 'quiet-river-lamp'], ['settings', { on: true }, 'quiet-river-lamp'],
    ['settings', { value: 40 }, 'K7P2QX'], ['settings', { value: 40 }, 'siteName', true], ['settings', { value: 40 }, 'quiet-river-lamp', true]]) {
    const w = world({ [table]: { key: 'text!', value: 'int4' } }).request('list', 'GET /api/list').sql('list', 'app/api/list/route.ts:4', `SELECT * FROM ${table}`, [], { table, rows: [{ key: 'theme', value: 1 }], truncated: true }).response('list');
    const card = await w.card(shownAs(key, { evidence: [inAnswer('list', 'key', { key, ...siblings })] }), ['list']);
    assert.deepEqual([card.source.kind, card.text], ['missing', isShown ? key : '•••'], `${table}: ${key}`);
    if (!isShown) hides(card, key);
  }
  const elsewhere = await checkout('permissions', { id: 'int4!', key: 'text' }, []).card(shownAs('checkout', { evidence: [inReact('key', { key: 'checkout', on: true })] }), ['start']);
  assert.equal(elsewhere.text, '•••');
});

test('with its value beside it a key of words is the name of a setting, however it is written', async () => {
  for (const [key, isShown] of [['theme', true], ['hero.title.size', true], ['siteName', true], ['SMTP_HOST', true], ['mail.smtp.auth.user.name', true], ['stripe_secret_key', true], ['stripeSecretKey', true],
    ['K7P2QX', false], ['sk_live_51Hq8ZbXyz', false], ['wJalrXUtnFEMI7MDENG', false]]) for (const as of [{}, { key: 'setting_key' }]) {
    const w = world({ settings: { key: 'text!', value: 'text' } }).request('list', 'GET /api/settings').sql('list', 'app/api/settings/route.ts:4', 'SELECT * FROM settings', [], { table: 'settings', rows: [{ key, value: 'dark' }], as }).response('list');
    const name = as.key ?? 'key', card = await w.card(shownAs(key, { evidence: [inAnswer('list', name, { [name]: key, value: 'dark' })] }), ['list'], key);
    assert.deepEqual([card.source.kind, card.text, card.now], ['strong', isShown ? key : '•••', { stored: isShown ? key : '•••' }], `${name}: ${key}`);
    if (!isShown) hides(card, key);
  }
});

test('a file and its line are never hidden, although a password is called like the folder', async () => {
  const w = checkout('users', { id: 'int4!', password: 'text' }, [{ id: 1, password: 'checkout' }]), card = await total(w, { page: '/checkout', label: 'Your checkout' });
  assert.deepEqual([card.page, card.label, card.writes[0].site], ['/•••', 'Your •••', { file: 'app/checkout/actions.ts', line: 31 }]);
  assert.ok(card.prompt.includes('app/checkout/actions.ts:31'), card.prompt);
  const last = await failed(w).last(['start', 'pay', 'open', 'bad'], '/checkout');
  assert.match(last.prompt, /\(page \/•••\)[^]*app\/checkout\/actions\.ts:44/);
});

test('a row whose key columns are called file and line is no place in the code: a secret in it is hidden', async () => {
  const w = world({ logs: { file: 'text!', line: 'int4!', api_token: 'text', hits: 'int4' } }), secret = 'quiet-river-lamp', rows = [{ file: `${secret}.log`, line: 31, api_token: secret, hits: 20 }];
  w.request('open', 'GET /logs').sql('open', 'app/logs/page.tsx:4', 'SELECT file, line, api_token, hits FROM logs', [], { table: 'logs', rows }).response('open');
  const picked = await w.card(shownAs('20', { evidence: [inAnswer('open', 'hits', rows[0])] }), ['open'], 20), missing = await w.card(shownAs('77'), ['open']);
  assert.deepEqual([picked.source.kind, picked.source.read.cell.key, picked.read.site], ['strong', { file: '•••.log', line: '31' }, { file: 'app/logs/page.tsx', line: 4 }]);
  assert.deepEqual([missing.source.kind, missing.readRows.length], ['missing', 4]);
  for (const card of [picked, missing]) hides([card, cardView(card, 'en')], secret);
});

test('of other rows only numbers and generated ids go to the AI as a key', async () => {
  const rowsOf = async (column, values, table = 'things') => {
    const w = world({ [table]: { [column]: 'text!', points: 'int4' } }).request('list', 'GET /api/list')
      .sql('list', 'app/api/list/route.ts:5', `SELECT ${column}, points FROM ${table}`, [], { table, rows: values.map((value) => ({ [column]: value, points: 3 })) }).response('list');
    const { source, prompt } = await w.card(shownAs('25', { evidence: [inAnswer('list', 'total', { total: 25 })] }), ['list'], undefined, { label: 'Total' });
    assert.equal(source.kind, 'computed');
    return [...prompt.matchAll(new RegExp(`^  ${table}, ${column} = (.*?): `, 'gm'))].map(([, value]) => value);
  };
  // 7, a whole number of nine digits, UUID (4 and 7), cuid, cuid2, nanoid, ulid
  const generated = ['7', '123456789', '3f2b8c9e-1d4a-4c5b-9e8f-0a1b2c3d4e5f', '01941f29-7c00-7a3b-8d2e-5f6a7b8c9d0e', 'cjld2cjxh0000qzrmn831i7rn', 'tz4a98xxat96iws9zmbrgj3a', 'V1StGXR8_Z5jdHi6B-myT', '01HQZX3Y7K8M9N2P4R5S6T7V8W'];
  assert.deepEqual(await rowsOf('id', generated), generated);
  assert.deepEqual(await rowsOf('phone', ['05321234567', '1234567890', '+905321234567']), ['…', '…', '…']);
  assert.deepEqual(await rowsOf('email', ['ali42@example.com', 'ali@example.com']), ['…', '…']);
  // The last ones are as long as a nanoid, a cuid2, a cuid and a ulid.
  assert.deepEqual(await rowsOf('username', ['ayse_yilmaz90', 'mehmet', 'user-42', 'Mehmet_Yilmaz_1990_TR', 'ayseyilmaz1990istanbul12', 'cemyilmaz1990istanbul1234', '1MEHMETHARKAN1990ANKARA345']), Array(7).fill('…'));
  assert.deepEqual(await rowsOf('account', ['TR330006100519786457841326']), ['…']);
  assert.deepEqual(await rowsOf('iban', ['TR330006100519786457841326']), ['•••']);      // the name of the column says that it is one to hide
});

// ---- An import: thousands of queries in one request

const SYNC = 'app/api/sync/route.ts:12', RETRY = 'app/api/sync/route.ts:20', RESTOCK = 'UPDATE stock SET qty = $1 WHERE sku = $2';
/** `act`: what the import does for each of its 1,000 rows. */
const imported = (act, status = 200) => {
  const w = world({ stock: { sku: 'text!', qty: 'int4' } }, { Stock: ['stock', { sku: 'String', qty: 'Int' }] }).request('sync', 'POST /api/sync', { click: 'Sync' });
  for (let i = 0; i < 1000; i++) act(w, `SKU-${i}`, i);
  return w.response('sync', status);
};
const isSmall = (answer) => assert.ok(JSON.stringify(answer).length < 6_000, `${JSON.stringify(answer).length} characters`);

test('a card after an import is small, and still says how much was written', async () => {
  const row = { sku: 'SKU-7', qty: 5 }, w = imported((all, sku) => all.sql('sync', SYNC, 'INSERT INTO stock (sku, qty) VALUES ($1, $2) ON CONFLICT (sku) DO UPDATE SET qty = excluded.qty', [sku, 5], { rowCount: 1 }))
    .request('list', 'GET /api/stock').sql('list', 'app/api/stock/route.ts:4', 'SELECT sku, qty FROM stock WHERE sku = $1', ['SKU-7'], { table: 'stock', rows: [row] }).response('list');
  const card = await w.card(shownAs('5', { evidence: [inAnswer('list', 'qty', row)] }), ['sync', 'list'], 5), last = await w.last(['sync', 'list']);
  const { writes, tableWrites } = card.requests.sync;
  assert.deepEqual([card.source.kind, writes, tableWrites, last.line], ['strong', 1000, [], '"Sync", POST /api/sync, 200, 1000 writes seen']);
  isSmall(card);
  isSmall(last);
});

test('the last action after an import that failed is small, and names the same line and the same error', async () => {
  const none = (w, sku, place = SYNC) => w.sql('sync', place, RESTOCK, [5, sku], { rowCount: 0 });
  const ignored = (w, sku) => w.sql('sync', SYNC, 'INSERT INTO stock (sku, qty) VALUES ($1, $2) ON CONFLICT DO NOTHING', [sku, 5], { rowCount: 0 });
  const failed = (w, code, message) => w.sql('sync', SYNC, RESTOCK, [-5, 'SKU-1'], { error: { code, message } });
  const notFound = (w, sku) => w.prisma('sync', SYNC, 'Stock', 'update', { where: { sku }, data: { qty: 5 } }, null, { error: { code: 'P2025', message: 'No record was found for an update.' } });
  const said = async (act, status) => {
    const last = await imported(act, status).last(['sync']);
    isSmall(last);
    for (const lang of ['en', 'tr']) assert.equal(actionView(last, lang).causes.length, 1, lang);
    const [{ title, text }] = actionView(last, 'en').causes;
    assert.ok(last.prompt.includes([title, ...text].join('\n')), last.prompt);
    return [title, ...text];
  };
  // The first and the last write come from a line that has others between them.
  assert.deepEqual(await said((w, sku, i) => none(w, sku, i % 3 === 1 ? RETRY : SYNC)), [`Not saved: the write at ${SYNC} changed 0 rows.`]);
  assert.deepEqual(await said((w, sku, i) => none(w, sku, i % 3 === 2 ? RETRY : SYNC), 500), [`Not saved: the write at ${SYNC} changed 0 rows.`]);
  assert.deepEqual(await said((w, sku, i) => none(w, sku, i < 999 ? SYNC : RETRY), 500), [`Not saved: the write at ${RETRY} changed 0 rows.`], 'a request ends with an error at its last write');
  assert.deepEqual(await said((w, sku, i) => failed(w, '23514', `stock_qty_check, row ${i}`), 500), ['Not saved: the request returned 500, I saw no write.', `Database error: stock_qty_check, row 0 (${SYNC})`]);
  // Many apps send every query from one line. What differs in between counts too.
  assert.deepEqual(await said((w, sku, i) => (i === 500 ? none : ignored)(w, sku)), [`Not saved: the write at ${SYNC} changed 0 rows.`], 'the others may change nothing');
  assert.deepEqual(await said((w, sku, i) => (i === 500 ? failed(w, '23514', 'stock_qty_check') : notFound(w, sku)), 500),
    ['Not saved: the request returned 500, I saw no write.', `Database error: No record was found for an update. (${SYNC})`], 'the others only found no row');
});

test('of other rows no long number goes to the AI, whatever its column is called: it may be a phone, a card or an account', async () => {
  const said = async (value, type = 'text') => {
    const w = world({ people: { id: 'int4!', note: type, points: 'int4' } }).request('list', 'GET /api/people')
      .sql('list', 'app/api/people/route.ts:5', 'SELECT id, note, points FROM people', [], { table: 'people', rows: [{ id: 1, note: value, points: 3 }] }).response('list');
    return Promise.all(['en', 'tr'].map(async (lang) => /note = (.*?), points/.exec((await w.card(shownAs('25', { evidence: [inAnswer('list', 'total', { total: 25 })] }), ['list'], undefined, { lang })).prompt)[1]));
  };
  for (const value of ['5321234567', '05321234567', '-1234567890', '4242424242424242', '0123']) assert.deepEqual(await said(value), ['…', '…'], value);
  for (const value of ['123456789', '-20', '12.50', '0', '2026-12-27']) assert.deepEqual(await said(value), [value, value], value);
  // Many apps have them as numbers: INTEGER of SQLite, BIGINT of MySQL, int4 of Postgres.
  for (const value of [5321234567, 2125551234, -1234567890, 4242424242424242]) assert.deepEqual(await said(value, 'int8'), ['…', '…'], String(value));
  for (const value of [123456789, -20, 12.5, 0]) assert.deepEqual(await said(value, 'float8'), [String(value), String(value)], String(value));
  for (const value of [true, null]) assert.deepEqual(await said(value, 'bool'), [String(value), String(value)]);
  // No event can hold a bigint, but the text must not depend on that.
  const w = world({ people: { id: 'int4!', note: 'int8' } }).request('list', 'GET /api/people').sql('list', 'app/api/people/route.ts:5', 'SELECT id, note FROM people', [], { table: 'people', rows: [{ id: 1, note: 1 }] }).response('list');
  const card = await w.card(shownAs('25', { evidence: [inAnswer('list', 'total', { total: 25 })] }), ['list']);
  card.readRows.find(({ cell }) => cell.column === 'note').value = 5321234567n;
  assert.match(cardPrompt(card, 'en'), /note = …/);
});

test('a secret under a name written together, or as a text under one that counts, is hidden on the card and in the text for the AI', async () => {
  const cardOf = (column, value, type = 'text') => world({ users: { id: 'int4!', [column]: type } }).request('me', 'GET /api/me')
    .sql('me', 'app/api/me/route.ts:5', `SELECT id, ${column} FROM users`, [], { table: 'users', rows: [{ id: 1, [column]: value }] }).response('me')
    .card(shownAs(String(value), { evidence: [inAnswer('me', column, { id: 1, [column]: value })] }), ['me'], value, { label: String(value) });
  for (const column of ['passhash', 'dbpass', 'otpcode', 'usersessionid', 'erisim_jetonu', 'tokens', 'jeton']) hides(await cardOf(column, 'Tr0ub4dor-horse'), 'Tr0ub4dor-horse');
  for (const [column, type] of [['tokens', 'int4'], ['jeton', 'int4'], ['tokens', 'int8']]) assert.match((await cardOf(column, type === 'int8' ? '120' : 120, type)).prompt, /^Value on screen: 120 /);
});

test('an error of Prisma can quote a value too', async () => {
  const last = (data, message) => world({ users: { id: 'int4!', apiToken: 'text' } }, { User: ['users', { id: 'Int', apiToken: 'String' }] }).request('save', 'POST /api/save', { click: 'Save' })
    .prisma('save', 'save.ts:4', 'User', 'update', { where: { id: 1 }, data }, null, { error: { code: 'P2023', message } }).response('save', 500).last(['save']);
  const text = 'Inconsistent column data: invalid input syntax for type integer: "redfox"';
  hides(await last({ apiToken: 'redfox' }, text), 'redfox');
  assert.ok((await last({ name: 'ann' }, text)).prompt.includes('"redfox"'), 'nothing names a secret');
  assert.ok((await last({ apiToken: 'x' }, 'Unique constraint failed on the fields: (`email`)')).prompt.includes('(`email`)'));
});

// The app tells the texts of secrets in lists and JSON beside the rows, which do not have them.

const withCodes = (more, ids = ['me']) => ids.reduce((w, id) => w.request(id, 'GET /api/me')
  .sql(id, 'app/api/me/route.ts:5', 'SELECT id, coins, recovery_codes FROM users', [], { table: 'users', rows: [{ id: 1, coins: 50, recovery_codes: { omitted: true } }], ...more }).response(id),
world({ users: { id: 'int4!', coins: 'int4', recovery_codes: '_text' } }));

test('a secret in a list that the history does not have: on the screen, in the label, in the address and in an error', async () => {
  const secret = 'K7P2-QX9M', more = { secrets: ['AAAA-BBBB', secret] }, coins = { evidence: [inAnswer('me', 'coins', { id: 1, coins: 50 })] };
  const clicked = await withCodes(more).card(shownAs(secret), ['me'], undefined, { label: 'Code 1' });
  hides(clicked, secret);
  assert.match(clicked.prompt, /^Value on screen: ••• \(page \/, next to "Code 1"\)$/m);
  hides(await withCodes(more).card(shownAs(`Your code: ${secret}!`), ['me']), secret);
  hides(await withCodes(more).card(shownAs('k7p2 qx9m'), ['me']), 'k7p2 qx9m');
  const beside = await withCodes(more).card(shownAs('50', coins), ['me'], 50, { label: `Code ${secret}`, page: `/codes/${secret}` });
  hides(beside, secret);
  assert.match(beside.prompt, /^Value on screen: 50 \(page \/codes\/•••, next to "Code •••"\)$/m);
  const save = withCodes(more).request('save', 'POST /api/use', { click: 'Use' }).sql('save', 'use.ts:3', 'SELECT use($1)', [secret], { error: { code: 'P0001', message: `${secret} was used` } }).response('save', 500);
  hides(await save.last(['me', 'save']), secret);
  // It is nowhere in the history, only in the mask.
  const { store, arrive } = withCodes(more);
  await arrive();
  assert.ok(!JSON.stringify([store.reads(['me']), store.request('me'), store.find(secret, ['en'], ['me'])]).includes(secret));
});

test('more secrets than the app tells: what has no source is hidden, and so is every label', async () => {
  const more = { moreSecrets: true }, coins = { evidence: [inAnswer('me', 'coins', { id: 1, coins: 50 })] };
  const clicked = await withCodes(more).card(shownAs('Z9Y8-X7W6'), ['me'], undefined, { label: 'Z9Y8-1111' });
  hides(clicked, 'Z9Y8');
  assert.match(clicked.prompt, /^Value on screen: ••• \(page \/, next to "•••"\)$/m);
  assert.match((await withCodes(more).card(shownAs('50', coins), ['me'], 50)).prompt, /^Value on screen: 50 /m, 'a value that a cell holds is known');
  // Another request of the page has read them, or many rows had too many.
  hides(await withCodes(more).request('other', 'GET /api/other').response('other').card(shownAs('Z9Y8-X7W6'), ['other', 'me']), 'Z9Y8');
  assert.match((await withCodes(more).request('other', 'GET /api/other').response('other').card(shownAs('Z9Y8-X7W6'), ['other'])).prompt, /Z9Y8-X7W6/, 'this page has met none');
});

test('the history keeps so many of these texts, then the oldest requests are told to have more', async () => {
  const listOf = (id) => Array.from({ length: 500 }, (_, i) => `${id}-${i}-${'x'.repeat(200)}`), ids = Array.from({ length: 60 }, (_, i) => `r${i}`);
  let w = world({ users: { id: 'int4!', recovery_codes: '_text' } });
  for (const id of ids) w = w.request(id, 'GET /api/me').sql(id, 'a.ts:5', 'SELECT id, recovery_codes FROM users', [], { table: 'users', rows: [{ id: 1, recovery_codes: { omitted: true } }], secrets: listOf(id) }).response(id);
  await w.arrive();
  assert.deepEqual([w.store.secrets(['r59']).length, w.store.hasMoreSecrets(['r59'])], [500, false]);
  assert.deepEqual([w.store.secrets(['r0']).length, w.store.hasMoreSecrets(['r0'])], [0, true]);
  assert.ok(ids.reduce((sum, id) => sum + w.store.secrets([id]).join('').length, 0) < 6_000_000);
});

test('a list or JSON in a column of text, as SQLite has them', async () => {
  const cardOf = (column, value, text, more) => world({ users: { id: 'int4!', [column]: 'text' } }).request('me', 'GET /api/me')
    .sql('me', 'a.ts:5', `SELECT id, ${column} FROM users`, [], { table: 'users', rows: [{ id: 1, [column]: value }] }).response('me').card(shownAs(text), ['me'], undefined, more);
  hides(await cardOf('recovery_codes', '["K7P2-QX9M","AAAA-BBBB"]', 'K7P2-QX9M'), 'K7P2-QX9M');
  hides(await cardOf('recovery_codes', 'K7P2-QX9M,AAAA-1111', 'K7P2-QX9M'), 'K7P2-QX9M');
  hides(await cardOf('config', '{"smtp":{"host":"mail.x","password":"horse-1"}}', 'horse-1', { label: 'horse-1' }), 'horse-1');
  assert.match((await cardOf('config', '{"smtp":{"host":"mail.x","password":"horse-1"}}', 'mail.x')).prompt, /mail\.x/);
  const whole = '{"host":"mail.x","password":"horse-1"}', config = world({ users: { id: 'int4!', config: 'text' } }).request('me', 'GET /api/me')
    .sql('me', 'a.ts:5', 'SELECT id, config FROM users', [], { table: 'users', rows: [{ id: 1, config: whole }] }).response('me');
  const card = await config.card(shownAs(whole, { evidence: [inAnswer('me', 'config', { id: 1, config: whole })] }), ['me'], '{"password":"horse-2"}');
  hides(card, 'horse-1');
  hides(card, 'horse-2');
  assert.match(card.prompt, /mail\.x/);
});

test('a list under another name in the query: its column tells that there are secrets', async () => {
  const w = withCodes({ as: { recovery_codes: 'c' } });
  hides(await w.card(shownAs('K7P2-QX9M'), ['me']), 'K7P2-QX9M');
});

test('a new token that the page shows once: the app only wrote it, and the row has no id that somebody knows', async () => {
  const secret = 'quiet-river-stone', of = (text, params) => world({ keys: { id: 'int4!', name: 'text', token: 'text' } }).request('new', 'POST /api/keys', { click: 'Create' }).sql('new', 'app/api/keys/route.ts:5', text, params, { rowCount: 1 }).response('new');
  for (const [text, params] of [['INSERT INTO keys (name, token) VALUES ($1, $2)', ['shop', secret]], ['INSERT INTO keys (name, token) VALUES ($1, $2), ($3, $4)', ['shop', secret, 'bot', 'other-river']], ['UPDATE keys SET token = $1', [secret]]]) {
    const card = await of(text, params).card(shownAs(secret), ['new'], undefined, { label: `Your token: ${secret}` });
    hides(card, secret);
    assert.equal(card.label, 'Your token: •••');
    assert.match((await of(text, params).card(shownAs('shop'), ['new'])).prompt, /^Value on screen: shop /m);
  }
  // Many of them say nothing about what else the page shows.
  const many = Array.from({ length: 600 }, (_, i) => `token-${i}-x`);
  const card = await of(`INSERT INTO keys (token) VALUES ${many.map((_, i) => `($${i + 1})`)}`, many).card(shownAs('Z9Y8-X7W6'), ['new']);
  assert.match(card.prompt, /^Value on screen: Z9Y8-X7W6 /m);
});

test('what a query takes out of a secret column has another name, or none', async () => {
  const secret = 'K7P2-QX9M', of = async (text, names, row, shown = secret) => {
    const w = world({ users: { id: 'int4!' } }).request('me', 'GET /api/me').response('me'), { store } = w;
    await w.arrive();
    await store.add([{ t: 'sql', via: null, db: 'local', tx: null, text, params: [], truncated: false, rowCount: 1, error: null, requestId: 'me', site: { file: 'a.ts', line: 5 }, at: 1_500,
      fields: names.map((name) => ({ name, codeName: null, tableId: 0, columnId: 0 })), rows: [row] }], 'run');
    return w.card(shownAs(shown), ['me']);
  };
  for (const [text, name] of [['select unnest(recovery_codes) as code from users', 'code'], ['select unnest(recovery_codes) from users', 'unnest'], ['select id, recovery_codes[1] as "first" from users', 'first'],
    ["select config->'smtp'->>'password' as p from users", 'p'], ["select config->>'password' from users", '?column?'], ['select recovery_codes[1] from users', 'recovery_codes'], ['select coalesce(nick, reset_token) as x, 1 as y from users', 'x'],
    ['select (select token from keys limit 1) AS t', 't'], ['select upper(api_key) from users', 'upper(api_key)']]) hides(await of(text, [name], [secret]), secret);
  hides(await of('select array_agg(token) as list from keys', ['list'], [{ omitted: true }]), secret);
  // Two names that follow each other on a path are one, as when the whole JSON is read, and a name can have a space.
  const paths = ["config ->> '$.security.answer'", "json_extract(config, '$.security.answer')", 'json_extract(config, "$.security.answer")', "config -> 'security' ->> 'answer'", "(config::jsonb -> 'security')::jsonb ->> 'answer'", "config -> 'card' -> 0 ->> 'number'", "config #>> '{security,answer}'",
    "config #>> array['security', 'answer']", "jsonb_extract_path_text(config, 'security', 'answer')", "json_extract(config, '$.security') ->> 'answer'", "config['security']['answer']", "upper(config ->> '$.a.\"api key\"')", "config ->> 'api key'", "jsonb_path_query_first(config, 'strict $.security.answer') #>> '{}'"];
  for (const path of paths) hides(await of(`select id, ${path} as x, nick from users`, ['id', 'x', 'nick'], [1, secret, 'Ada']), secret);
  hides(await of("select config -> 'security' -> 'answer' as x from users", ['x'], [{ omitted: true }]), secret);
  // A result that is JSON says itself what is in it.
  for (const [text, value] of [["select config -> '$.auth' as x from users", `{"token":"${secret}","on":true}`], ["select json_extract(config, '$.security') as x from users", `{"answer":"${secret}"}`], ['select upper(config) as x from users', `{"PASSWORD": "${secret}"}`],
    ["select json_extract(config, '$.services') as x from users", `[{"api_key": "${secret}"}]`], ['select x from (select config as x from users) u', `{"smtp":{"password":"${secret}"}}`]]) {
    hides(await of(text, ['x'], [value]), secret);
    hides(await of(text, ['x'], [value], value), secret);
  }
  // Of a CASE the results count, not what it asks.
  for (const expression of ['case when score > 2000 then password else api_key end', "case when nick is null then 'none' else upper(password) end", "case kind when 'a' then nick when 'b' then (case when 1 = 1 then password end) end", "coalesce(case when a = 'the end' then config ->> '$.password' end, nick)"])
    for (const name of ['x', 'case']) hides(await of(`select id, ${expression}${name === 'x' ? ' as x' : ''} from users`, ['id', name], [1, secret]), secret);
  // Words in a text count nothing, and of a list each part is judged alone.
  for (const expression of ["'it is, ' || password", "'https://x/?count=1,' || token", "password || ', is it'", "'there is ' || password", "concat('length, count', password)"]) hides(await of(`select id, ${expression} as x from users`, ['id', 'x'], [1, secret]), secret);
  hides(await of('select id, "it is, " || password as x from users', ['id', 'x'], [1, secret]), secret);
  for (const list of ['array[length(name)::text, password]', 'array[password, length(name)::text]', "array['count, is ' || password, length(name)::text]", 'array[tags[1], count(*)::text, password]', "case when a then array['a, b', length(name)::text, password] end",
    // JSON that is only asked for a part of the list makes no JSON of it.
    'array[jsonb_typeof(config), reset_token]', "array[json_extract_path_text(config, 'theme'), password]", 'tags || array[jsonb_typeof(config), password]', 'case when a then null else array[jsonb_typeof(config[1]), password] end',
    'array[(array[(array[name, length(name)::text])[1], jsonb_typeof(config)])[1], password]', "array[name, exists(select 1) || config #>> '{smtp,password}']", "array[(array[password, name])[1] || (name is null), '[']", "array[']', jsonb_typeof(config), password]"]) hides(await of(`select id, ${list} as x from users`, ['id', 'x'], [1, { omitted: true }]), secret);
  for (const list of ['array[length(password)::text, name]', "array[length(config ->> 'api-key')::text, name]", 'array[name, (password is null)::text]', 'count(array[name, password])']) assert.match((await of(`select id, ${list} as x from users`, ['id', 'x'], [1, { omitted: true }])).prompt, /^Value on screen: K7P2-QX9M /m, list);
  // Each CASE goes to its own end, and one with a name is another column.
  for (const text of ['select case when a then nick end, case when b then (case when c then nick end) when d then password end from users', 'select case when "end" > now() then password end from users', "select /* it's */ case when a = 'b' then password end from users"])
    hides(await of(text, ['case'], [secret]), secret);
  for (const text of ['select case when a then nick end, u.password, case when b then c end from users u', 'select case when a then nick end, case when b then password end as p from users', "select case when a = 'case' then (case when b then nick end) end, password as end from users"])
    assert.match((await of(text, ['case'], [secret])).prompt, /^Value on screen: K7P2-QX9M /m, text);
  // These are no secrets.
  for (const [text, name] of [['select password, upper(nick) as x from users', 'x'], ['select upper(nick) as x, token as t from users', 'x'], ["select case when token is null then 'a' else 'K7P2-QX9M' end as x from users", 'x'],
    ['select nick || tag as x from users where token = 1', 'x'], ["select case when password is null then 'no password' else 'password set' end as x from users", 'x'], ["select case when case when a then password end = 'x' then nick end as x from users", 'x'], ["select case token when 'x' then nick else case when api_key = 'a' then tag end end as x from users", 'x'],
    ["select case when count(token) > 1 then nick end as x from users", 'x'], ["select case when nick = 'a' then nick end from users where password = 'b'", 'case'], ["select config ->> '$.security.level' as x from users", 'x'], ["select config -> 'security' ->> 'level' as x, other ->> 'answer' as y from users", 'x'], ["select concat(config ->> 'security', config ->> 'answer') as x from users", 'x'],
    ["select config ->> '$.file.key' as x from users", 'x'], ["select concat(nick, 'security', 'answer') as x from users", 'x'], ["select concat(nick, 'your security answer') as x from users", 'x']]) assert.match((await of(text, [name], [secret])).prompt, /^Value on screen: K7P2-QX9M /m, text);
  for (const text of ["select config -> 'key' as x from users", "select concat('${key}', nick) as x from users", "select config -> '$.look' as x from users"]) assert.match((await of(text, ['x'], [`{"theme":"${secret}"}`])).prompt, /^Value on screen: K7P2-QX9M /m, text);
  for (const made of ['json_agg(json_build_array(id, token))', 'json_agg(array[id::text, token])']) assert.match((await of(`select ${made} as data from users`, ['data'], [{ omitted: true }])).prompt, /^Value on screen: K7P2-QX9M /m, 'Drizzle tells the names in another event');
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
