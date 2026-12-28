import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { makeFixture } from '../../scripts/fixture.mjs';
import { noMongo, startMongo } from '../support/mongo.mjs';
import { stopTree, until } from '../support/app.mjs';
import { pressCtrlC, startInTerminal } from '../support/console.mjs';
import { noMysql, startMysql } from '../support/mysql.mjs';
import { freePort, startPostgres } from '../support/postgres.mjs';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });

const isAlive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return error.code === 'EPERM';
  }
};
/** Every process that this one has started, and those that they have. */
async function processesUnder(pid) {
  const [program, args] = process.platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }']] : ['ps', ['-A', '-o', 'pid=,ppid=']];
  const all = (await promisify(execFile)(program, args, { windowsHide: true, maxBuffer: 1 << 24 })).stdout.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number));
  const found = [pid];
  for (const one of found) found.push(...all.filter(([child, parent]) => parent === one && !found.includes(child)).map(([child]) => child));
  return found;
}

/** A tab in a profile of its own. `said`: the warnings and errors in its console. */
async function open(t) {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 1000 } });
  t.after(() => context.close());
  const said = [];
  context.on('weberror', (error) => said.push(String(error.error())));
  context.on('console', (message) => {
    // The examples have no icon, and Chrome asks for one.
    if (['warning', 'error'].includes(message.type()) && !message.location().url.endsWith('/favicon.ico')) said.push(`${message.text()} ${message.location().url}`);
  });
  return { page: await context.newPage(), said };
}

const coins = (page) => page.locator('[data-testid="coins"]');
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

/** Ctrl+C in its terminal: nothing of it is left. */
async function end(shop) {
  const started = await processesUnder(shop.child.pid);
  assert.ok(started.length > 2, 'the app has processes of its own');
  await pressCtrlC(shop.child);
  await until(() => shop.child.exitCode !== null, `the end of ${shop.name}`);
  await until(() => !started.some(isAlive), `the end of all that ${shop.name} has started`);
  assert.equal(await shop.answers(), false);
}

async function database(t, driver) {
  const schema = await readFile(new URL('../../fixtures/next/databases/schema.sql', import.meta.url), 'utf8');
  if (driver === 'mongodb' || driver === 'mongoose') {
    const mongo = await startMongo();
    t.after(() => mongo.stop());
    const db = mongo.db('shop'), users = db.collection('users'), products = db.collection('products');
    const seed = new Database(':memory:');
    seed.exec(schema);
    const documents = (table) => seed.prepare(`SELECT * FROM ${table}`).all().map(({ id, ...row }) => ({ _id: id, ...row }));
    const people = documents('users'), rows = documents('products');
    seed.close();
    return {
      url: mongo.url('shop'),
      async reset() {
        await users.deleteMany({});
        await products.deleteMany({});
        await users.insertMany(people);
        await products.insertMany(rows);
      },
      change: () => users.updateOne({ _id: 'u1' }, { $set: { coins: 80 } }),
      source: (table, id, field) => `${table} collection, _id = ${id}, ${field} field`,
    };
  }
  const mysql = driver === 'mysql2' || driver === 'drizzle';
  let url, sql;
  if (driver === 'better-sqlite3') {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'next-db-'));
    url = path.join(folder, 'shop.db');
    const db = new Database(url);
    t.after(async () => { db.close(); await rm(folder, { recursive: true, force: true }); });
    db.pragma('busy_timeout = 5000');
    sql = (text) => db.exec(text);
  } else {
    const server = mysql ? await startMysql() : await startPostgres();
    t.after(() => server.stop());
    ({ url, sql } = server);
  }
  return {
    url,
    async reset() { for (const statement of schema.split(';')) if (statement.trim()) await sql(statement); },
    change: () => sql("UPDATE users SET coins = 80 WHERE id = 'u1'"),
    source: (table, id, field) => `${mysql ? 'shop.' : ''}${table} table, id = ${id}, ${field} column`,
  };
}

async function start(t, driver, mode, db, watched) {
  const folder = await makeFixture('next/databases', 'nextdb');
  const temp = await mkdtemp(path.join(os.tmpdir(), 'bw-next-'));
  const port = await freePort(), url = `http://localhost:${port}`;
  const command = [process.execPath, path.resolve(folder, '../../node_modules/next/dist/bin/next'), 'dev'];
  if (watched) command.unshift(process.execPath, cli);
  const child = startInTerminal(command.map((part) => `"${part}"`).join(' '), { cwd: folder, env: { ...process.env, NODE_OPTIONS: '', NODE_ENV: '', TEMP: temp, TMP: temp, TMPDIR: temp,
    LC_ALL: 'en_US.UTF-8', NEXT_TELEMETRY_DISABLED: '1', DATABASE_URL: db.url, PORT: String(port), DRIVER: driver,
    EXTERNAL: mode === 'external' ? '1' : '', BUNDLE: mode === 'bundled' ? '1' : '' } });
  t.after(async () => {
    await stopTree(child);
    for (const dir of [temp, folder]) await rm(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
  });
  let out = '', err = '';
  child.stdout.setEncoding('utf8').on('data', (part) => { out += part; });
  child.stderr.setEncoding('utf8').on('data', (part) => { err += part; });
  const answers = () => fetch(url + '/api/me').then((response) => response.ok, () => false);
  const wait = (condition, what) => until(() => {
    if (child.exitCode !== null) throw new Error(`It ended with ${child.exitCode}`);
    return condition();
  }, what).catch((error) => { throw new Error(`${error.message}\n${out}\n${err}`); });
  await wait(answers, 'Next.js');
  const file = `lib/${driver}.js`, full = path.join(folder, file);
  return {
    name: driver, url, child, folder, answers, wait, output: () => ({ out, err }),
    async line(mark) {
      const at = (await readFile(full, 'utf8')).split('\n').findIndex((text) => text.endsWith(`// ${mark}`)) + 1;
      assert.ok(at, mark);
      return `${file}:${at}`;
    },
    async edit() {
      const source = await readFile(full, 'utf8');
      const changed = source.replace('ORDER BY id', 'ORDER BY name').replace('orderBy(items.id)', 'orderBy(items.name)').replace('sort({ _id: 1 })', 'sort({ name: 1 })');
      assert.notEqual(changed, source);
      await writeFile(full, '// Saved again.\n' + changed);
    },
  };
}

/** Next prints compile progress, variable timings and a line for each poll of the edited route. */
function terminal({ out, err }) {
  const messages = [], requests = new Set();
  for (const line of out.split(/\r?\n/).map((line) => line.trim())) {
    if (!line || /^(?:✓ (?:Compiled|Ready|Running next.config)|○ Compiling|Turbopack has seen frequent file updates)/.test(line)) continue;
    const request = /^(GET|POST) \S+ \d{3}(?= in )/.exec(line);
    if (request) requests.add(request[0]);
    else messages.push(line.replace(/:\d{4,5}$/, ':port').replace(/ in [\d.]+m?s /, ' in TIME '));
  }
  const errors = err.split(/\r?\n/).filter(Boolean);
  return { messages, requests, errors: errors.filter((line) => !line.startsWith('but-why: ')), tool: errors.filter((line) => line.startsWith('but-why: ')) };
}

async function bundled(folder, driver) {
  const chunks = path.join(folder, '.next/dev/server/chunks');
  const name = driver === 'drizzle' ? 'drizzle-orm' : driver;
  for (const file of await readdir(chunks, { recursive: true })) {
    if (!file.endsWith('.js')) continue;
    const source = await readFile(path.join(chunks, file), 'utf8');
    if (source.includes(`node_modules/${name}/`)) return true;
  }
  return false;
}

async function visit(t, driver, mode, db, watched) {
  await db.reset();
  const shop = await start(t, driver, mode, db, watched);
  const { page, said } = await open(t);
  const cards = {}, replies = [];
  try {
    const get = async (route) => {
      const response = await fetch(shop.url + '/api/' + route);
      if (!response.ok) throw new Error((await response.text()).slice(0, 1200));
      return response.json();
    };
    replies.push(await get('me'));
    await page.goto(shop.url, { waitUntil: 'networkidle' });
    await shows(coins(page), '50');
    await db.change();
    if (watched) cards.stale = await ask(coins(page));
    await page.reload({ waitUntil: 'networkidle' });
    await shows(coins(page), '80');
    const click = async (name, route) => {
      const [response] = await Promise.all([page.waitForResponse('**/api/' + route), page.getByRole('button', { name }).click()]);
      return response.json();
    };
    const buy = click('Buy', 'buy');
    await shop.wait(() => shop.output().out.includes('Buy has read'), 'Buy to read');
    replies.push(await click('Daily reward', 'daily'));
    await page.waitForFunction(() => document.querySelector('[data-testid="coins"]')?.textContent === '180');
    replies.push(await buy);
    await shows(coins(page), '50');
    if (watched) cards.lost = await ask(coins(page));

    await page.goto(shop.url + '/shop', { waitUntil: 'networkidle' });
    await shows(cell(page, 3, 'stock'), '5');
    if (watched) cards.list = await ask(cell(page, 3, 'stock'));
    const button = (name) => inRow(page, 10).getByRole('button', { name });
    const [refresh] = await Promise.all([page.waitForResponse('**/api/products'), button('Reserve').click()]);
    const reserved = await refresh.json();
    assert.equal(reserved.find(({ id }) => id === 10).stock, 37);
    replies.push(reserved);
    if (watched) cards.action = await lastAction(page);
    const [taken] = await Promise.all([page.waitForResponse('**/api/take*'), button('Take one').click()]);
    replies.push(await taken.json());
    await shows(cell(page, 10, 'stock'), '36');

    const html = await page.goto(shop.url + '/server', { waitUntil: 'networkidle' });
    assert.match(await html.text(), /Mug \(blue\)/);
    await shows(cell(page, 4, 'stock'), '44');
    if (watched) cards.server = await ask(cell(page, 4, 'stock'));
    const [change] = await Promise.all([page.waitForResponse('**/api/take*'), inRow(page, 4).getByRole('button', { name: 'Take one' }).click()]);
    assert.deepEqual(await change.json(), { id: 4, stock: 43 });
    await shows(cell(page, 4, 'stock'), '44');
    const lines = {};
    for (const mark of ['READ:me', 'READ:products', 'WRITE:daily', 'WRITE:buy', 'WRITE:failing']) lines[mark] = await shop.line(mark);
    await page.goto('about:blank');
    await shop.edit();
    await shop.wait(async () => (await get('products'))[0].name === 'Basket', 'the edited query');
    await page.goto(shop.url + '/shop', { waitUntil: 'networkidle' });
    await shows(cell(page, 8, 'stock'), '5');
    if (watched) cards.edit = await ask(cell(page, 8, 'stock'));
    const edited = await shop.line('READ:products');
    assert.notEqual(edited, lines['READ:products']);
    replies.push(await get('me'), await get('products'));
    await page.close();
    await end(shop);
    return { replies, cards, lines, edited, said, output: terminal(shop.output()), bundled: await bundled(shop.folder, driver) };
  } catch (error) {
    console.log(driver, mode, watched, shop.output(), cards, said);
    throw error;
  }
}

const libraries = { postgres: 'postgres.js', mysql2: 'mysql2', 'better-sqlite3': 'better-sqlite3 13.2.0', drizzle: 'mysql2, Drizzle',
  mongodb: 'MongoDB 7.9.0', mongoose: 'MongoDB 7.9.0, Mongoose 9.13.7' };

function checkCards({ source }, { cards, lines, edited }) {
  const user = { Source: source('users', 'u1', 'coins') + ' (strong match)', Read: `GET /api/me, ${lines['READ:me']}`, choices: [] };
  const product = (id, match, Read) => ({ Source: `${source('products', id, 'stock')} (${match} match)`, Read, Written: 'not seen', more: [], causes: [], choices: [] });
  assert.deepEqual(cards, {
    stale: { ...user, Written: 'not seen', more: ['Current value: 80. I did not see this change.'], causes: ['Likely cause: stale screen'] },
    lost: { ...user, Written: `"Buy", ${lines['WRITE:buy']}`, Before: `180, "Daily reward", ${lines['WRITE:daily']}`, more: [], causes: ['Likely cause: lost write'] },
    list: product(3, 'weak', `GET /api/products, ${lines['READ:products']}`),
    action: [`Not saved: the request returned 200 and its write was rolled back (${lines['WRITE:failing']}).`],
    server: product(4, 'strong', `GET /server, ${lines['READ:products']}`),
    edit: product(8, 'strong', `GET /api/products, ${edited}`),
  });
}

describe('Next.js databases', { concurrency: 2 }, () => {
  for (const [driver, mode] of [['postgres'], ['mysql2'], ['better-sqlite3'], ['mongodb'], ['mongoose'], ['drizzle'], ['mysql2', 'external'], ['mongoose', 'bundled']]) {
    const skip = driver === 'mysql2' || driver === 'drizzle' ? noMysql : driver.startsWith('mongo') && noMongo;
    test(`${driver} ${mode ?? 'default'}`, { skip }, async (t) => {
      const db = await database(t, driver);
      const plain = await visit(t, driver, mode, db, false);
      const result = await visit(t, driver, mode, db, true);
      assert.deepEqual(result.replies, plain.replies);
      const [initial, daily, buy, , taken, final] = result.replies;
      assert.deepEqual([initial.coins, daily, buy, taken, final.coins], [50, { coins: 180 }, { coins: 50 }, { id: 10, stock: 36 }, 50]);
      assert.deepEqual([plain.said, result.said], [[], []]);
      const bundled = mode ? mode === 'bundled' : ['postgres', 'mysql2', 'drizzle'].includes(driver);
      assert.deepEqual([plain.bundled, result.bundled], [bundled, bundled]);
      assert.deepEqual(plain.output.tool, []);
      assert.deepEqual(plain.output.errors, []);
      const watching = mode === 'external' ? 'mysql2 3.27.0' : mode === 'bundled' ? 'MongoDB 7.9.0, Mongoose' : libraries[driver];
      checkCards(db, result);
      const { tool, ...output } = result.output;
      assert.deepEqual({ ...output, tool: [] }, plain.output);
      assert.equal(tool.at(-1), 'but-why: ready: hold Alt on the page and click a value');
      // Libraries loaded more than a second apart get separate lines.
      const names = tool.slice(0, -1).flatMap((line) => {
        assert.match(line, /^but-why: watching: /);
        return line.slice('but-why: watching: '.length).split(', ');
      });
      assert.deepEqual(names.sort(), watching.split(', ').sort());
    });
  }
});
