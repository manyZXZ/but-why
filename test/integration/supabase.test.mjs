import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { makeFixture } from '../../scripts/fixture.mjs';
import { stopTree, until } from '../support/app.mjs';
import { freePort } from '../support/postgres.mjs';
import { noPostgrest, startPostgrest } from '../support/postgrest.mjs';
import { allowed } from '../support/speed.mjs';
import { temporary } from '../support/temporary.mjs';

// An app without a server of its own: the page asks the database through supabase-js. Here are the real library, the real server behind it, and the whole tool.

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

describe('Supabase from the page', { skip: noPostgrest }, () => {
  let folder, temp, database, browser, vite, address, err = '';
  before(async () => {
    [folder, temp, browser] = await Promise.all([makeFixture('supabase', 'supabase'), mkdtemp(path.join(temporary, 'bw-supabase-')), chromium.launch({ channel: 'chrome' })]);
    database = await startPostgrest(await readFile(path.join(folder, 'schema.sql'), 'utf8'));
    const port = await freePort();
    address = `http://localhost:${port}/`;
    vite = spawn(process.execPath, [cli, process.execPath, path.join(folder, '../../node_modules/vite/bin/vite.js'), '--port', String(port), '--strictPort'], { cwd: folder, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_OPTIONS: '', NODE_ENV: '', TEMP: temp, TMP: temp, TMPDIR: temp, LC_ALL: 'en_US.UTF-8', VITE_SUPABASE_URL: database.url, VITE_SUPABASE_KEY: database.key } });
    vite.stderr.setEncoding('utf8').on('data', (text) => { err += text; });
    let out = '';
    vite.stdout.setEncoding('utf8').on('data', (text) => { out += text; });
    await until(() => out.includes('ready in'), 'Vite', allowed(60_000));
  });
  after(async () => {
    await browser?.close();
    if (vite) await stopTree(vite);
    await database?.stop();
    for (const place of [folder, temp]) if (place) await rm(place, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });

  /** A page of its own on the rows as they were in the beginning. */
  async function open(t) {
    await database.sql(`delete from orders; insert into orders (id, player_id, total, status) values (10, 1, 12.50, 'open'), (11, 2, 8, 'sent'); update players set coins = case id when 1 then 50 else 40 end`);
    const context = await browser.newContext({ locale: 'en-US' }), page = await context.newPage(), errors = [], sent = [];
    t.after(() => context.close());
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => { if (['warning', 'error'].includes(message.type())) errors.push(message.text()); });
    page.on('request', (request) => { if (request.url().includes('__but-why/api')) sent.push(request.postData()); });
    await page.goto(address);
    await page.getByTestId('coins-1').waitFor();
    const card = page.locator('but-why .card');
    const show = async () => {
      await card.getByRole('button', { name: 'Copy for AI' }).waitFor();
      const lines = await card.locator('dt').evaluateAll((names) => names.map((name) => [name.textContent, name.nextElementSibling.textContent]));
      const answer = { title: await card.locator('h1, h2, [role=heading]').first().textContent(), lines: Object.fromEntries(lines.map(([name, text]) => [name, text.replace(/^(?:just now|\d+ (?:s|min) ago), /, '')])),
        more: await card.locator('.body > p, .cause').allTextContents(), prompt: await card.locator('pre').textContent() };
      await page.keyboard.press('Escape');
      await card.waitFor({ state: 'detached' });
      return answer;
    };
    return { page, errors, sent, click: (name) => page.getByRole('button', { name, exact: true }).click(),
      async ask(id) {
        await page.getByTestId(id).click({ modifiers: ['Alt'] });
        return show();
      },
      async last() {
        await page.keyboard.down('Alt');
        await page.locator('but-why .corner button, but-why .corner').first().click();
        await page.keyboard.up('Alt');
        return show();
      } };
  }
  const line = async (file, mark) => `src/${file}:${(await readFile(path.join(folder, 'src', file), 'utf8')).split('\n').findIndex((text) => text.endsWith(`// ${mark}`)) + 1}`;

  const SOURCE = 'players table, id = 1, coins column (strong match)';
  const coins = (page, value) => page.getByTestId('coins-1').getByText(value, { exact: true }).waitFor();

  test('the terminal, the source of a value, its line, and the value now', async (t) => {
    const { page, ask, sent, errors } = await open(t), read = await line('App.tsx', 'READ:list');
    const fresh = await ask('coins-1');
    assert.deepEqual([fresh.lines, fresh.more], [{ Source: SOURCE, Read: `GET /rest/v1/players, ${read}`, Written: 'not seen' }, []]);
    assert.deepEqual((await ask('order-10')).lines.Source, 'orders table, id = 10, status column (strong match)', 'a row inside of another one');
    await database.sql('update players set coins = 77 where id = 1');
    const old = await ask('coins-1');
    assert.match(old.prompt, /Likely cause: stale screen.* The current value is: 77/);
    const said = () => err.split(/\r?\n/).filter((one) => one.startsWith('but-why: '));
    await until(() => said().length >= 3, 'the lines in the terminal');
    assert.deepEqual(said(),
      ['but-why: will watch: supabase-js (browser)', 'but-why: watching: supabase-js (browser)', 'but-why: ready: hold Alt on the page and click a value']);
    assert.ok(sent.length > 3);
    assert.ok(!sent.some((one) => one.includes(database.key) || /apikey|authorization/i.test(one)), 'the key stays in the page');
    assert.deepEqual(errors, []);
    await page.close();
  });

  test('two that did not see each other, one after the other, and a function of the database', async (t) => {
    const { page, click, ask } = await open(t), [read, coin, buy, daily, call] = await Promise.all([line('App.tsx', 'READ:list'), line('App.tsx', 'READ:coins'), line('App.tsx', 'WRITE:buy'), line('App.tsx', 'WRITE:daily'), line('App.tsx', 'CALL:bonus')]);
    await click('Buy');
    await page.waitForTimeout(100);
    await click('Daily reward');
    await coins(page, '20');
    const lost = await ask('coins-1');
    assert.deepEqual(lost.lines, { Source: SOURCE, Read: `GET /rest/v1/players, ${read}`, Written: `"Buy", ${buy}`, Before: `150, "Daily reward", ${daily}` });
    assert.deepEqual(lost.more, ['Likely cause: lost write"Buy" read 50, then "Daily reward" wrote 150."Buy" wrote 20 without seeing it.']);
    assert.ok(lost.prompt.includes(`(had read 50: ${path.basename(coin)})`), lost.prompt);
    await click('Bonus');
    await coins(page, '25');
    assert.deepEqual((await ask('coins-1')).more, [`Current value: 25. A database function was called here, and I do not see what it writes: ${call}`]);
    // The same two, but the second one waits for the first.
    await database.sql('update players set coins = 50 where id = 1');
    await click('Daily reward');
    await page.waitForTimeout(400);
    await click('Buy');
    await coins(page, '120');
    const fine = await ask('coins-1');
    assert.deepEqual([fine.lines.Written, fine.more], [`"Buy", ${buy}`, []]);
  });

  test('what was not saved, although the app has seen no error', async (t) => {
    const { page, click, last } = await open(t), answered = (method) => page.waitForResponse((answer) => answer.request().method() === method && answer.url().includes('/rest/v1/orders'));
    for (const [name, method, mark] of [['Mark paid', 'PATCH', 'WRITE:paid'], ['Remove', 'DELETE', 'WRITE:remove']]) {
      const answer = answered(method);
      await click(name);
      assert.equal((await answer).status(), 204);
      const { title, more } = await last();
      assert.equal(title, `"${name}", ${method} /rest/v1/orders, 204, 0 rows changed`);
      assert.deepEqual(more, [`Not saved: the write at ${await line('orders.ts', mark)} changed 0 rows.The row is there. Most likely a permission rule (RLS) does not let this user change it.`]);
    }
    assert.deepEqual((await database.sql('select status from orders where id = 10')).rows, [{ status: 'open' }]);
    const answer = answered('POST');
    await click('Order');
    await answer;
    assert.match((await last()).prompt, /returned 401.*\nDatabase error: new row violates row-level security policy for table "orders" \(src\/orders\.ts:13\)/);
  });
});
