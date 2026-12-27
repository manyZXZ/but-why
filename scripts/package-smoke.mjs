// Packs the tool and uses the tarball on a fresh Next.js and Drizzle app, as a user would: node scripts/package-smoke.mjs
// With `--offline`, npm takes every package from its own cache and asks the registry nothing.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { stopTree, until } from '../test/support/app.mjs';
import { freePort, startPostgres } from '../test/support/postgres.mjs';
import { sets } from './fixture.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const windows = process.platform === 'win32';
const offline = process.argv.includes('--offline') ? '--offline ' : '';
// One command line, so that npm.cmd starts on Windows too.
const shell = (line, cwd) => promisify(execFile)(line, { cwd, shell: true, maxBuffer: 1 << 26 });
const run = promisify(execFile);

const work = await mkdtemp(path.join(os.tmpdir(), 'bw-smoke-'));
const temp = path.join(work, 'temp');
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
  await mkdir(temp);
  const { stdout: report } = await shell(`npm pack --json --pack-destination "${work}"`, repo);
  const [{ files }] = JSON.parse(report.slice(report.indexOf('[\n')));
  const unwanted = files.map((file) => file.path).filter((file) => !/^(dist\/|LICENSE$|README\.md$|docs\/README\.tr\.md$|package\.json$)/.test(file));
  assert.deepEqual(unwanted, [], 'files that do not belong in the package');
  // Every source map carries its sources: src/ is not in the package.
  for (const { path: file } of files.filter((entry) => entry.path.endsWith('.map'))) {
    const map = JSON.parse(await readFile(path.join(repo, file), 'utf8'));
    assert.ok(map.sources.every((_, at) => map.sourcesContent?.[at]), `${file} points at a source that is not there`);
  }
  const packed = (await readdir(work)).find((name) => name.endsWith('.tgz'));
  assert.ok(packed, 'npm pack made no tarball');
  const tarball = path.join(work, packed);
  const { size } = await stat(tarball);
  assert.ok(size < 3 * 1024 * 1024, `The package is ${size} bytes`);

  // The example app in an empty folder, with packages of its own, as a user's project has them.
  app = path.join(work, 'app');
  for (const part of ['base', 'drizzle']) await cp(path.join(repo, 'fixtures/next', part), app, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(app, 'package.json'), 'utf8'));
  const { prisma, '@prisma/client': client, '@prisma/adapter-pg': adapter, ...dependencies } = sets.next7;
  await writeFile(path.join(app, 'package.json'), JSON.stringify({ ...manifest, dependencies }, null, 2));
  await shell(`npm install ${offline}--no-audit --no-fund`, app);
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

  // A temp folder of its own, so no collector of another run is found. Online, also an npm cache of its own: the install is a first one.
  const began = performance.now();
  const url = await start(`npx ${offline}-y -p "${tarball}" but-why npm run dev`,
    { TEMP: temp, TMP: temp, TMPDIR: temp, ...(offline ? {} : { npm_config_cache: path.join(work, 'npm') }), LC_ALL: 'en_US.UTF-8' });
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
  await rm(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}
