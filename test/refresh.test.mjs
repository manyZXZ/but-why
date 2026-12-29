// The page script looks at pages that a click has changed, and the real history, card and X-ray say whether the old value on them is stale.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { allowed } from './support/speed.mjs';
import { world } from './support/world.mjs';

const place = (path) => fileURLToPath(new URL(path, import.meta.url));
const REACTS = { 19: '', 18: '-18' };
const bundle = async (options) => (await build({ bundle: true, write: false, format: 'iife', target: 'es2022', logLevel: 'error', ...options })).outputFiles[0].text;
const collector = bundle({ globalName: 'collector', stdin: { contents: 'export * from "./evidence.js"; export { startNet } from "./net.js";', resolveDir: place('../dist/overlay') } });
const fixtures = Object.fromEntries(Object.entries(REACTS).map(([version, suffix]) => [version, bundle({ entryPoints: [place('./fixtures/evidence/refresh.jsx')], jsx: 'automatic', jsxDev: true,
  define: { 'process.env.NODE_ENV': '"development"' }, alias: { react: place(`../node_modules/react${suffix}`), 'react-dom': place(`../node_modules/react-dom${suffix}`) } })]));
let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome', headless: true }); });
after(async () => { await browser?.close(); });

const TABLES = { orders: { id: 'int4!', status: 'text', customer: 'text' }, products: { id: 'int4!', name: 'text', price: 'float8', stock: 'int4' }, reviews: { id: 'int4!', rating: 'float8' },
  bookings: { id: 'int4!', day: 'date', room: 'int4' }, carts: { id: 'int4!', total: 'float8' }, items: { id: 'int4!', name: 'text' }, notes: { id: 'int4!', text: 'text' }, accounts: { id: 'int4!', plan: 'text', seats: 'int4' },
  cart_items: { id: 'int4!', cart_id: 'int4', product: 'text', qty: 'int4' } };
const ROWS = {
  cart_items: [{ id: 31, cart_id: 3, product: 'Mug', qty: 2 }, { id: 32, cart_id: 3, product: 'Plate', qty: 1 }],
  orders: [{ id: 12, status: 'pending', customer: 'Ali' }, { id: 13, status: 'shipped', customer: 'Bora' }, { id: 14, status: 'shipped', customer: 'Can' }],
  products: [{ id: 3, name: 'Mug', price: 20, stock: 2 }, { id: 4, name: 'Plate', price: 35, stock: 10 }], carts: [{ id: 3, total: 40 }], items: [{ id: 1, name: 'Old mug' }, { id: 2, name: 'Plate' }], reviews: [{ id: 7, rating: 3 }], bookings: [{ id: 4, day: '2027-01-05', room: 12 }], notes: [{ id: 5, text: 'call back' }], accounts: [{ id: 1, plan: 'free', seats: 5 }],
};
/** The rows that a request to this address reads. `body`: what it changes in them. */
function rowsAt(address, body) {
  const { pathname, searchParams } = new URL(address, 'http://shop.localhost'), [, , table, id] = pathname.split('/'), wanted = searchParams.get('status');
  return { table, id, rows: ROWS[table].filter((row) => (id ? row.id === Number(id) : !wanted || row.status === wanted)).map((row) => ({ ...row, ...body })) };
}
/** What the app answers. Nobody needs the id of their own account. */
function answerAt(address, body) {
  const { table, id, rows } = rowsAt(address, body), all = table === 'accounts' ? rows.map(({ id: _, ...rest }) => rest) : rows;
  return id ? all[0] : all;
}

/** Types and picks, clicks, waits until the answer is there and the page has been still for three frames, and asks about one text. */
async function ask(version, name, text, { pick, type }) {
  const page = await browser.newPage(), errors = [], calls = [];
  try {
    page.on('pageerror', ({ message }) => errors.push(message)).on('console', (message) => message.type() === 'error' && errors.push(message.text()));
    await page.route('**/*', (route) => {
      const request = route.request(), { pathname, search } = new URL(request.url()), address = pathname + search, body = request.postDataJSON(), method = request.method();
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      if (!pathname.startsWith('/api/')) return route.fulfill({ status: 204 });
      const id = `request ${calls.push({ id: `request ${calls.length + 1}`, address, method, body })}`;
      return route.fulfill({ json: method === 'DELETE' ? { ok: true } : answerAt(address, body), headers: { 'x-but-why-request': id } });
    });
    await page.goto('http://shop.localhost/');
    await page.evaluate(([data, wanted]) => { window.data = data; window.page = wanted; }, [{ account: answerAt('/api/accounts/1'), orders: ROWS.orders, order: ROWS.orders[0], product: ROWS.products[0], review: ROWS.reviews[0], booking: ROWS.bookings[0], cart: ROWS.carts[0], items: ROWS.items, plenty: ROWS.products[1] }, name]);
    await page.addScriptTag({ content: await collector });
    await page.evaluate(() => collector.startNet(null));
    await page.addScriptTag({ content: await fixtures[version] });
    if (pick) await page.selectOption('[data-t="pick"]', pick);
    if (type) await page.fill('[data-t="type"]', type);
    await page.click('[data-t="act"]');
    await page.waitForFunction((wanted) => {
      const now = document.body.innerHTML, isAnswered = window.__BUT_WHY_PAGE__.requests.some(({ method, json }) => method !== 'GET' && json);
      window.still = isAnswered && now === window.last && document.querySelector(`[data-t="${wanted}"]`) ? (window.still ?? 0) + 1 : 0;
      window.last = now;
      return window.still >= 3;
    }, text, { timeout: allowed(10_000) });
    const shown = await page.evaluate((wanted) => {
      const node = document.querySelector(`[data-t="${wanted}"]`).firstChild, locales = ['en-US'];
      collector.beginSearch();
      return { text: node.data, locales, ...collector.evidenceFor(node, node.data, locales, window.__BUT_WHY_PAGE__.requests) };
    }, text);
    assert.deepEqual(errors, []);
    return { shown, calls };
  } finally {
    await page.close();
  }
}

/** What the server did for these calls. `page`: what the document itself has read, for a page that starts with data of the server. */
function serverOf(calls, page) {
  const w = world(TABLES);
  for (const { id, address, method, body } of [...(page ? [{ id: 'page', address: page }] : []), ...calls]) {
    const { table, id: one, rows } = rowsAt(address, body), [[column, value] = []] = Object.entries(body ?? {});
    if (method === 'DELETE') w.request(id, `DELETE ${address}`, { click: 'Delete' }).sql(id, `app/api/${table}/[id]/route.ts:14`, `DELETE FROM ${table} WHERE ${one ? 'id' : 'cart_id'} = $1`, [one ?? 3], { rowCount: one ? 1 : rows.length }).response(id);
    else if (body) w.request(id, `PUT ${address}`, { click: 'Save' }).sql(id, `app/api/${table}/[id]/route.ts:14`, `UPDATE ${table} SET ${column} = $1 WHERE id = $2 RETURNING *`, [value, one], { table, rows }).response(id);
    else w.request(id, `GET ${address}`).sql(id, `app/${table}/data.ts:6`, `SELECT * FROM ${table}${one ? ' WHERE id = $1' : ''}`, one ? [one] : [], { table, rows }).response(id);
  }
  return w;
}

const NO = 'no', changed = (table) => `stale: app/api/${table}/[id]/route.ts:14`, SHIPPED = changed('orders'), LEFT = changed('products'), GONE = changed('items'), PAID = 'stale';
const ORDER = '/api/orders/12', ORDERS = '/api/orders', MUG = '/api/products/3', ITEMS = '/api/items';
// `right` is what a person would say who knows the page. These answers were written down before the rule that gives them.
// `said`: what the tool says where it is wrong. It keeps quiet about a stale value rather than accuse a healthy page.
for (const [name, text, old, right, why, { page, said = right, ...act } = {}] of [
  ['Undo', 'was', 'pending', NO, 'the page tells what the status was, to offer the way back'],
  ['Sale', 'was', '$20.00', NO, 'the old price is crossed out beside the new one', { page: MUG }],
  ['Stars', 'star-3', '3', NO, 'the five answers are written out, and the chosen one is only marked', { page: '/api/reviews/7' }],
  ['Queue', 'filter', 'pending', NO, 'the heading names the filter, and what is done leaves the list'],
  ['Routed', 'param', 'pending', NO, 'the filter stands in the address'],
  ['Routed', 'title', 'pending', NO, 'the filter stands in the address, and the heading is a component'],
  ['Aside', 'filter', 'pending', NO, 'the filter is at the top, and the open order is loaded further down'],
  ['Changed', 'was', 'pending', NO, 'the message names the old value and the new one'],
  ['UndoRows', 'was', 'pending', NO, 'every row says what it was', { page: ORDERS }],
  ['Details', 'was', 'pending', NO, 'the row of the list is two rows of a table, and the first one has the new value', { page: ORDERS }],
  ['Moved', 'was', 'Jan 5, 2027', NO, 'the new day stands in a sentence', { page: '/api/bookings/4' }],
  ['Average', 'was', '3', NO, 'the new average is rounded', { page: '/api/reviews/7' }],
  ['Cleared', 'was', 'call back', NO, 'the note is gone, and nothing can stand in its place'],
  ['Plans', 'plan-free', 'free', NO, 'both plans are written out, and the answer has no id', { page: '/api/accounts/1' }],
  ['Steps', 'step', 'pending', NO, 'the steps are written out', { page: ORDER }],
  ['SaleNine', 'was', '$20.00', NO, 'the new price has one digit', { page: MUG }],
  ['Rated', 'was', '3', NO, 'the new average is 4.25 and shown as 4.3', { page: '/api/reviews/7' }],
  ['Limit', 'limit', '10', NO, 'so many per customer, and as many were in stock', { page: '/api/products/4' }],
  ['Paid', 'paid', '$40.00', NO, 'what was paid is remembered, and "Your cart is empty" is the new total', { page: '/api/carts/3' }],
  ['PaidLater', 'paid', '$40.00', NO, 'the same in a message of its own'],
  ['SoldOut', 'bought', '10', NO, 'all that was left is bought, and "Sold out" is the new stock', { page: '/api/products/4' }],
  ['Room', 'room', '12', NO, 'the heading names the room, and its last booking has moved'],
  ['Deleted', 'gone', 'Old mug', NO, 'the message names what is gone'],
  ['DeletedBelow', 'gone', 'Old mug', NO, 'the message names what is gone, and the server made the list again', { page: ITEMS }],
  ['DeletedOrder', 'gone', 'Ali', NO, 'the page of the order says that it is gone', { page: ORDER }],
  ['Receipt', 'line', 'Mug', NO, 'what was bought is listed once more, and paying has emptied the cart'],
  ['Messages', 'gone', 'Old mug', NO, 'the message names what is gone, as an entry in a list of messages'],
  ['Paged', 'gone', 'Old mug', NO, 'the same, and the page keeps its items in an object'],
  ['Reviews', 'count', '2', NO, 'two reviews are counted, and by chance two are in stock', { page: MUG }],
  ['PaidStays', 'line', 'Mug', PAID, 'the paid cart is still on the screen', { said: NO }],
  ['OwnStore', 'status', 'pending', SHIPPED, 'the store of the app keeps the old status', { said: NO }],
  ['Listed', 'item-1', 'Old mug', GONE, 'the list still has the row'],
  ['ListedByIndex', 'item-1', 'Old mug', GONE, 'the same, and its keys only count the rows'],
  ['ServerRows', 'item-1', 'Old mug', GONE, 'the list still has the row, and only the server knows of the list', { page: ITEMS }],
  ['ServerList', 'item-1', 'Old mug', GONE, 'the same, and no component on the page knows the row', { page: ITEMS }],
  ['ServerNames', 'item-1', 'Old mug', GONE, 'the same, and the component in the row knows only the name', { page: ITEMS }],
  ['Price', 'price', '$20.00', LEFT, 'the new price is typed, and rounded it would be the old one', { page: MUG, type: '19.99' }],
  ['Count', 'stock', '2', LEFT, 'nothing is left, but that is only typed', { page: MUG, type: '0' }],
  ['Memoized', 'row-12', 'pending', SHIPPED, 'a row is only drawn again if its id changes'],
  ['Beside', 'row-12', 'pending', SHIPPED, 'the answer goes into the panel, and the table keeps its own row'],
  ['Message', 'status', 'pending', SHIPPED, 'a message says what was saved, and the status above it is still the one from the server', { page: ORDER, said: NO }],
  ['Edited', 'row-12', 'pending', SHIPPED, 'only the select beside it has the new value', { pick: 'shipped' }],
  ['EditedList', 'row-12', 'pending', SHIPPED, 'only the select beside it has the new value, and the rows came from the server', { page: ORDERS, pick: 'shipped' }],
  ['Draft', 'status', 'pending', SHIPPED, 'only the draft in the form has the new value', { page: ORDER, type: 'shipped' }],
  ['Copied', 'status', 'pending', SHIPPED, 'the child has copied the status when it was new'],
  ['Forgotten', 'status', 'pending', SHIPPED, 'the memo does not depend on the order'],
  ['Elsewhere', 'status', 'pending', SHIPPED, 'the answer goes into another state'],
  ['Stock', 'stock', '2', LEFT, 'one is chosen, and by coincidence one is left', { page: MUG }],
  ['Count', 'stock', '2', LEFT, 'the new stock is typed and nowhere else', { page: MUG, type: '9' }],
]) test(`${name}, ${text}: ${right === NO ? 'healthy' : 'stale'}, ${why}${said === right ? '' : ' (missed: a healthy page can look the same)'}`, async () => {
  await Promise.all(Object.keys(REACTS).map(async (version) => {
    const { shown, calls } = await ask(version, name, text, act), w = serverOf(calls, page), now = calls.at(-1).method === 'DELETE' ? 'gone' : Object.values(calls.at(-1).body)[0];
    assert.equal(shown.text, old);
    assert.equal(await w.cause(shown.text, [...(page ? ['page'] : []), ...calls.map(({ id }) => id)], now, shown), said, `React ${version}, held: ${JSON.stringify(shown.held)}`);
  }));
});
