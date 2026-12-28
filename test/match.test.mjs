import test from 'node:test';
import assert from 'node:assert/strict';
import { findSource } from '../dist/collector/match.js';

let clock = 0;
const LINE = { file: 'app/page.tsx', line: 9 };
/** What one query gave the app from one row. `id`: null when the query does not tell the row, an object for a key of several columns. */
function row(table, id, values, more = {}) {
  const key = id === null || typeof id === 'object' ? id : { id: String(id) };
  const at = ++clock;
  return Object.entries(values).map(([column, value]) => ({ cell: { db: 'shop', schema: 'public', table, key, column }, codeName: column,
    keyNames: Object.fromEntries(Object.keys(key ?? {}).map((name) => [name, name])), value, stored: value === null ? null : String(value),
    fromWrite: false, requestId: 'page', site: LINE, at, ...more }));
}
/** An object in the component that made the text; `key` is the field that holds the value. */
function object(key, { [key]: _, ...siblings }, more) {
  return { from: 'react', requestId: null, key, siblings, distance: 1, row: 'none', passed: false, asProp: false, ...more };
}
const json = (key, fields, more) => object(key, fields, { from: 'json', requestId: 'page', distance: 99, ...more });
const show = (text, evidence = [], more) => ({ text: String(text), locales: ['en-US'], evidence, rowHints: [], rival: false, literal: false, cut: false, ...more });

/** Asks as the collector does: `reads` is all the history has seen, `page` the requests of the page. */
function ask(shown, reads, { page = ['page'], requests = {}, children = {}, without = [] } = {}) {
  const family = (ids) => ids.flatMap((id) => [id, ...(children[id] ?? [])]);
  const by = (ids) => reads.filter((r) => family(ids).includes(r.requestId));
  const rows = new Map();
  for (const { cell: { db, schema, table, key }, codeName, value } of reads) {
    if (key === null) continue;
    const id = JSON.stringify([table, key]);
    if (!rows.has(id)) rows.set(id, { table: { db, schema, table }, key, values: {} });
    rows.get(id).values[codeName] = value;
  }
  const known = { reads: by, rowsWithKey: (value) => [...rows.values()].filter((r) => Object.values(r.key).includes(value)),
    request: (id) => ({ id, method: 'GET', truncated: false, queries: by([id]).map((r) => r.site), ...requests[id] }) };
  for (const name of without) delete known[name];
  const own = new Set(by(page).map((r) => JSON.stringify(r.cell)));
  const fits = reads.filter((r) => String(r.value) === shown.text);
  return findSource(shown, fits.filter((r) => by(page).includes(r)), fits.filter((r) => !own.has(JSON.stringify(r.cell))), page, known);
}
const name = ({ cell }) => `${cell.table}.${cell.column}[${cell.key ? Object.values(cell.key) : '?'}]`;
const say = (s) => [s.kind, ...(s.reads ?? (s.read ? [s.read] : [])).map(name), ...(s.kind === 'computed' ? [s.requestId, s.key] : [])].join(' ');
const is = (expected, ...asked) => assert.equal(say(ask(...asked)), expected);

const u1 = row('users', 'u1', { name: 'Ali', coins: 20 }), u2 = row('users', 'u2', { name: 'Bora', coins: 20 });
const two = [...u1, ...u2];
const coins = (id, more) => object('coins', { id, name: 'x', coins: 20 }, more);

test('two users have 20: the object that carries the id decides', () => {
  const source = ask(show(20, [object('coins', { id: 'u2', coins: 20 })]), two);
  assert.equal(source.kind, 'strong');
  assert.equal(source.read.cell.key.id, 'u2');
  assert.equal(source.confirmed, true);
  is('strong users.coins[u2]', show(20, [json('coins', { id: 'u2', coins: 20 })]), two);
  is('strong users.coins[u1]', show(20, [coins('u2', { distance: 2 }), coins('u1')]), two);
});

test('evidence bound to a React key wins over an equally near one', () => {
  is('strong users.coins[u2]', show(20, [coins('u1', { row: 'loose' }), coins('u2', { row: 'bound' })]), two);
  is('weak users.coins[u2]', show(20, [coins('u1'), coins('u2', { row: 'bound' })], { rowHints: ['u2'] }), two);
  is('candidates users.coins[u1] users.coins[u2]', show(20, [coins('u1'), coins('u2')]), two);
  is('weak users.coins[u2]', show(20, [coins('u1'), coins('u2')], { rowHints: ['u2'] }), two);
});

test('passed evidence never gives strong; if it points to another cell: candidates', () => {
  const alone = ask(show(20, [coins('u1', { passed: true })]), u1);
  assert.equal(say(alone), 'weak users.coins[u1]');
  assert.equal(alone.confirmed, false);
  const signedIn = coins('u1', { passed: true });
  is('candidates users.coins[u2] users.coins[u1]', show(20, [signedIn, coins('u2', { distance: 2 })]), two);
  is('strong users.coins[u2]', show(20, [signedIn, coins('u2', { distance: 2, row: 'bound' })]), two);
});

test('loose, rival, cut, or a literal number: weak instead of strong', () => {
  for (const [evidence, more] of [[{ row: 'loose' }, {}], [{}, { rival: true }], [{}, { cut: true }], [{}, { literal: true }]]) {
    const source = ask(show(20, [coins('u2', evidence)], more), two);
    assert.equal(say(source), 'weak users.coins[u2]');
    assert.equal(source.confirmed, evidence.row !== 'loose');
  }
  const bigint = row('users', 'u2', { coins: '20' });      // the driver gives a bigint as text, so the page has a string too
  is('strong users.coins[u2]', show(20, [coins('u2')], { literal: true }), bigint);
});

test('two users have 20, no evidence: candidates; rowHints u2: u2, weak', () => {
  is('candidates users.coins[u1] users.coins[u2]', show(20), two);
  is('weak users.coins[u2]', show(20, [], { rowHints: ['list', 'u2'] }), two);
  is('candidates users.coins[u1] users.coins[u2]', show(20, [], { rowHints: ['u1', 'u2'] }), two);
});

test('the key of order 2 does not pick user 2', () => {
  const users = [...row('users', 7, { points: 20 }), ...row('users', 2, { points: 20 })];
  is('weak users.points[2]', show(20, [], { rowHints: ['2'] }), users);
  is('candidates users.points[7] users.points[2]', show(20, [], { rowHints: ['2'] }), [...users, ...row('orders', 2, { user_id: 7 })]);
});

test('{ level: 1, coins: 20 } does not confirm the row with id 1', () => {
  const source = ask(show(20, [object('coins', { level: 1, coins: 20 })]), row('users', 1, { level: 1, coins: 20 }));
  assert.equal(say(source), 'weak users.coins[1]');
  assert.equal(source.confirmed, false);
});

test('the same id under the name the code gave it confirms, under any other name it says nothing', () => {
  const aliased = ['u1', 'u2'].flatMap((id) => row('users', id, { coins: 20 }, { keyNames: { id: 'userId' } }));
  is('strong users.coins[u2]', show(20, [object('coins', { user_id: 'u2', coins: 20 })]), aliased);
  is('candidates users.coins[u1] users.coins[u2]', show(20, [object('coins', { owner: 'u2', coins: 20 })]), aliased);
  is('strong users.coins[u2]', show(20, [object('balance', { id: 'u2', balance: 20 })]), [...u1, ...row('users', 'u2', { coins: 20 }, { codeName: 'balance' }), ...u2]);
});

test('a key of two columns: both have to be there', () => {
  const members = ['u1', 'u2'].flatMap((user) => row('members', { team_id: 't1', user_id: user }, { role: 'admin' }));
  is('strong members.role[t1,u2]', show('admin', [object('role', { teamId: 't1', userId: 'u2', role: 'admin' })]), members);
  is('candidates members.role[t1,u1] members.role[t1,u2]', show('admin', [object('role', { teamId: 't1', role: 'admin' })]), members);
  is('missing', show('admin', [object('role', { teamId: 't2', role: 'admin' })]), members);
  is('weak members.role[u9,t9]', show('owner'), [...row('members', { team_id: 't9', user_id: 'u9' }, { role: 'owner' }), ...row('members', { user_id: 'u9', team_id: 't9' }, { role: 'owner' })]);
});

test('the text is the id itself', () => {
  const reads = [...row('users', 7, { id: 7, name: 'Ali' }), ...row('posts', 7, { id: 7, title: 'Hello' })];
  is('strong posts.id[7]', show(7, [object('id', { id: 7, title: 'Hello' })]), reads);
});

test('{ id: comment id, body, coins } with a user of the same id: the object belongs to the comment, no strong for the user', () => {
  const comment = row('comments', 1, { body: 'Hi', created_at: '2026-12-27T12:00:00.000+03:00' });
  const users = (first) => [...comment, ...row('users', 1, { name: 'Ali', coins: first, created_at: '2026-01-02T03:00:00.000+03:00' }), ...row('users', 2, { name: 'Bora', coins: 20 })];
  is('candidates users.coins[1] users.coins[2]', show(20, [object('coins', { id: 1, body: 'Hi', coins: 20 })]), users(20));
  is('weak users.coins[2]', show(20, [object('coins', { id: 1, body: 'Hi', coins: 20 })]), users(75));
  is('candidates users.coins[1] users.coins[2]', show(20, [object('coins', { id: 1, createdAt: '2026-12-27T09:00:00.000Z', coins: 20 })]), users(20));
  is('strong users.coins[1]', show(20, [object('coins', { id: 1, name: 'Ali', coins: 20 })]), users(20));
  is('strong users.coins[1]', show(20, [object('coins', { id: 1, coins: 20 })]), users(20));      // a tie changes nothing
});

test('{ id: comment id, authorId, coins }: the id of the author is there under its own name, so the author is confirmed', () => {
  const authors = [1, 2].flatMap((id) => row('users', id, { coins: 20 }, { keyNames: { id: 'authorId' } }));
  is('strong users.coins[2]', show(20, [object('coins', { id: 1, body: 'Hi', authorId: 2, coins: 20 })]), [...row('comments', 1, { body: 'Hi' }), ...authors]);
});

test('the props { id: order id, coins } count only if no object further up confirms a cell', () => {
  const props = coins('u1', { asProp: true });
  is('strong users.coins[u2]', show(20, [props, coins('u2', { distance: 2, row: 'bound' })]), two);
  is('strong users.coins[u1]', show(20, [props, coins('u2', { distance: 2, row: 'loose' })]), two);
  is('strong users.coins[u1]', show(20, [props]), two);
  is('cache users.coins[u2]', show(20, [props, coins('u2', { distance: 2 })]), [...u1, ...row('users', 'u2', { coins: 20 }, { requestId: 'before' })]);
});

test('a second object in the same component holds the value too: candidates; with a row hint: weak', () => {
  const evidence = [coins('u2', { row: 'bound' }), object('total', { total: 20 })];
  is('candidates users.coins[u2] users.coins[u1]', show(20, evidence), two);
  is('weak users.coins[u2]', show(20, evidence, { rowHints: ['u2'] }), two);
  is('weak users.coins[u2]', show(20, evidence), u2);
  is('strong users.coins[u2]', show(20, [evidence[0], object('total', { total: 20 }, { distance: 2 })]), two);
  for (const more of [{ row: 'loose' }, { passed: true }, { from: 'json', requestId: 'page' }]) is('strong users.coins[u2]', show(20, [evidence[0], object('total', { total: 20 }, more)]), two);
});

test('a nearer object holds the value and does not confirm the cell: weak, or candidates if another cell fits', () => {
  // a shop with fixed packs; the signed-in user happens to have as many coins as the small pack costs
  const pack = (more) => object('price', { id: 'small', title: 'Small pack', price: 20 }, more), answer = json('coins', { id: 'u1', name: 'Ali', coins: 20 });
  const about = (evidence, reads = u1) => { const source = ask(show(20, evidence, { rowHints: ['small'] }), reads); return [say(source), source.confirmed]; };
  assert.deepEqual(about([pack(), coins('u1', { distance: 2 }), answer]), ['weak users.coins[u1]', true]);
  assert.deepEqual(about([pack(), answer]), ['weak users.coins[u1]', false]);
  assert.deepEqual(about([pack({ row: 'loose' }), answer]), ['weak users.coins[u1]', false]);
  assert.deepEqual(about([object('price', { title: 'Small pack', price: 20 }, { asProp: true }), answer]), ['weak users.coins[u1]', false]);
  is('candidates users.coins[u1] users.coins[u2]', show(20, [pack(), coins('u1', { distance: 2 })]), two);
  is('weak users.coins[u1]', show(20, [pack(), coins('u1', { distance: 2 })], { rowHints: ['small', 'u1'] }), two);
  // <Stat label="Coins" value={me.coins} /> only hands the value on
  for (const more of [{ asProp: true }, { passed: true }]) is('strong users.coins[u1]', show(20, [object('value', { label: 'Coins', value: 20 }, more), coins('u1', { distance: 2 })]), two);
});

/**
 * `props`: what the component of the text got, one of them the 20 on screen. `itemKey`: the key that tells it from its neighbours.
 * The page around it holds the signed-in user, who has 20 coins.
 */
function handed(key, props, itemKey, { reads = u1, also = [], rowHints = itemKey ? [itemKey] : [], ...more } = {}) {
  const evidence = [object(key, props, { asProp: true, itemKey }), coins('u1', { distance: 2, ...more }), json('coins', { id: 'u1', name: 'Ali', coins: 20 }), ...also];
  const source = ask(show(20, evidence, { rowHints }), reads, { page: ['page', 'pay'] });
  return [say(source), source.confirmed].join();
}
test('single fields of another thing as props: weak, if its id or the key of the component is no known row', () => {
  const pack = { id: 'small', title: 'Small pack', price: 20 }, { id: _, ...withoutId } = pack, amount = { id: 'price_1Q', currency: 'usd', amount: 20 };
  assert.equal(handed('price', pack, 'small'), 'weak users.coins[u1],true');             // <Pack key={pack.id} {...pack} />, or field by field
  assert.equal(handed('price', withoutId, 'small'), 'weak users.coins[u1],true');        // <Pack key={pack.id} title={pack.title} price={pack.price} />
  assert.equal(handed('price', pack, null), 'weak users.coins[u1],true');
  assert.equal(handed('amount', amount, 'price_1Q', { distance: 3, also: [json('amount', amount, { requestId: 'pay' })] }), 'weak users.coins[u1],true');      // from a payment service
  assert.equal(handed('price', pack, 'small', { reads: two }), 'candidates users.coins[u1] users.coins[u2],');
  assert.equal(handed('coins', { id: 'small', coins: 20 }, null), 'weak users.coins[u1],true');              // <Card id={pack.id} coins={pack.coins} />
});

test('single fields as props with nothing that speaks for another thing: strong', () => {
  const strong = 'strong users.coins[u1],true';
  assert.equal(handed('amount', { amount: 20 }, null), strong);                              // <Price amount={20} />
  assert.equal(handed('value', { value: 20 }, 'u1'), strong);                            // <Coins key={user.id} value={user.coins} />
  assert.equal(handed('value', { id: 7, value: 20 }, '7', { reads: [...u1, ...row('orders', 7, { user_id: 'u1' })] }), strong);      // the coins of the user of order 7
  assert.equal(handed('coins', { name: 'Ali', coins: 20 }, 'row-1'), strong);            // the same name as the column
  for (const itemKey of ['coins', 'Coins', undefined]) assert.equal(handed('value', { label: 'Coins', value: 20 }, itemKey), strong, `${itemKey}`);      // named after the column or the figure
  for (const id of ['coins', 'u1', null]) assert.equal(handed('coins', { id, coins: 20 }, null), strong, `${id}`);
  assert.equal(handed('value', { id: 'coins', value: 20 }, null), strong);               // <Input id="coins" value={user.coins} />
  is('strong cards.id[x]', show(20, [object('id', { id: 20 }, { asProp: true, itemKey: null }), object('id', { code: 'x', id: 20 }, { distance: 2 })]), row('cards', { code: 'x' }, { id: 20 }));      // the `id` is what the text shows
  // keys further up belong to somebody else: the router of Next.js, a page transition, a panel that fades in
  for (const rowHints of [['c-page', 'c', '__PAGE__', '__PAGE__', 'c', 'layout'], ['/shop'], ['wallet', 'c-page']]) {
    assert.equal(handed('value', { label: 'Coins', value: 20 }, null, { rowHints }), strong, rowHints.join());
  }
});

test('a JSON answer shows only that the page once received the value: found, but not confirmed', () => {
  // the order was "pending" and is "shipped" now; "pending" is also the text of a button
  const order = (status) => ({ id: 12, status, customer: 'Ali' }), answer = (status, requestId, more) => json('status', order(status), { requestId, ...more });
  const open = row('orders', 12, order('pending'), { requestId: 'open' }), ship = row('orders', 12, order('shipped'), { requestId: 'ship', fromWrite: true, site: { file: 'app/api/route.ts', line: 14 } });
  const about = (text, evidence, more) => { const source = ask(show(text, evidence, more), [...open, ...ship], { page: ['open', 'ship'], requests: { ship: { method: 'PUT' } } }); return [say(source), source.confirmed]; };
  assert.deepEqual(about('shipped', [object('status', order('shipped')), answer('shipped', 'ship')]), ['strong orders.status[12]', true]);
  assert.deepEqual(about('pending', [answer('pending', 'open')]), ['strong orders.status[12]', false]);
  assert.deepEqual(about('pending', [answer('pending', 'open')], { rowHints: ['pending'], rival: true }), ['weak orders.status[12]', false]);
  assert.deepEqual(about('pending', [answer('pending', 'open', { row: 'loose' })], { rowHints: ['pending'], rival: true }), ['weak orders.status[12]', false]);
  assert.deepEqual(about('pending', []), ['weak orders.status[12]', false]);
  // several answers confirm a cell, the key above the text picks one
  const picked = (evidence) => ask(show(20, evidence, { rowHints: ['u2'] }), two);
  assert.deepEqual([picked([json('coins', { id: 'u1', coins: 20 }), json('coins', { id: 'u2', coins: 20 })])].map((source) => [say(source), source.confirmed]), [['weak users.coins[u2]', false]]);
  assert.deepEqual([picked([coins('u1'), coins('u2')])].map((source) => [say(source), source.confirmed]), [['weak users.coins[u2]', true]]);
});

test('the value on screen lives nowhere: at most weak, unless a React object confirms the cell', () => {
  const answer = json('coins', { id: 'u2', name: 'Bora', coins: 20 });
  is('weak users.coins[u2]', show(20, [answer], { origin: null }), two);
  for (const origin of ['state', 'server', undefined]) is('strong users.coins[u2]', show(20, [answer], { origin }), two);
  // const user = use(load('/api/me')) with the promise kept in a module: no state holds the value, the props of <Coins user={user} /> do
  const source = ask(show(20, [coins('u2'), answer], { origin: null }), two);
  assert.deepEqual([say(source), source.confirmed], ['strong users.coins[u2]', true]);
  is('weak users.coins[u2]', show(20, [coins('u2', { row: 'loose' }), answer], { origin: null }), two);
  is('candidates users.coins[u1] users.coins[u2]', show(20, [], { origin: null }), two);
  is('cache users.coins[u2]', show(20, [coins('u2')], { origin: null }), row('users', 'u2', { coins: 20 }, { requestId: 'before' }));
});

test('a cell of another table with the same name and an unknown row: candidates', () => {
  const evidence = [coins('u2', { row: 'bound' })];
  is('candidates users.coins[u2] wallets.coins[?]', show(20, evidence), [...two, ...row('wallets', null, { coins: 20 })]);
  is('strong users.coins[u2]', show(20, evidence), [...two, ...row('wallets', null, { price: 20 }), ...row('users', null, { coins: 20 }, { site: { file: 'lib/top.ts', line: 3 } })]);
});

test('one fitting cell, no evidence: weak', () => {
  const source = ask(show(20), u2);
  assert.equal(say(source), 'weak users.coins[u2]');
  assert.equal(source.confirmed, false);
  is('weak logs.note[?]', show('Hi'), row('logs', null, { note: 'Hi' }));
});

test('evidence carries another row\'s id: the cell is ruled out', () => {
  is('missing', show(20, [coins('u7')]), u2);
  is('missing', show(20, [coins('u7')]), [...u2, ...row('users', 'u7', { coins: 75 }), ...row('teams', 'u7', { size: 3 })]);
  is('weak users.coins[u2]', show(20, [coins('u7', { row: 'loose' })]), u2);
  is('weak users.coins[u2]', show(20, [coins('u7', { passed: true })]), u2);
  is('weak users.coins[u2]', show(20, [coins('o1')]), [...u2, ...row('orders', 'o1', { total: 5 })]);
  is('missing', show(20, [json('coins', { id: 'u7', coins: 20 })]), row('users', 'u2', { coins: 20 }, { requestId: 'before' }), { requests: { page: { queries: [] } } });
});

test('a day in a key is written in another form on the page: that is not another row', () => {
  const visits = row('visits', { day: '2026-12-27' }, { total: 20 });
  is('weak visits.total[2026-12-27]', show(20, [object('total', { day: '2026-12-26T21:00:00.000Z', total: 20 })]), visits);
});

test('{ ...user, coins: wallet.coins }: weak, wallets.coins, not products.price', () => {
  const reads = [...row('users', 'u1', { name: 'Ali' }), ...row('products', 'p3', { price: 20 }), ...row('wallets', 'w1', { coins: 20 })];
  is('weak wallets.coins[w1]', show(20, [object('coins', { id: 'u1', name: 'Ali', coins: 20 })]), reads);
  is('candidates products.price[p3] wallets.coins[w1]', show(20, [object('coins', { id: 'u1', name: 'Ali', coins: 20 }, { row: 'loose' })]), reads);
});

test('a value the page\'s own request wrote or got back: found, fromWrite', () => {
  const page = ['page', 'buy'], requests = { buy: { method: 'POST' } };
  const reads = [...row('users', 'u1', { coins: 50 }), ...row('users', 'u1', { coins: 20 }, { requestId: 'buy', fromWrite: true })];
  const source = ask(show(20), reads, { page, requests });
  assert.equal(say(source), 'weak users.coins[u1]');
  assert.equal(source.read.fromWrite, true);
  is('strong users.coins[u1]', show(20, [json('coins', { id: 'u1', coins: 20 }, { requestId: 'buy' })]), reads, { page, requests });
});

test('a re-fetched value: the old read no longer explains another text; an object that still holds it does', () => {
  const page = ['page', 'again'], item = (price, more) => row('items', 1, { price }, more);
  const refetched = [...item(30), ...item(45, { requestId: 'again' })];
  is('missing', show(30), refetched, { page });
  is('weak items.price[1]', show(45), refetched, { page });
  is('strong items.price[1]', show(30, [object('price', { id: 1, price: 30 })]), refetched, { page });
  is('weak items.price[1]', show(30, [object('price', { id: 1, price: 30 }, { passed: true })]), refetched, { page });
  is('weak items.price[1]', show(30), [...item(30), ...item(45, { requestId: 'again', site: { file: 'app/other.ts', line: 4 } })], { page });      // another line: the screen may be stale
  is('weak items.price[1]', show(30), [...item(30), ...item(45, { requestId: 'elsewhere' })], { page });
  is('weak items.price[1]', show(30), [...refetched, ...item(30, { requestId: 'again' })], { page });
  is('missing', show(30), [...refetched, ...item(30, { requestId: 'elsewhere' })], { page });      // seen again, but not by this page
  is('weak items.price[2]', show(30), [...refetched, ...row('items', 2, { price: 30 }, { requestId: 'again' })], { page });
});

test('a relational query names users twice: one cell, not two candidates', () => {
  const keyless = (more) => row('users', null, { coins: 20 }, more);
  is('weak users.coins[u2]', show(20), [...keyless(), ...u2]);
  is('candidates users.coins[?] users.coins[u2]', show(20), [...keyless({ site: { file: 'lib/top.ts', line: 3 } }), ...u2]);
  is('candidates users.coins[?] users.coins[u2]', show(20), [...keyless({ requestId: 'again' }), ...u2], { page: ['page', 'again'] });
});

test('row 5,000 of 10,000, truncated: not tied to an equal value in the first 200 rows, missing', () => {
  const truncated = { requests: { page: { truncated: true } } };
  is('missing', show(20), u2, truncated);
  is('missing', show(20, [coins('u5000')]), u2, truncated);
  is('missing', show(70, [json('total', { total: 70 })]), u2, truncated);
  is('missing', show(20), row('users', 'u2', { coins: 20 }, { requestId: 'before' }), truncated);
  is('strong users.coins[u2]', show(20, [coins('u2')]), two, truncated);
  is('cache users.coins[u2]', show(20, [coins('u2')]), row('users', 'u2', { coins: 20 }, { requestId: 'before' }), truncated);
});

test('an older request read it: cache, also when another path filled the cache', () => {
  const before = (id, value, path = 'shop') => row('items', id, { price: value }, { requestId: path });
  const source = ask(show(30, [object('price', { id: 1, price: 30 })]), [...before(1, 30, 'admin'), ...before(2, 30)]);
  assert.equal(say(source), 'cache items.price[1]');
  assert.equal(source.confirmed, true);
  const alone = ask(show(30), before(1, 30, 'admin'));
  assert.equal(say(alone), 'cache items.price[1]');
  assert.equal(alone.confirmed, false);
  is('candidates items.price[1] items.price[2]', show(30), [...before(1, 30), ...before(2, 30)]);
  // "Payment due within 30 days": nothing on this page has the number, and an earlier page had one like it.
  const sentence = { sentence: true, literal: true, origin: null }, silent = ask(show(30, [], sentence), [...before(1, 30), ...row('orders', 30, { id: 30 }, { requestId: 'shop' })]);
  assert.deepEqual([say(silent), silent.place], ['missing', undefined]);
  is('missing', show(30, [], sentence), [...before(1, 30), ...before(2, 30)]);
  is('cache items.price[1]', show(30, [], { ...sentence, sentence: false }), before(1, 30));
  is('cache items.price[1]', show(30, [object('price', { id: 1, price: 30 })], sentence), [...before(1, 30), ...before(2, 30)]);    // an object on the page has it
  is('weak items.price[1]', show(30, [], sentence), row('items', 1, { price: 30 }));                                            // the page read it
  // a cached list: only the object of this row is tied to a key above the text
  const list = [1, 2].map((id) => object('price', { id, price: 30 }, { row: id === 2 ? 'bound' : 'loose' }));
  is('cache items.price[2]', show(30, list), [...before(1, 30), ...before(2, 30)]);
  assert.equal(ask(show(30, [list[0]]), [...before(1, 30), ...before(2, 30)]).confirmed, false);
});

test('the request read only the session, the value came from a cache: cache, not computed', () => {
  const session = row('sessions', 's1', { user_id: 'u1' }), before = (table, id, values) => row(table, id, values, { requestId: 'before' });
  is('cache items.price[1]', show(30, [json('price', { price: 30 })]), [...session, ...before('items', 1, { price: 30 }), ...before('events', 9, { minutes: 30 })]);
  is('computed page price', show(30, [json('price', { price: 30 })]), [...session, ...before('events', 9, { minutes: 30 })]);
});

test('in the JSON answer, in no cell: computed, also for sum(coins)', () => {
  is('computed page total', show(70, [json('total', { total: 70 })]), two);
  is('computed page total', show(70, [json('total', { total: 70 })]), [], { requests: { page: { queries: [LINE] } } });
  is('missing', show(70, [json('total', { total: 70 })]), [], { requests: { page: { queries: [] } } });      // the answer did not come from the database
  is('missing', show(70, [object('total', { total: 70 })]), two);
  const answers = [json('visits', { visits: 70 }), json('total', { items: 2, total: 70 }, { requestId: 'cart' })], queried = { requests: { page: { queries: [LINE] }, cart: { queries: [LINE] } }, page: ['page', 'cart'] };
  is('computed page visits', show(70, answers), [], queried);
  is('computed cart total', show(70, [object('total', { items: 2, total: 70 }), ...answers]), [], queried);      // the component shows `total`
});

test('nowhere: missing', () => {
  is('missing', show('Coins'), two);
  is('missing', show(99, [object('page', { page: 99 })]), two);
});

test('column created_at, field createdAt: strong', () => {
  const day = '2026-12-27T09:00:00.000Z';
  is('strong users.created_at[u2]', show(day, [object('createdAt', { id: 'u2', createdAt: day })]), [...row('users', 'u1', { created_at: day }), ...row('users', 'u2', { created_at: day })]);
});

test('a JSON answer confirms only what its own request read, or a child of it', () => {
  const page = ['me', 'teams'], evidence = [json('points', { id: 1, points: 20 }, { requestId: 'teams' })];
  const read = (requestId) => row('users', 1, { points: 20 }, { requestId });
  assert.equal(ask(show(20, evidence), read('me'), { page }).confirmed, false);
  is('strong users.points[1]', show(20, evidence), read('teams'), { page });
  is('strong users.points[1]', show(20, evidence), read('api'), { page, children: { teams: ['api'] } });
  assert.equal(ask(show(20, evidence), read('api'), { page, children: { me: ['api'] } }).confirmed, false);
  // a caller that hands over `request` and `rowsWithKey` only: a read of any child counts, one of another page request does not
  is('strong users.points[1]', show(20, evidence), read('api'), { page, children: { teams: ['api'] }, without: ['reads'] });
  is('weak users.points[1]', show(20, evidence), read('me'), { page, without: ['reads'] });
});

test('of several reads of a cell: the request that answered with the value, then the newest GET, then the newest', () => {
  const page = ['a', 'b', 'post'], requests = { post: { method: 'POST' } };
  const reads = page.flatMap((requestId) => row('users', 'u2', { coins: 20 }, { requestId }));
  assert.equal(ask(show(20), reads, { page, requests }).read.requestId, 'b');
  assert.equal(ask(show(20, [json('coins', { coins: 20 }, { requestId: 'a' })]), reads, { page, requests }).read.requestId, 'a');
  assert.equal(ask(show(20, [json('coins', { coins: 20 }, { requestId: 'a' })]), [...reads, ...row('users', 'u2', { coins: 20 }, { requestId: 'api' })], { page, requests, children: { a: ['api'] } }).read.requestId, 'api');
  assert.equal(ask(show(20), reads.slice(2), { page, requests }).read.requestId, 'post');
});

test('at most 8 candidates', () => {
  const many = Array.from({ length: 200 }, (_, i) => row('users', i, { level: 1 })).flat();
  assert.equal(ask(show(1), many).reads.length, 8);
  const partial = show(1, [], { origin: 'server', cut: true });
  is('missing', partial, many);
  assert.equal(ask(partial, many.slice(0, 8)).reads.length, 8);
  assert.equal(ask(show(1), many.map((r) => ({ ...r, requestId: 'before' }))).reads.length, 8);
});

test('an `id` with the name of the column says which field it is only beside `value` or a prop with that name', () => {
  const user = coins('u1', { distance: 2, passed: true }), props = (key, fields) => object(key, { id: 'coins', ...fields }, { asProp: true, itemKey: null });
  const me = [json('coins', { id: 'u1', coins: 20 }), coins('u1', { distance: 3 })];
  is('strong users.coins[u1]', show(20, [props('value', { value: 20 }), user, ...me]), u1);                                    // <Input id="coins" value={user.coins} />
  is('strong users.coins[u1]', show(20, [props('coins', { coins: 20 }), user, ...me]), u1);
  is('weak users.coins[u1]', show(20, [props('amount', { amount: 20 }), ...me]), u1);                                          // <Reward id="coins" amount={20} />
  is('weak users.coins[u1]', show(20, [props('price', { price: 20 }), ...me]), u1);
});

test('two answers have the number and the page keeps only the number: both cells, or weak if the other one is a count', () => {
  const page = ['bag', 'wallet'], lamp = row('products', 9, { id: 9, price: 777 }, { requestId: 'bag' }), wallet = row('players', 2, { coins: 777 }, { requestId: 'wallet' });
  const price = json('price', { id: 9, price: 777 }, { requestId: 'bag' }), balance = json('coins', { coins: 777 }, { requestId: 'wallet' });
  is('candidates products.price[9] players.coins[2]', show(777, [price, balance]), [...lamp, ...wallet], { page });
  is('candidates products.price[9] players.coins[2]', show(777, [price, json('balance', { balance: 777 }, { requestId: 'wallet' })]), [...lamp, ...wallet], { page });
  is('strong products.price[9]', show(777, [price]), [...lamp, ...wallet], { page });
  is('strong products.price[9]', show(777, [object('price', { id: 9, price: 777 }), price, balance]), [...lamp, ...wallet], { page });
  const player = row('players', 777, { id: 777 }, { requestId: 'wallet' });
  is('weak products.price[9]', show(777, [price, json('total', { total: 777 }, { requestId: 'wallet' })]), [...lamp, ...player], { page });
  is('weak products.price[9]', show(777, [price, json('playerId', { playerId: 777, name: 'Ali' }, { requestId: 'wallet' })]), [...lamp, ...player], { page });     // "Order 40 created" keeps only the id
});

// A board with ids from 1: task 1 has two comments, and task 2, user 2 and position 2 are there as well.
const tasks = [[1, 3, 3, 0], [2, 1, 5, 1], [4, 2, 8, 2]].flatMap(([id, assigneeId, points, position]) => row('tasks', id, { id, assigneeId, points, position }));
const board = [...tasks, ...[1, 2, 3].flatMap((id) => row('users', id, { id, name: `User ${id}` }))];
const task = (key, id, fields, more) => object(key, { id, title: `Task ${id}`, ...fields }, more);
const looseIds = [task('id', 2, {}, { row: 'loose' }), task('assigneeId', 4, { assigneeId: 2 }, { row: 'loose' }), json('id', { id: 2, title: 'Task 2' }, { row: 'loose' })];

test('a number that the object has under the name of no column was computed: it is not the id with the same number', () => {
  const count = [object('comments', { comments: 2 }), json('comments', { comments: 2 }, { row: 'loose' })];                    // task._count.comments
  is('computed page comments', show(2, [...count, ...looseIds], { rowHints: ['1'] }), board);
  is('computed page comments', show(2, [...count, ...looseIds], { rowHints: ['2'] }), board);
  is('computed page comments', show(0, [object('comments', { comments: 0 }), task('position', 1, { position: 0 }), json('comments', { comments: 0 })]), board);
  is('computed page total', show(8, [object('total', { total: 8 }), json('total', { total: 8 }), json('points', { id: 4, points: 8 }, { row: 'loose' })]), board);
  is('missing', show(2, [object('open', { status: 'TODO', open: 2 }), ...looseIds.slice(0, 2)]), board);                       // the page counted it
});

test('a key, a foreign key or a position is offered only if an object around the text names it', () => {
  is('computed page id', show(2, looseIds), board);                                                                            // tasks.length
  is('missing', show(2), board);
  is('candidates tasks.points[1] users.id[3]', show(3, [task('points', 1, { points: 3 }, { row: 'loose' }), object('id', { id: 3, name: 'User 3' }, { row: 'loose' })]), board);   // and what is left is no claim
  is('candidates coupons.uses_left[9] tasks.id[2] users.id[2]', show(2, [...looseIds, json('uses_left', { id: 9, uses_left: 2 }, { row: 'loose' })]), [...board, ...row('coupons', 9, { uses_left: 2 })]);
  is('strong tasks.id[4]', show(4, [task('id', 4)]), board);
  is('strong tasks.assigneeId[2]', show(1, [task('assigneeId', 2, { assigneeId: 1 })]), board);
  is('strong tasks.position[4]', show(2, [task('position', 4, { position: 2 })]), board);
  is('candidates tasks.position[4] tasks.id[2] users.id[2]', show(2, [task('position', 4, { position: 2 }), ...looseIds]), board);
  is('weak tasks.id[4]', show(4, [task('id', 4, {}, { row: 'bound' }), object('total', { total: 4 })], { rowHints: ['4'] }), board);   // "#4" in row 4 of 4
  const orders = [...row('orders', 7, { id: 7 }), ...row('orders', 'A-7', { id: 'A-7' })];
  is('missing', show(7, [], { origin: 'server' }), orders);
  is('weak orders.id[A-7]', show('A-7', [], { origin: 'server' }), orders);                                                    // no count looks like this
});

test('a field with another name than its column is not a count if the object is that row, or if it is a text', () => {
  is('weak users.coins[u1]', show(20, [object('balance', { id: 'u1', balance: 20 })]), u1);
  is('weak users.name[u1]', show('Ali', [object('author', { author: 'Ali' })]), u1);
  is('computed page balance', show(20, [object('balance', { balance: 20 }), json('balance', { balance: 20 })]), u1);
  is('weak users.coins[u1]', show(20, [object('value', { value: 20 }, { asProp: true })]), u1);                                // <Stat value={me.coins} />
  is('weak users.coins[u1]', show(20, [object('balance', { balance: 20 }), coins('u1', { distance: 2 })]), u1);
});

test('the id of a cart line is not the id of its product, even after a query that called that one id', () => {
  const line = { id: 2, quantity: 2, product_id: 5, name: 'Dice', price: 1250 };
  const cart = [...row('cart_items', 2, { id: 2, quantity: 2 }), ...row('products', 5, { product_id: 5, name: 'Dice', price: 1250 }, { keyNames: { id: 'product_id' } })];
  const other = [...row('products', 2, { product_id: 2, name: 'Dice', price: 1250 }, { keyNames: { id: 'product_id' } }), ...row('products', 2, { id: 2, name: 'Dice', price: 1250 }, { requestId: 'buy' })];
  is('strong cart_items.quantity[2]', show(2, [object('quantity', line, { row: 'bound' })], { rowHints: ['2'] }), cart);
  is('strong cart_items.quantity[2]', show(2, [object('quantity', { ...line, product_id: 2 }, { row: 'bound' })], { rowHints: ['2'] }), [...cart.slice(0, 2), ...other], { page: ['page', 'buy'] });
  const both = [object('id', line, { row: 'bound' }), object('quantity', line, { row: 'bound' }), object('quantity', { ...line, id: 3 }, { row: 'loose' })];
  is('candidates cart_items.id[2] cart_items.quantity[2]', show(2, both, { rowHints: ['2'] }), [...cart, ...row('cart_items', 3, { id: 3, quantity: 2 })]);
});

const stock = row('products', 9, { id: 9, name: 'Lamp', stock: 40 }), order = row('orders', 40, { id: 40, total: 3 }, { requestId: 'order' });
const shop = [...stock, ...order], both = { page: ['page', 'order'] };
const inStock = json('stock', { id: 9, name: 'Lamp', stock: 40 }), created = (key) => json(key, { [key]: 40 }, { requestId: 'order' });

test('"Order 40 created" beside a product with 40 in stock: the answer that names the order speaks against the stock', () => {
  for (const key of ['orderId', 'order_id', 'userId', 'position']) is('weak products.stock[9]', show(40, [inStock, created(key)]), shop, both);
  is('weak products.stock[9]', show(40, [object('orderId', { orderId: 40 }, { passed: true }), inStock, created('orderId')]), shop, both);
});

test('a list that is shown anyway keeps the key that an answer or an object proves, also under the name of its table', () => {
  const list = 'candidates products.stock[9] orders.id[40]';
  is(list, show(40, [inStock, created('id')]), shop, both);
  for (const key of ['orderId', 'order_id', 'orderID', 'order', 'orders', 'ordersId']) {
    for (const more of [{}, { row: 'loose' }, { asProp: true }]) is(list, show(40, [object(key, { [key]: 40 }, { distance: 1, ...more }), inStock]), shop, both);
    is(list, show(40, [object('number', { number: 40 }), inStock, created(key)]), shop, both);                                     // only the answer names it
  }
  for (const [table, key] of [['categories', 'categoryId'], ['addresses', 'addressId'], ['boxes', 'box_id'], ['Order', 'orderId'], ['order_items', 'orderItemId']]) {
    is(`candidates products.stock[9] ${table}.id[40]`, show(40, [object(key, { [key]: 40 }), inStock]), [...stock, ...row(table, 40, { id: 40 })]);
  }
  // Nothing says that the number is the id of an order, or it was another request that said so.
  is('candidates products.stock[9]', show(40, [object('number', { number: 40 }), inStock]), shop, both);
  is('candidates products.stock[9]', show(40, [object('number', { number: 40 }), inStock, json('orderId', { orderId: 40 }, { requestId: 'other' })]), shop, both);
  // It is among the eight.
  const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9], listed = ask(show(40, [...ids.map((id) => json('stock', { id, stock: 40 })), created('orderId')]), [...ids.flatMap((id) => row('products', id, { stock: 40 })), ...order], both);
  assert.deepEqual([listed.reads.length, name({ cell: listed.reads.at(-1).cell })], [8, 'orders.id[40]']);
});

test('a number that a key or a position has is not denied: the source names that cell, though it is not offered', () => {
  const placed = (expected, ...asked) => { const source = ask(...asked); assert.equal(`${say(source)}, ${source.place ? name(source.place) : 'none'}`, expected); };
  const order = row('orders', 1042, { id: 1042, total: 3 }), id = json('id', { id: 1042, total: 3 });
  placed('computed page id, orders.id[1042]', show(1042, [id]), order);
  placed('computed page id, orders.id[1042]', show(1042, [object('number', { number: 1042 }), id]), order);
  placed('missing, orders.id[1042]', show('1,042'), order.slice(0, 1).map((read) => ({ ...read, value: '1,042' })));
  placed('missing, orders.id[1042]', show(1042, [object('number', { number: 1042 })]), order);
  placed('missing, orders.id[1042]', show(1042), order);
  placed('missing, orders.id[1042]', show(1042), order, { requests: { page: { truncated: true } } });
  placed('computed page position, tasks.position[7]', show(4, [json('position', { id: 7, position: 4 })]), row('tasks', 7, { id: 7, position: 4 }));
  placed('missing, orders.id[1042]', show(1042), order.map((read) => ({ ...read, requestId: 'before' })), { page: ['page'] });       // an earlier request read it
  // The nearest object that proves one decides, then the row's own key, then a foreign key.
  const same = [...row('comments', 8, { id: 8, position: 5 }), ...row('comments', 6, { id: 6, user_id: 5 }), ...row('users', 5, { id: 5 }), ...row('orders', 5, { id: 5 })];
  placed('missing, users.id[5]', show(5), same);
  placed('missing, orders.id[5]', show(5, [object('orderId', { orderId: 5 }, { row: 'loose' })]), same);
  placed('computed page user_id, comments.user_id[6]', show(5, [json('user_id', { id: 6, user_id: 5 })]), same);
  // No id is written like this, and a stock is no key.
  const written = (text) => ask(show(text), order.slice(0, 1).map((read) => ({ ...read, value: text }))).place;
  for (const text of ['$1,042', '1042.00', '1042%', '1042 TL', '1K', '1042 h ago']) assert.equal(written(text), undefined, text);
  for (const text of ['#1042', '№ 1042', '1.042', '(1042)']) assert.equal(name(written(text)), 'orders.id[1042]', text);
  placed('computed page total, none', show(412, [json('total', { total: 412 })]), order);
  // The answer calls it a count or a sum.
  for (const key of ['count', '_count', 'total', 'sum', 'length', 'avg', 'orderCount', 'total_sum', 'ratingAvg', 'ORDER_COUNT']) placed(`computed page ${key}, none`, show(1042, [json(key, { [key]: 1042 })]), order);
  for (const key of ['discount', 'account', 'totals', 'countOfOrders', 'number']) placed(`computed page ${key}, orders.id[1042]`, show(1042, [json(key, { [key]: 1042 })]), order);
});

// ---- A page without React: what tells the rows of a list apart is what stands in them.

const shelf = [...row('products', 1, { id: 1, name: 'Mug', price: 12, stock: 31 }), ...row('products', 2, { id: 2, name: 'Cap', price: 15, stock: 24 }), ...row('products', 3, { id: 3, name: 'Bowl', price: 9, stock: 5 }),
  ...row('products', 4, { id: 4, name: 'Mug (blue)', price: 12, stock: 44 }), ...row('products', 7, { id: 7, name: 'Clock', price: 18, stock: 18 }), ...row('products', 8, { id: 8, name: 'Vase', price: 35, stock: 5 }),
  ...row('products', 9, { id: 9, name: 'Sticker', price: 5, stock: 90 })];
const besides = (text, lists, evidence = [], more) => show(text, evidence, { origin: 'server', beside: lists, ...more });
const inList = (key, id) => json(key, Object.fromEntries(shelf.filter(({ cell }) => cell.key.id === String(id)).map(({ codeName, value }) => [codeName, value])), { row: 'loose' });
const fives = [inList('stock', 3), inList('stock', 8), inList('price', 9)];

test('the words beside the text name its row, with an answer that has the list and without one', () => {
  for (const evidence of [[], fives]) {
    is('candidates products.stock[3] products.stock[8] products.price[9]', besides(5, [], evidence), shelf);
    for (const [words, cell] of [['Bowl', 'stock[3]'], ['Vase', 'stock[8]'], ['Sticker', 'price[9]']]) {
      is(`weak products.${cell}`, besides(5, [[words]], evidence), shelf);
      is(`weak products.${cell}`, besides(5, [[`${words}: 5 left`, 'Last one was sold today']], evidence), shelf);
      assert.equal(ask(besides(5, [[words]], evidence), shelf).inRow, true);
    }
  }
  is('weak products.price[1]', besides(12, [['Mug']]), shelf);
  is('weak products.price[4]', besides(12, [['Mug (blue)']]), shelf);
  is('weak products.price[4]', besides(12, [['Price 12'], ['Mug (blue) 12']]), shelf);
});

test('words that name no row, or more than one, change nothing', () => {
  const all = 'candidates products.stock[3] products.stock[8] products.price[9]';
  for (const lists of [[['Last one!']], [['Bowl', 'Vase']], [['Goes well with a Vase', 'Bowl']], [['Bowls'], ['Capital']]]) is(all, besides(5, lists, fives), shelf);
  assert.equal('inRow' in ask(besides(5, [['Bowl', 'Vase']], [inList('stock', 3)]), shelf), false);
  is('candidates products.price[7] products.stock[7]', besides(18, [['Clock']]), shelf);                      // the row is known, the column is not
  const twins = [...shelf, ...row('products', 10, { id: 10, name: 'Bowl', price: 11, stock: 5 })];
  is('candidates products.stock[3] products.stock[10]', besides(5, [['Bowl']]), twins);
  const unknown = row('products', null, { name: 'Bowl', stock: 5 });
  is('weak products.stock[?]', besides(5, [['Bowl']]), unknown);
});

test('a name that other rows have too can be the one of this row as well', () => {
  const all = 'candidates products.stock[3] products.stock[8] products.price[9]';
  const task = (own, row, text = 5) => besides(text, [own], [], { row: [row] });
  is('weak products.stock[3]', task(['Bowl'], ['Bowl', 'Stock', '5', 'Buy']), shelf);
  is('candidates products.stock[3] products.price[9]', task(['Sticker'], ['Bowl', '5', 'Goes with', 'Sticker']), shelf);
  const team = [...row('users', 1, { id: 1, name: 'Ali', points: 5, role: 'lead' }), ...row('users', 2, { id: 2, name: 'Veli', points: 7, role: 'guest' }), ...row('users', 3, { id: 3, name: 'Can', points: 5, role: 'guest' })];
  is('weak users.points[1]', task(['Fix', 'Veli'], ['Fix', 'Ali', '5', 'Veli']), team);                      // Ali has more tasks than this one
  is('candidates users.points[1] users.points[3]', task(['Fix', 'Can'], ['Fix', 'Ali', '5', 'Can']), team);
  assert.equal('inRow' in ask(task(['Fix', 'Veli'], ['Fix', 'Ali', '5', 'Veli']), team), false);
  is('weak users.points[1]', task(['Ali'], ['Ali', 'lead', '5', 'Make guest']), team);
  is(all, task(['Bowl', 'Vase'], ['Bowl', '5', 'Vase']), shelf);
});

test('a label with the name of a row does not hide the row that the text stands in', () => {
  const named = [...shelf, ...row('products', 15, { id: 15, name: 'Stock', price: 49, stock: 77 })], lists = (name, own = [name]) => [[['Stock'], own], { row: [['Stock', '5'], [name, 'Price', '9', 'Stock', '5']] }];
  const [bowl, more] = lists('Bowl');
  is('weak products.stock[3]', besides(5, bowl, [], more), named);
  // An inner list without the outer name in it, and the same row in two sections.
  is('weak products.stock[3]', besides(5, [['Bowl'], ['Vase']], [], { row: [['Bowl', '5'], ['Vase', '5']] }), shelf);
  is('weak products.stock[3]', besides(5, [['Bowl'], ['New']], [], { row: [['Bowl', '5'], ['New', 'Bowl', '5', 'Vase', '5']] }), shelf);
});

test('a name in parts or without its end is not the shorter one', () => {
  const both = 'candidates products.price[1] products.price[4]';
  is(both, besides(12, [['Mug', '(blue)']], [], { row: [['Mug', '(blue)', '12']] }), shelf);
  is(both, besides(12, [['Mug (', 'blu', 'e)']], [], { row: [['Mug (', 'blu', 'e)', '12']] }), shelf);
  is('weak products.price[1]', besides(12, [['Mug']], [], { row: [['Mug', 'blue', '12']] }), shelf);
  for (const text of ['Mug (bl…', 'Mug (bl...', 'Mug (…']) is('weak products.price[4]', besides(12, [[text]]), shelf);
  is(both, besides(12, [['Mug…']]), shelf);
  is(both, besides(12, [['Mug (red…']]), shelf);
  const waiting = [...row('jobs', 1, { id: 1, name: 'Wait...', size: 6 }), ...row('jobs', 2, { id: 2, name: 'Wait and see', size: 6 })];
  is('weak jobs.size[1]', besides(6, [['Wait...']]), waiting);
});

test('a name that ends in a number, and a price behind a name', () => {
  const packs = [[1, 'Pack'], [2, 'Pack 1'], [3, 'Pack 10'], [4, 'Pack 100']].flatMap(([id, name]) => row('packs', id, { id, name, stock: 77 }));
  const of = (id, ...texts) => is(`weak packs.stock[${id}]`, besides(77, [texts.slice(0, 1)], [], { row: [texts] }), packs);
  for (const price of ['1.234,50 ₺', '1,234.50 USD', '₺1.234,50', "1'234.50 CHF"]) {
    of(1, `Pack ${price}`, '77');
    of(2, `Pack 1 ${price}`, '77');
    of(4, `Pack 100: ${price}`, '77');
  }
  of(4, 'Pack 100', '77');
  of(1, 'Pack', '1.234,50 ₺', '77');
  is('candidates packs.stock[1] packs.stock[3]', besides(77, [['Pack']], [], { row: [['Pack', '10', '77']] }), packs);
  is('candidates packs.stock[1] packs.stock[3]', besides(77, [['Pack']], [], { row: [['Pack', '10 left', '77']] }), packs);
});

test('the inner list knows better than the ones around it', () => {
  is('weak products.stock[3]', besides(5, [['Bowl'], ['Bowl', 'Vase', 'Sticker']], fives), shelf);
  is('weak products.stock[3]', besides(5, [['5 in stock'], ['Bowl']], fives), shelf);
  is('candidates products.stock[3] products.stock[8] products.price[9]', besides(5, [['Bowl', 'Vase', 'Sticker'], ['Bowl']], fives), shelf);
  const active = [...row('users', 1, { name: 'Ali', state: 'on hold' }), ...row('users', 2, { name: 'Bora', state: 'on hold' })];
  is('weak users.state[2]', besides('on hold', [['on hold'], ['Bora']]), active);
});

test('a number in a named row is not that of another row, and not surely one of another table', () => {
  is('missing', besides(5, [['Mug']]), shelf);
  is('computed page stock', besides(5, [['Mug']], fives), shelf);
  const player = row('users', 'u1', { id: 'u1', name: 'Mira', coins: 77 }), mine = [json('coins', { id: 'u1', name: 'Mira', coins: 77 })];
  is('strong users.coins[u1]', besides(77, [], mine), [...player, ...shelf]);
  is('strong users.coins[u1]', besides(77, [['Mira']], mine), [...player, ...shelf]);
  is('weak users.coins[u1]', besides(77, [['Mug']], mine), [...player, ...shelf]);                            // 77 sold
  const five = row('users', 'u1', { id: 'u1', name: 'Mira', coins: 5 });
  is('candidates users.coins[u1] products.stock[3]', besides(5, [['Bowl']]), [...five, ...shelf]);
  is('strong products.stock[1]', besides(31, [['Mug']], [json('stock', { id: 1, stock: 31 })]), shelf);        // the answer to a click on this row
});

test('without React a single digit is a strong match only if the page calls it by the name of its column', () => {
  const inList2 = json('level', { id: 'u1', level: 2, coins: 20 }, { row: 'loose' });
  const level = [...row('users', 'u1', { id: 'u1', level: 2, coins: 20 })], mine = (key) => [json(key, { id: 'u1', level: 2, coins: 20 })];
  is('weak users.level[u1]', show(2, mine('level'), { origin: 'server' }), level);
  for (const called of [['Level'], ['stat', 'level'], ['Cart', 'user-level']]) is(`${called.includes('user-level') ? 'weak' : 'strong'} users.level[u1]`, show(2, mine('level'), { origin: 'server', called }), level);
  is('strong users.max_level[u1]', show(2, [json('maxLevel', { id: 'u1', maxLevel: 2 })], { origin: 'server', called: ['Max level'] }), row('users', 'u1', { id: 'u1', max_level: 2 }));
  is('weak users.level[u1]', show(2, [inList2], { origin: 'server', called: ['Level'] }), level);
  is('strong users.coins[u1]', show(20, mine('coins'), { origin: 'server' }), level);
  is('strong users.level[u1]', show(2, [object('level', { id: 'u1', level: 2, coins: 20 })], { origin: 'server' }), level);
});
