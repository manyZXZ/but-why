// Takes the pictures of the READMEs from a real example app, with the built tool: npm run build && node scripts/readme-assets.mjs
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { stopTree, until } from '../test/support/app.mjs';
import { freePort, startPostgres } from '../test/support/postgres.mjs';
import { makeFixture } from './fixture.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const assets = fileURLToPath(new URL('../docs/assets/', import.meta.url));
const windows = process.platform === 'win32';

const work = await mkdtemp(path.join(os.tmpdir(), 'bw-shots-'));
let app, postgres, browser, child;
const output = [];

try {
  app = await makeFixture('scenarios/prisma7', 'next7');
  postgres = await startPostgres();
  await postgres.sql(await readFile(path.join(app, 'schema.sql'), 'utf8'));
  const port = await freePort();
  const url = `http://localhost:${port}`;
  child = spawn(process.execPath, [cli, 'npm', 'run', 'dev'], { cwd: app, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, TEMP: work, TMP: work, TMPDIR: work, LC_ALL: 'en_US.UTF-8', PORT: String(port), DATABASE_URL: postgres.url,
      NEXT_TELEMETRY_DISABLED: '1', CHECKPOINT_DISABLE: '1' } });
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (part) => output.push(part));
  // A GET compiles a POST route without running it, so the compiler cannot reorder the two requests below.
  for (const route of ['/wallet', '/api/wallet', '/api/wallet/buy', '/api/wallet/reward']) {
    await until(() => fetch(url + route).then(() => true, () => false), route, 120_000);
  }

  browser = await chromium.launch({ channel: 'chrome' });
  const page = await (await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 880, height: 560 },
    deviceScaleFactor: 2 })).newPage();
  await page.goto(`${url}/wallet`);
  const coins = page.getByTestId('coins');
  await coins.waitFor();

  // The planted lost write: the purchase reads 50, waits 1.5 s, and writes 20 over the reward's 150.
  const answered = (route) => page.waitForResponse((response) => response.url().endsWith(route), { timeout: 60_000 });
  const bought = answered('/api/wallet/buy');
  await page.getByRole('button', { name: 'Buy' }).click();
  await new Promise((resolve) => setTimeout(resolve, 500));  // inside the gap the example leaves open
  const rewarded = answered('/api/wallet/reward');
  await page.getByRole('button', { name: 'Daily reward' }).click();
  await Promise.all([bought, rewarded]);
  await until(async () => (await coins.textContent()) === '20', 'the lost write');

  await mkdir(assets, { recursive: true });
  await page.keyboard.down('Alt');
  await page.locator('but-why .marks i').first().waitFor();
  await page.locator('but-why .corner').getByRole('button').waitFor();
  await page.screenshot({ path: path.join(assets, 'xray.png'), animations: 'disabled' });
  await coins.click();
  const card = page.locator('but-why .card');
  await card.getByText('lost write').first().waitFor();
  await page.screenshot({ path: path.join(assets, 'card.png'), animations: 'disabled' });
  console.log(`Pictures are in ${assets}\n\nThe text for the AI:\n${await card.locator('pre').textContent()}`);
} catch (error) {
  console.error(output.join(''));
  throw error;
} finally {
  await browser?.close();
  if (child) await stopTree(child);
  await postgres?.stop();
  for (const folder of [app, work]) if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}
