// The page script looks at pages that a click has changed, and the real history, card and X-ray say whether the old value on them is stale.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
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

const TABLES = { orders: { id: 'int4!', status: 'text', customer: 'text' }, products: { id: 'int4!', name: 'text', price: 'int4' }, reviews: { id: 'int4!', rating: 'int4' } };
const ROWS = {
  orders: [{ id: 12, status: 'pending', customer: 'Ali' }, { id: 13, status: 'shipped', customer: 'Bora' }, { id: 14, status: 'shipped', customer: 'Can' }],
  products: [{ id: 3, name: 'Mug', price: 20 }],
  reviews: [{ id: 7, rating: 3 }],
};
const CHANGED = { orders: 'status', products: 'price', reviews: 'rating' };
/** The rows that this request reads, or the row as this one leaves it. */
function answerTo(address, body) {
  const { pathname, searchParams } = new URL(address, 'http://shop.localhost'), [, , table, id] = pathname.split('/'), wanted = searchParams.get('status');
  const rows = ROWS[table].filter((row) => (id ? row.id === Number(id) : !wanted || row.status === wanted)).map((row) => ({ ...row, ...body }));
  return { table, id, rows, json: id ? rows[0] : rows };
}

/** Clicks, waits until the answer is there and the page has been still for three frames, and asks about one text. */
async function ask(version, name, text) {
  const page = await browser.newPage(), errors = [];
  try {
    page.on('pageerror', ({ message }) => errors.push(message)).on('console', (message) => message.type() === 'error' && errors.push(message.text()));
    await page.route('**/*', (route) => {
      const request = route.request(), { pathname, search } = new URL(request.url());
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      if (!pathname.startsWith('/api/')) return route.fulfill({ status: 204 });
      return route.fulfill({ json: answerTo(pathname + search, request.postDataJSON()).json, headers: { 'x-but-why-request': `${request.method()} ${pathname}${search}` } });
    });
    await page.goto('http://shop.localhost/');
    await page.evaluate(([data, wanted]) => { window.data = data; window.page = wanted; }, [{ order: ROWS.orders[0], product: ROWS.products[0], review: ROWS.reviews[0] }, name]);
    await page.addScriptTag({ content: await collector });
    await page.evaluate(() => collector.startNet(null));
    await page.addScriptTag({ content: await fixtures[version] });
    await page.click('[data-t="act"]');
    await page.waitForFunction((wanted) => {
      const now = document.body.innerHTML, isAnswered = window.__BUT_WHY_PAGE__.requests.some(({ method, json }) => method === 'PUT' && json);
      window.still = isAnswered && now === window.last && document.querySelector(`[data-t="${wanted}"]`) ? (window.still ?? 0) + 1 : 0;
      window.last = now;
      return window.still >= 3;
    }, text, { timeout: 10_000 });
    const answer = await page.evaluate((wanted) => {
      const node = document.querySelector(`[data-t="${wanted}"]`).firstChild, { requests } = window.__BUT_WHY_PAGE__, locales = ['en-US'];
      collector.beginSearch();
      return { shown: { text: node.data, locales, ...collector.evidenceFor(node, node.data, locales, requests) }, requests: requests.flatMap(({ id, method }) => (id ? { id, method } : [])) };
    }, text);
    assert.deepEqual(errors, []);
    return answer;
  } finally {
    await page.close();
  }
}

/** What the server did for these requests. `page`: the one for the document, for a page that starts with data of the server. */
function serverOf(requests, page) {
  const w = world(TABLES);
  const read = (id, address) => {
    const { table, rows, id: one } = answerTo(address);
    w.request(id, `GET ${address}`).sql(id, `app/${table}/data.ts:6`, `SELECT * FROM ${table}${one ? ' WHERE id = $1' : ''}`, one ? [one] : [], { table, rows }).response(id);
  };
  if (page) read('page', page);
  for (const { id, method } of requests) {
    const address = id.split(' ')[1];
    if (method === 'GET') read(id, address);
    else {
      const { table, id: one } = answerTo(address), column = CHANGED[table], after = { orders: 'shipped', products: 15, reviews: 5 }[table];
      w.request(id, `PUT ${address}`, { click: 'Save' })
        .sql(id, `app/api/${table}/[id]/route.ts:14`, `UPDATE ${table} SET ${column} = $1 WHERE id = $2 RETURNING *`, [after, one], { table, rows: answerTo(address, { [column]: after }).rows }).response(id);
    }
  }
  return w;
}

const SHIPPED = 'stale: app/api/orders/[id]/route.ts:14';
const NOT_YET = ['Queue', 'Memoized', 'Beside', 'Message'];
// The last column is what a person would say who knows the page. These answers were written down before the rule that gives them.
for (const [name, text, old, now, page, why, right] of [
  ['Undo', 'was', 'pending', 'shipped', null, 'the page tells what the status was, to offer the way back', 'no'],
  ['Sale', 'was', '$20.00', 15, '/api/products/3', 'the old price is crossed out beside the new one', 'no'],
  ['Stars', 'star-3', '3', 5, '/api/reviews/7', 'the five answers are written out, and the chosen one is only marked', 'no'],
  ['Queue', 'filter', 'pending', 'shipped', null, 'the heading names the filter, and what is done leaves the list', 'no'],
  ['Memoized', 'row-12', 'pending', 'shipped', null, 'a row is only drawn again if its id changes', SHIPPED],
  ['Beside', 'row-12', 'pending', 'shipped', null, 'the answer goes into the panel, and the table keeps its own row', SHIPPED],
  ['Message', 'status', 'pending', 'shipped', '/api/orders/12', 'a message says what was saved, and the status above it is still the one from the server', SHIPPED],
]) test(`${name}: ${right === 'no' ? 'healthy' : 'stale'}, ${why}`, { todo: NOT_YET.includes(name) }, async () => {
  for (const version of Object.keys(REACTS)) {
    const { shown, requests } = await ask(version, name, text), w = serverOf(requests, page);
    assert.equal(shown.text, old);
    assert.equal(await w.cause(shown.text, [...(page ? ['page'] : []), ...requests.map(({ id }) => id)], now, shown), right, `React ${version}, held: ${JSON.stringify(shown.held)}`);
  }
});
