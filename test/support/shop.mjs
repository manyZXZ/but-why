// What is done in the browser with an example shop, whatever its server is written in. A test starts the shop and gives these steps what they need to know of it:
// `name`, `url`, `sql`, `users`, `products`, `line`, `edit`, `wait`, `output`, `said`, `answers`, `child`, `stays`, `behindLink`,
// `SQL` (the file with the queries), `shop` (the file of that page), `sign` (what begins a comment in the SQL file, before a mark)
// and, if the query of the products is not written in SQL, `byName` (what to replace in it so that they come in the order of their names).
// `reloadsItself`: a page hears that its file was saved. `savesAtOnce`: both files of `edited` are saved before the server starts again.
// `saved`: what the server needs after each save, to start again.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hasEnded, until } from './app.mjs';
import { pressCtrlC } from './console.mjs';
import { isAlive, processesUnder } from './processes.mjs';

/** Where a marked line of the SQL file stands, and how a file of the shop in this folder is saved again. */
export const places = (folder, SQL, sign) => ({
  SQL, sign,
  /** Where the line of the SQL with this mark stands now. */
  async line(mark) {
    const at = (await readFile(path.join(folder, SQL), 'utf8')).split('\n').findIndex((text) => text.trimEnd().endsWith(`${sign} ${mark}`)) + 1;
    assert.ok(at, `No "${sign} ${mark}" in ${SQL}`);
    return `${SQL}:${at}`;
  },
  async edit(file, change) {
    const text = await readFile(path.join(folder, file), 'utf8'), changed = change(text);
    assert.notEqual(changed, text, `an edit of ${file}`);
    await writeFile(path.join(folder, file), changed);
  },
});

/** A tab in a profile of its own. `said`: the warnings and errors in its console. `state`: what it shows and has asked for, for the message of a step that failed. */
export async function open(browser, t) {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 1000 } });
  t.after(() => context.close());
  const said = [];
  context.on('weberror', (error) => said.push(String(error.error())));
  context.on('console', (message) => {
    // The examples have no icon, and Chrome asks for one.
    if (['warning', 'error'].includes(message.type()) && !message.location().url.endsWith('/favicon.ico')) said.push(`${message.text()} ${message.location().url}`);
  });
  const page = await context.newPage(), asked = [], began = performance.now(), now = () => ((performance.now() - began) / 1000).toFixed(1);
  page.on('framenavigated', (frame) => asked.push({ about: `${now()} s: the page ${frame.url()}` }));
  page.on('request', (request) => asked.push({ request, about: `${now()} s: ${request.method()} ${request.url()}`, end: 'no answer yet' }));
  for (const event of ['requestfinished', 'requestfailed']) page.on(event, (request) => {
    const one = asked.find((other) => other.request === request);
    if (one) one.end = `${event.slice(7)} at ${now()} s`;
  });
  const state = async () => [`At ${now()} s the page says:`, await page.locator('body').innerText({ timeout: 5_000 }).catch(String), 'The card says:', await page.locator('but-why .card').innerText({ timeout: 1_000 }).catch(() => 'there is none'),
    ...asked.slice(-40).map(({ about, end = '' }) => `${about} ${end}`), ...said].join('\n');
  return { page, said, state };
}

/** Runs one step. When it fails, the message says what the page and the app were doing. */
export const go = (step, shop, page, state) => step(shop, page).catch(async (error) => { throw new Error(`${error.stack}\n${await state()}\n${shop.said()}`); });

/** The first visit of a page can load it twice: Vite prepares the packages that it finds on the way. */
export async function warmUp(browser, shop) {
  const context = await browser.newContext(), page = await context.newPage(), answers = [];
  page.on('response', (response) => answers.push(`${response.status()} ${response.url()}`));
  for (const address of ['/', '/shop', '/server', '/']) {
    await page.goto(shop.url + address, { waitUntil: 'networkidle' });
    await page.locator(address === '/' ? '#coins:has-text("50")' : '[data-product="14"]').waitFor().catch((error) => {
      throw new Error(`${shop.name} ${address}: ${error.message}\n${answers.join('\n')}\n${shop.said()}`);
    });
  }
  await context.close();
}

const coins = (page) => page.locator('#coins');
const inRow = (page, id) => page.locator(`[data-product="${id}"]`);
const cell = (page, id, column) => inRow(page, id).locator(`.${column}`);
const shows = (place, text) => place.and(place.page().getByText(text, { exact: true })).waitFor();

/** Alt+click on this value. The lines of the card without their times, what else it says and its causes. */
export async function ask(place) {
  const page = place.page(), card = page.locator('but-why .card');
  await place.scrollIntoViewIfNeeded();
  await page.waitForTimeout(450);                            // two taps on Alt within 400 ms lock the mode
  const { x, y, width, height } = await place.boundingBox();
  await page.keyboard.down('Alt');
  await page.mouse.click(x + width / 2, y + height / 2);
  await page.keyboard.up('Alt');
  await card.getByRole('heading', { name: `Why ${await place.textContent()}?` }).waitFor();
  await card.getByRole('button', { name: 'Copy for AI' }).waitFor();
  const lines = await card.locator('dt').evaluateAll((names) => names.map((name) => [name.textContent, name.nextElementSibling.textContent]));
  const answer = { ...Object.fromEntries(lines.map(([name, text]) => [name, text.replace(/(?:just now|\d+ (?:s|min) ago), /, '')])),
    more: await card.locator('.body > p').allTextContents(), causes: await card.locator('.cause h3').allTextContents(), choices: await card.locator('[data-do^="choose"]').allTextContents() };
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'detached' });
  return answer;
}
/** What such a card says about one cell. */
const about = (table, id, column, more, match = 'weak') => ({ Source: `${table} table, id = ${id}, ${column} column (${match} match)`, Written: 'not seen', more: [], causes: [], choices: [], ...more });
const STALE = 'Likely cause: stale screen', LOST = 'Likely cause: lost write';

/** One number on the page. Somebody else changes it, then two clicks run into each other. */
export async function balance(shop, page) {
  const Read = `GET /api/me, ${await shop.line('READ:me')}`;
  await page.goto(shop.url);
  await shows(coins(page), '50');
  assert.deepEqual(await ask(coins(page)), about(shop.users, 'u1', 'coins', { Read }, 'strong'));
  await shop.sql("UPDATE users SET coins = 80 WHERE id = 'u1'");
  assert.deepEqual(await ask(coins(page)), about(shop.users, 'u1', 'coins', { Read, more: ['Current value: 80. I did not see this change.'], causes: [STALE] }, 'strong'));

  await page.reload({ waitUntil: 'networkidle' });
  await shows(coins(page), '80');
  await Promise.all([page.waitForRequest('**/api/buy'), page.getByRole('button', { name: 'Buy' }).click()]);
  await shop.wait(() => shop.output().includes('Buy has read'), 'the read of Buy'); // it waits now
  await page.getByRole('button', { name: 'Daily reward' }).click();
  // The reward can disappear between two locator retries. Check every frame, and only once.
  await page.waitForFunction(() => document.querySelector('#coins')?.textContent === '180');
  await shows(coins(page), '50');
  assert.deepEqual(await ask(coins(page)), about(shop.users, 'u1', 'coins', { Read, Written: `"Buy", ${await shop.line('WRITE:buy')}`,
    Before: `180, "Daily reward", ${await shop.line('WRITE:daily')}`, causes: [LOST] }));
}

/** A list that the browser has loaded. Bowl and Vase have 5 in stock, which is the price of the Sticker too. */
export async function list(shop, page) {
  const Read = `GET /api/products, ${await shop.line('READ:products')}`, product = (id, column, more) => about(shop.products, id, column, { Read, ...more });
  await page.evaluate(() => { window.isSame = true; });
  await page.getByRole('link', { name: 'Shop' }).click();
  await shows(cell(page, 3, 'stock'), '5');
  assert.equal(await page.evaluate(() => window.isSame === true), shop.stays, 'whether the link has loaded a new document');
  for (const [id, column] of [[3, 'stock'], [8, 'stock'], [9, 'price'], [4, 'price']]) assert.deepEqual(await ask(cell(page, id, column)), product(id, column));
  // Its price is 18 too. The words of the row do not say which of the two this is.
  assert.deepEqual((await ask(cell(page, 7, 'stock'))).choices, [`${shop.products} table, id = 7, price column`, `${shop.products} table, id = 7, stock column`]);

  await page.getByRole('button', { name: 'Cheapest first' }).click();
  await until(() => page.locator('[data-product]').first().getAttribute('data-product').then((id) => id === '9'), 'the sorted list');
  for (const id of [8, 11]) assert.deepEqual(await ask(cell(page, id, 'stock')), product(id, 'stock'));

  await inRow(page, 11).getByRole('button', { name: 'Take one' }).click();
  await shows(cell(page, 11, 'stock'), '23');
  const taken = await ask(cell(page, 11, 'stock'));
  assert.deepEqual([taken.Source.replace(/ \(.*/, ''), taken.Written, taken.Before], [`${shop.products} table, id = 11, stock column`, `"Take one", ${await shop.line('WRITE:take')}`, `24, read with ${Read}`]);
  assert.deepEqual(await ask(cell(page, 2, 'stock')), product(2, 'stock'));

  await Promise.all([page.waitForResponse('**/api/products'), inRow(page, 10).getByRole('button', { name: 'Reserve' }).click()]);
  assert.deepEqual(await lastAction(page), [`Not saved: the request returned 200 and its write was rolled back (${await shop.line('WRITE:failing')}).`]);
  await shop.sql('UPDATE products SET stock = 40 WHERE id = 10');
  assert.deepEqual(await ask(cell(page, 10, 'stock')), product(10, 'stock', { more: ['Current value: 40. I did not see this change.'], causes: [STALE] }));
}

/** The card of the last click, from the corner of the page. */
async function lastAction(page) {
  const card = page.locator('but-why .card');
  await page.waitForTimeout(450);
  await page.keyboard.down('Alt');
  await page.locator('but-why .corner button', { hasText: 'Reserve' }).click();
  await card.waitFor();
  await page.keyboard.up('Alt');
  const said = await card.locator('.cause > :not(.dot)').allTextContents();
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'detached' });
  return said;
}

/** A page that the server has drawn. Its rows do not follow what a click changes. */
export async function drawn(shop, page) {
  await page.getByRole('link', { name: 'Server' }).click();
  await page.getByRole('heading', { name: 'From the server' }).waitFor();
  await shows(cell(page, 8, 'stock'), '5');
  assert.deepEqual(await ask(cell(page, 8, 'stock')), about(shop.products, 8, 'stock', { Read: `GET ${shop.behindLink}, ${await shop.line('READ:products')}` }), 'behind a link');

  assert.match(await (await fetch(`${shop.url}/server`, { headers: { accept: 'text/html' } })).text(), /Mug \(blue\)/);
  await page.goto(`${shop.url}/server`, { waitUntil: 'networkidle' });
  assert.deepEqual(await page.evaluate(() => window.__BUT_WHY_PAGE__.requests.filter(({ path }) => path.startsWith('/api')).length), 0);
  const Read = `GET /server, ${await shop.line('READ:products')}`, product = (id, column, more) => about(shop.products, id, column, { Read, ...more });
  for (const [id, column] of [[3, 'stock'], [9, 'price'], [2, 'stock']]) assert.deepEqual(await ask(cell(page, id, column)), product(id, column));
  await Promise.all([page.waitForResponse('**/api/take*'), inRow(page, 4).getByRole('button', { name: 'Take one' }).click()]);
  assert.deepEqual(await ask(cell(page, 4, 'stock')), product(4, 'stock', { Then: `43, "Take one", ${await shop.line('WRITE:take')}`, causes: [STALE] }));
}

/** Saves the file with the SQL, then the page. The tool goes on, with the lines as they are now. */
export async function edited(shop, page) {
  const first = async () => (await (await fetch(`${shop.url}/api/products`)).json())[0].name;
  // Leave the server page before its automatic reload can race the navigation to /shop.
  await page.goto('about:blank');
  await shop.edit(shop.SQL, (text) => `${shop.sign} Saved again.\n${text.replace(...shop.byName ?? ['products ORDER BY id', 'products ORDER BY name'])}`);
  const savePage = () => shop.edit(shop.shop, (text) => text.replace('<h1>Shop</h1>', '<h1>Shop again</h1>'));
  if (shop.savesAtOnce) await savePage();
  await shop.saved?.();
  await shop.wait(() => first().then((name) => name === 'Basket', () => false), 'the new SQL');
  await page.goto(`${shop.url}/shop`, { waitUntil: 'networkidle' });
  const card = about(shop.products, 8, 'stock', { Read: `GET /api/products, ${await shop.line('READ:products')}` });
  assert.deepEqual(await ask(cell(page, 8, 'stock')), card);

  if (!shop.savesAtOnce) {
    await savePage();
    await shop.saved?.();
  }
  if (!shop.reloadsItself) {                                 // nothing there tells the page that its file was saved
    await shop.wait(() => fetch(`${shop.url}/shop`).then(async (response) => (await response.text()).includes('Shop again'), () => false), 'the new page');
    await page.reload();
  }
  await page.getByRole('heading', { name: 'Shop again' }).waitFor();
  await shows(cell(page, 8, 'stock'), '5');
  assert.deepEqual(await ask(cell(page, 8, 'stock')), card);
}

/** Ctrl+C in its terminal: nothing of it is left. */
export async function end(shop) {
  const started = await processesUnder(shop.child.pid);
  assert.ok(started.length > 2, 'the app has processes of its own');
  await pressCtrlC(shop.child);
  await until(() => hasEnded(shop.child), `the end of ${shop.name}`);
  await until(() => !started.some(isAlive), `the end of all that ${shop.name} has started`);
  assert.equal(await shop.answers(), false);
}
