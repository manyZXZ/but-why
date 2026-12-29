import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import pg from 'pg';
import { chromium } from 'playwright';
import { installSets, makeFixture, readNow } from '../../scripts/fixture.mjs';
import { nodeBinary } from '../../scripts/with-node.mjs';
import { hasEnded, stopTree, until } from '../support/app.mjs';
import { pressCtrlC, startInTerminal } from '../support/console.mjs';
import { noMysql, startMysql } from '../support/mysql.mjs';
import { isAlive, processesUnder } from '../support/processes.mjs';
import { freePort, startPostgres } from '../support/postgres.mjs';
import { allowed } from '../support/speed.mjs';
import { temporary } from '../support/temporary.mjs';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
/** `shop`: the file of that page. `stays`: a link leads to another page without loading a new document, and the data for `/server` comes from `behindLink` then. `dev`: the program of its dev command. */
const apps = {
  express: { shop: 'pages.mjs', stays: false, behindLink: '/server' },
  sveltekit: { shop: 'src/routes/shop/+page.svelte', stays: true, behindLink: '/server/__data.json', dev: ['vite/bin/vite.js', 'dev'] },
  nuxt: { shop: 'app/pages/shop.vue', stays: true, behindLink: '/api/products' },
  astro: { shop: 'src/pages/shop.astro', stays: false, behindLink: '/server' },
};

let postgres, browser;
before(() => Promise.all([installSets(...Object.keys(apps)), nodeBinary('22.15.0')]));
before(async () => {
  await readNow('express');                                  // the only one that runs with `node --watch`
  postgres = await startPostgres();
  browser = await chromium.launch({ channel: 'chrome' });
});
after(async () => {
  await browser?.close();
  await postgres?.stop();
});

/** A copy of an example with a database and a temp folder of its own, started in a terminal of its own with the tool in front of its dev command. */
async function start(t, name, driver, version) {
  const undo = [];
  t.after(async () => { for (const step of undo.reverse()) await step(); });
  const removeLater = (place) => undo.push(() => rm(place, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 }));
  const folder = await makeFixture(`web/${name}`, name);
  removeLater(folder);
  const temp = await mkdtemp(path.join(temporary, 'bw-web-'));
  removeLater(temp);

  const SQL = `server/utils/with-${driver}.mjs`;
  const schema = await readFile(path.join(folder, 'schema.sql'), 'utf8');
  let DATABASE_URL, sql;
  if (driver === 'better-sqlite3') {
    DATABASE_URL = path.join(temp, 'shop.db');
    const db = new Database(DATABASE_URL);
    undo.push(() => db.close());
    db.pragma('busy_timeout = 5000');
    db.exec(schema);
    sql = (text) => db.exec(text);
  } else if (driver === 'mysql2') {
    const mysql = await startMysql();
    undo.push(() => mysql.stop());
    DATABASE_URL = mysql.url;
    sql = mysql.sql;
    for (const statement of schema.split(';')) if (statement.trim()) await sql(statement);
  } else {
    const database = `web_${randomUUID().replaceAll('-', '')}`;
    await postgres.sql(`create database ${database}`);
    DATABASE_URL = postgres.url.replace(/[^/]*$/, database);
    const client = new pg.Client({ connectionString: DATABASE_URL });
    await client.connect();
    undo.push(() => client.end());
    await client.query(schema);
    sql = (text) => client.query(text);
  }

  const port = await freePort(), url = `http://localhost:${port}`, node = version ? await nodeBinary(version) : process.execPath;
  const command = version ? [node, path.join(folder, '../../node_modules', apps[name].dev[0]), ...apps[name].dev.slice(1)] : ['npm', 'run', 'dev'];
  const child = startInTerminal([node, cli, ...command].map((part) => `"${part}"`).join(' '), { cwd: folder, env: { ...process.env, NODE_OPTIONS: '', NODE_ENV: '', TEMP: temp, TMP: temp, TMPDIR: temp,
    LC_ALL: 'en_US.UTF-8', NUXT_TELEMETRY_DISABLED: '1', ASTRO_TELEMETRY_DISABLED: '1', DATABASE_URL, PORT: String(port), DRIVER: driver } });
  undo.push(() => stopTree(child));
  const said = { out: '', err: '' };
  child.stdout.setEncoding('utf8').on('data', (part) => { said.out += part; });
  child.stderr.setEncoding('utf8').on('data', (part) => { said.err += part; });
  const answers = () => fetch(url, { headers: { accept: 'text/html' } }).then((response) => response.ok, () => false);
  const wait = (condition, what) => until(() => {
    if (child.exitCode !== null) throw new Error(`It ended with ${child.exitCode}`);
    return condition();
  }, what, allowed(60_000)).catch((error) => { throw new Error(`${name}: ${error.message}\n${said.out}\n${said.err}`); });
  await wait(answers, 'the first page');

  return {
    ...apps[name], name, url, folder, child, wait, answers,
    SQL, sql, users: driver === 'mysql2' ? 'shop.users' : 'users', products: driver === 'mysql2' ? 'shop.products' : 'products',
    output: () => said.out, said: () => `${said.out}\n${said.err}`, tool: () => said.err.split(/\r?\n/).filter((line) => line.startsWith('but-why: ')).map((line) => line.slice('but-why: '.length)),
    /** Where the line of the SQL with this mark stands now. */
    async line(mark) {
      const at = (await readFile(path.join(folder, SQL), 'utf8')).split('\n').findIndex((text) => text.endsWith(`// ${mark}`)) + 1;
      assert.ok(at, `No "// ${mark}" in ${SQL}`);
      return `${SQL}:${at}`;
    },
    async edit(file, change) {
      const text = await readFile(path.join(folder, file), 'utf8'), changed = change(text);
      assert.notEqual(changed, text, `an edit of ${file}`);
      await writeFile(path.join(folder, file), changed);
    },
  };
}

/** A tab in a profile of its own. `said`: the warnings and errors in its console. `state`: what it shows and has asked for, for the message of a step that failed. */
async function open(t) {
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
const go = (step, shop, page, state) => step(shop, page).catch(async (error) => { throw new Error(`${error.stack}\n${await state()}\n${shop.said()}`); });

/** The first visit of a page can load it twice: Vite prepares the packages that it finds on the way. */
async function warmUp(shop) {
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
async function ask(place) {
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
async function balance(shop, page) {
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
async function list(shop, page) {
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
async function drawn(shop, page) {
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
async function edited(shop, page) {
  const first = async () => (await (await fetch(`${shop.url}/api/products`)).json())[0].name;
  // Leave the server page before its automatic reload can race the navigation to /shop.
  await page.goto('about:blank');
  await shop.edit(shop.SQL, (text) => `// Saved again.\n${text.replace('products ORDER BY id', 'products ORDER BY name')}`);
  await shop.wait(() => first().then((name) => name === 'Basket', () => false), 'the new SQL');
  await page.goto(`${shop.url}/shop`, { waitUntil: 'networkidle' });
  const card = about(shop.products, 8, 'stock', { Read: `GET /api/products, ${await shop.line('READ:products')}` });
  assert.deepEqual(await ask(cell(page, 8, 'stock')), card);

  await shop.edit(shop.shop, (text) => text.replace('<h1>Shop</h1>', '<h1>Shop again</h1>'));
  if (shop.name === 'express') {                             // nothing there tells the page that its file was saved
    await shop.wait(() => fetch(`${shop.url}/shop`).then(async (response) => (await response.text()).includes('Shop again'), () => false), 'the new page');
    await page.reload();
  }
  await page.getByRole('heading', { name: 'Shop again' }).waitFor();
  await shows(cell(page, 8, 'stock'), '5');
  assert.deepEqual(await ask(cell(page, 8, 'stock')), card);
}

/** Ctrl+C in its terminal: nothing of it is left. */
async function end(shop) {
  const started = await processesUnder(shop.child.pid);
  assert.ok(started.length > 2, 'the app has processes of its own');
  await pressCtrlC(shop.child);
  await until(() => hasEnded(shop.child), `the end of ${shop.name}`);
  await until(() => !started.some(isAlive), `the end of all that ${shop.name} has started`);
  assert.equal(await shop.answers(), false);
}

/** The tool's lines. On a slow machine an app may load its database library more than 4 s after its first answer, and then the tool says first that it has not seen one yet. */
const toolLines = (shop) => shop.tool().filter((line) => !process.env.CI || !line.startsWith('I have not seen your app use a database library'));

const versions = { pg: 'pg 8.23.1', postgres: 'postgres.js 4.4.0', mysql2: 'mysql2 3.27.0', 'better-sqlite3': 'better-sqlite3 13.2.0' };
function lines(name, driver) {
  // Nuxt includes all four modules in its server bundle.
  const watched = name === 'nuxt' ? Object.values(versions).join(', ') : versions[driver];
  return ['will watch: pg, postgres.js, mysql2, better-sqlite3', `watching: ${watched}`, 'ready: hold Alt on the page and click a value'];
}

describe('pages without React', { concurrency: 5 }, () => {
  const cases = { pg: Object.keys(apps), postgres: ['express', 'nuxt'], 'better-sqlite3': ['sveltekit', 'astro'], mysql2: ['express', 'nuxt'] };
  for (const [driver, names] of Object.entries(cases)) for (const name of names) test(`${name} with ${driver}`, { timeout: allowed(180_000), skip: driver === 'mysql2' && noMysql }, async (t) => {
    const shop = await start(t, name, driver);
    await warmUp(shop);
    const { page, said, state } = await open(t);
    for (const step of [balance, list, drawn, edited]) await t.test(step.name, () => go(step, shop, page, state));
    assert.deepEqual([toolLines(shop), said], [lines(name, driver), []]);
    await end(shop);
  });

  test('sveltekit on Node 22.15.0, started without npm', { timeout: allowed(180_000) }, async (t) => {
    const shop = await start(t, 'sveltekit', 'pg', '22.15.0');
    await warmUp(shop);
    const { page, said, state } = await open(t);
    for (const step of [balance, drawn]) await go(step, shop, page, state);
    assert.deepEqual([toolLines(shop), said], [lines('sveltekit', 'pg'), []]);
    await end(shop);
  });
});
