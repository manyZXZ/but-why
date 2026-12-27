// Takes the pictures of the READMEs from a real example app, with the built tool: npm run build && node scripts/readme-assets.mjs
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { stopTree, until } from '../test/support/app.mjs';
import { freePort, startPostgres } from '../test/support/postgres.mjs';
import { makeFixture } from './fixture.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const assets = fileURLToPath(new URL('../docs/assets/', import.meta.url));
// The example's page is bare. The copy gets a styled one and a table of items; the routes that buy and reward stay as they are.
const pageFiles = fileURLToPath(new URL('./readme-page/', import.meta.url));
const windows = process.platform === 'win32';

const work = await mkdtemp(path.join(os.tmpdir(), 'bw-shots-'));
let app, postgres, browser, child;
const output = [];

try {
  browser = await chromium.launch({ channel: 'chrome' });
  app = await makeFixture('next/drizzle', 'next7');
  await cp(path.join(pageFiles, 'app'), path.join(app, 'app'), { recursive: true });
  postgres = await startPostgres();
  const schema = await readFile(path.join(app, 'schema.sql'), 'utf8') + await readFile(path.join(pageFiles, 'items.sql'), 'utf8');
  // One run per language, each with fresh tables and a fresh history. The card follows the browser's language.
  for (const [locale, suffix, cause] of [['en-US', '', 'lost write'], ['tr-TR', '.tr', 'kayıp yazma']]) {
    await postgres.sql(schema);
    const port = await freePort();
    const url = `http://localhost:${port}`;
    child = spawn(process.execPath, [cli, 'npm', 'run', 'dev'], { cwd: app, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TEMP: work, TMP: work, TMPDIR: work, LC_ALL: 'en_US.UTF-8', PORT: String(port), DATABASE_URL: postgres.url,
        NEXT_TELEMETRY_DISABLED: '1', CHECKPOINT_DISABLE: '1' } });
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (part) => output.push(part));
    // A GET compiles a POST route without running it, so the compiler cannot reorder the two requests below.
    for (const route of ['/client', '/api/me', '/api/items', '/api/buy', '/api/daily']) {
      await until(() => fetch(url + route).then(() => true, () => false), route, 120_000);
    }

    const page = await (await browser.newContext({ locale, colorScheme: 'light', viewport: { width: 860, height: 590 },
      deviceScaleFactor: 2 })).newPage();
    await page.goto(`${url}/client`);
    // The example's purchase takes `wait` ms between reading and writing, as a payment would.
    await page.route('**/api/buy', (route) => route.continue({ url: `${route.request().url()}?wait=1500` }));
    const coins = page.getByTestId('coins');
    await coins.waitFor();

    // A lost write: the purchase reads 50, waits 1.5 s, and writes 20 over the reward's 150.
    const answered = (route) => page.waitForResponse((response) => new URL(response.url()).pathname === route, { timeout: 60_000 });
    const bought = answered('/api/buy');
    await page.getByRole('button', { name: 'Buy' }).click();
    await new Promise((resolve) => setTimeout(resolve, 500));  // inside the gap between the read and the write
    const rewarded = answered('/api/daily');
    await page.getByRole('button', { name: 'Daily reward' }).click();
    await Promise.all([bought, rewarded]);
    await until(async () => (await coins.textContent()) === '20', 'the lost write');

    await mkdir(assets, { recursive: true });
    await page.addStyleTag({ content: 'nextjs-portal { display: none }' });    // the badge of `next dev`
    await page.keyboard.down('Alt');
    await page.locator('but-why .marks i').first().waitFor();
    await page.locator('but-why .corner').getByRole('button').waitFor();
    await page.screenshot({ path: path.join(assets, `xray${suffix}.png`), animations: 'disabled' });
    await coins.click();
    const card = page.locator('but-why .card');
    await card.getByText(cause).first().waitFor();
    const [value, box] = [await coins.boundingBox(), await card.boundingBox()];
    const apart = box.x >= value.x + value.width || box.x + box.width <= value.x || box.y >= value.y + value.height || box.y + box.height <= value.y;
    if (!apart) throw new Error('The card covers the value it is about');
    await page.mouse.move(0, 0);
    await page.screenshot({ path: path.join(assets, `card${suffix}.png`), animations: 'disabled' });
    console.log(`The text for the AI (${locale}):\n${await card.locator('pre').textContent()}\n`);
    await page.context().close();
    await stopTree(child);
  }
  console.log(`Pictures are in ${assets}`);
} catch (error) {
  console.error(output.join(''));
  throw error;
} finally {
  await browser?.close();
  if (child) await stopTree(child);
  await postgres?.stop();
  for (const folder of [app, work]) if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}
