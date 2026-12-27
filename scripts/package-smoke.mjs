// Packs the tool and uses the tarball on a fresh Next.js and Drizzle app, as a user would: node scripts/package-smoke.mjs
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { stopTree, until } from '../test/support/app.mjs';
import { freePort, startPostgres } from '../test/support/postgres.mjs';
import { makeFixture } from './fixture.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const windows = process.platform === 'win32';
const run = promisify(execFile);

const work = await mkdtemp(path.join(os.tmpdir(), 'bw-smoke-'));
let app, postgres, browser, child;
const output = [];

/** Starts a command line in the app and waits until it serves the shop page. */
async function start(line, env) {
  const port = await freePort();
  const url = `http://localhost:${port}`;                    // Next.js refuses its own socket on 127.0.0.1
  child = spawn(line, { cwd: app, shell: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env, PORT: String(port), DATABASE_URL: postgres.url, NEXT_TELEMETRY_DISABLED: '1', CHECKPOINT_DISABLE: '1' } });
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (part) => output.push(part));
  await until(async () => {
    if (child.exitCode !== null) throw new Error(`${line} ended with ${child.exitCode}`);
    return fetch(`${url}/client`).then((response) => response.ok, () => false);
  }, line, 120_000);
  return url;
}

const git = (...args) => run('git', ['-c', 'user.name=smoke', '-c', 'user.email=smoke@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd: app });

try {
  await run('npm', ['pack', '--pack-destination', `"${work}"`], { cwd: repo, shell: true, maxBuffer: 1 << 26 });
  const packed = (await readdir(work)).find((name) => name.endsWith('.tgz'));
  assert.ok(packed, 'npm pack made no tarball');
  const tarball = path.join(work, packed);
  const { size } = await stat(tarball);
  assert.ok(size < 3 * 1024 * 1024, `The package is ${size} bytes`);

  app = await makeFixture('next/drizzle', 'next7');
  postgres = await startPostgres();
  await postgres.sql(await readFile(path.join(app, 'schema.sql'), 'utf8'));

  // Once without the tool: Next.js writes files of its own on its first start.
  const plain = await start('npm run dev', {});
  await fetch(`${plain}/server`);
  await stopTree(child);
  await writeFile(path.join(app, '.gitignore'), 'node_modules/\n.next/\n');
  await git('init', '--quiet');
  await git('add', '-A');
  await git('commit', '--quiet', '-m', 'the app before But Why');
  await rm(path.join(app, '.next'), { recursive: true, force: true, maxRetries: 20 });

  browser = await chromium.launch({ channel: 'chrome' });
  const page = await (await browser.newContext({ locale: 'en-US' })).newPage();

  // A temp folder and an npm cache of its own: no collector of another run is found, and the install is a first one.
  const began = performance.now();
  const url = await start(`npx -y -p "${tarball}" but-why npm run dev`,
    { TEMP: work, TMP: work, TMPDIR: work, npm_config_cache: path.join(work, 'npm'), LC_ALL: 'en_US.UTF-8' });
  await page.goto(`${url}/client`);
  const coins = page.getByTestId('coins');
  await coins.waitFor();
  await page.keyboard.down('Alt');
  await page.locator('but-why .marks i').first().waitFor({ timeout: 60_000 });
  await coins.click();
  const card = page.locator('but-why .card');
  await card.getByText('users table').first().waitFor({ timeout: 60_000 });
  const seconds = (performance.now() - began) / 1000;
  await page.keyboard.up('Alt');
  assert.ok(seconds < 120, `The first card took ${seconds.toFixed(1)} s`);

  await stopTree(child);
  const { stdout } = await git('status', '--porcelain');
  assert.equal(stdout, '', `The tool changed files of the app:\n${stdout}`);

  console.log(`package: ${(size / 1024).toFixed(0)} KB\ncommand to first card: ${seconds.toFixed(1)} s\nfiles changed in the app: 0`);
} catch (error) {
  console.error(output.join(''));
  throw error;
} finally {
  await browser?.close();
  if (child) await stopTree(child);
  await postgres?.stop();
  for (const folder of [app, work]) if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}
