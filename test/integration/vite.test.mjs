import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { installSets, makeFixture } from '../../scripts/fixture.mjs';
import { nodeBinary } from '../../scripts/with-node.mjs';
import { hasEnded, stopTree, until } from '../support/app.mjs';
import { startInTerminal } from '../support/console.mjs';
import { freePort, startPostgres } from '../support/postgres.mjs';
import { noPython, python } from '../support/python.mjs';
import { allowed } from '../support/speed.mjs';
import { temporary } from '../support/temporary.mjs';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const sets = { express: 'vite18', fastify: 'vite19', hono: 'vite19', fastapi: 'vite19' };
const watching = ['watching: pg 8.23.1'], next = ['ready: hold Alt on the page and click a value'];

/** The server in Python: its file, what begins a comment there and what it says when it has started. Its database is a SQLite file. */
const inPython = { fastapi: { source: 'main.py', sign: '#', ready: 'Application startup complete.' } };
const inNode = { source: 'app.ts', sign: '//', ready: 'API is ready' };

let postgres, browser;
before(() => Promise.all([installSets(...new Set(Object.values(sets))), nodeBinary('22.15.0'), nodeBinary('22.24.0')]));
before(async () => {
  if (!noPython) await python('fastapi');                     // making an environment takes longer than a test may
  postgres = await startPostgres();
  browser = await chromium.launch({ channel: 'chrome' });
});
after(async () => {
  await browser?.close();
  await postgres?.stop();
});

/** A copy of an example with a database of its own, and with a temp folder of its own, so that it finds no other collector. */
async function project(t, server, node = process.execPath) {
  const undo = [];
  t.after(async () => { for (const step of undo.reverse()) await step(); });
  const removeLater = (place) => undo.push(() => rm(place, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }));
  const folder = await makeFixture(`vite/${server}`, sets[server]);
  removeLater(folder);
  const temp = await mkdtemp(path.join(temporary, 'bw-vite-'));
  removeLater(temp);

  const app = inPython[server] ?? inNode, schema = await readFile(path.join(folder, 'schema.sql'), 'utf8');
  let DATABASE_URL;
  if (inPython[server]) {
    DATABASE_URL = path.join(temp, 'shop.db');
    const db = new Database(DATABASE_URL);
    db.exec(schema);
    db.close();
  } else {
    const database = `shop_${randomUUID().replaceAll('-', '')}`;
    await postgres.sql(`create database ${database}`);
    DATABASE_URL = postgres.url.replace(/[^/]*$/, database);
    const client = new pg.Client({ connectionString: DATABASE_URL });
    await client.connect();
    await client.query(schema).finally(() => client.end());
  }

  const [port, web] = await Promise.all([freePort(), freePort()]);
  const program = (file) => path.join(folder, '../../node_modules', file);
  const env = { ...process.env, NODE_OPTIONS: '', NODE_ENV: '', TEMP: temp, TMP: temp, TMPDIR: temp, LC_ALL: 'en_US.UTF-8',
    NEXT_TELEMETRY_DISABLED: '1', CHECKPOINT_DISABLE: '1', DATABASE_URL, PORT: String(port), API_URL: `http://127.0.0.1:${port}` };

  if (inPython[server]) {                                    // as in a terminal where its virtual environment is active
    const search = Object.keys(env).find((key) => key.toUpperCase() === 'PATH');  // `Path` on Windows
    env[search] = `${path.dirname(await python(server))}${path.delimiter}${env[search]}`;
    env.PYTHONPATH = '';
  }

  /** Runs a command in a terminal of its own, with the tool in front of it or without. */
  function run(command, { watched = true } = {}) {
    const [file, ...args] = watched ? [node, cli, ...command] : command;
    // `uvicorn --reload` sends Ctrl+C to its whole console on Windows to start again: it needs one of its own, or the test gets it too.
    const child = inPython[server] ? startInTerminal([file, ...args].map((part) => `"${part}"`).join(' '), { cwd: folder, env })
      : spawn(file, args, { cwd: folder, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const terminal = { out: '', err: '', stop: () => stopTree(child) };
    undo.push(terminal.stop);
    child.stdout.setEncoding('utf8').on('data', (part) => { terminal.out += part; });
    child.stderr.setEncoding('utf8').on('data', (part) => { terminal.err += part; });
    const withOutput = (error) => { throw new Error(`${error.message}:\n${terminal.out}${terminal.err}`); };
    terminal.says = (text, times = 1, from = () => terminal.out) => until(() => {
      if (hasEnded(child)) throw new Error(`It ended with ${child.exitCode ?? child.signalCode}`);
      return from().split(text).length > times;
    }, `"${text}"`, allowed(60_000)).catch(withOutput);
    /** What the tool itself wrote, and what the app did. */
    const lines = (own) => terminal.err.split(/\r?\n/).filter((line) => line.startsWith('but-why: ') === own);
    terminal.tool = () => lines(true).map((line) => line.slice('but-why: '.length));
    /** Waits until the tool has written that many lines. It gathers for a second what the app loads before it names it, and an app may be done by then. */
    terminal.told = (count) => until(() => terminal.tool().length >= count, `line ${count} of the tool`).catch(withOutput);
    terminal.errors = () => lines(false).join('\n');
    /** Waits until the server has started that many times. `uvicorn` says so on stderr. */
    terminal.started = (times) => terminal.says(app.ready, times, inPython[server] ? () => terminal.err : undefined);
    return terminal;
  }

  return {
    folder, run, ...app,
    api: env.API_URL,
    page: `http://localhost:${web}/`,
    node: (file, ...args) => [node, program(file), ...args],
    vite: [node, program('vite/bin/vite.js'), '--port', String(web), '--strictPort'],
    /** Both under one command, as `concurrently` does it in many projects. */
    together: (...commands) => [node, '-e', "for (const [file, ...args] of JSON.parse(process.argv[1])) require('node:child_process').spawn(file, args, { stdio: 'inherit' })",
      JSON.stringify(commands)],
    /** Where a marked line of the server's file stands now. */
    async line(mark) {
      const at = (await readFile(path.join(folder, app.source), 'utf8')).split('\n').findIndex((text) => text.trimEnd().endsWith(`${app.sign} ${mark}`)) + 1;
      assert.ok(at, `No "${app.sign} ${mark}" in ${app.source}`);
      return `${app.source}:${at}`;
    },
  };
}

/** A browser profile of its own. `said`: the warnings and errors in the console of its pages. */
async function newProfile(t) {
  const context = await browser.newContext({ locale: 'en-US' });
  t.after(() => context.close());
  const said = [];
  context.on('weberror', (error) => said.push(String(error.error())));
  context.on('console', (message) => {
    const { url } = message.location();
    // The example has no icon, and Chrome asks for one.
    if (['warning', 'error'].includes(message.type()) && !url.endsWith('/favicon.ico')) said.push(`${message.text()} ${url}`);
  });
  return { context, said };
}

const balance = (page, coins) => page.getByTestId('coins').getByText(coins, { exact: true });

/** Alt+click on the balance. The lines of the card without their times, whatever else it says, and the text for the AI. */
async function ask(page, coins) {
  await balance(page, coins).waitFor();
  const { x, y, width, height } = await balance(page, coins).boundingBox();
  await page.keyboard.down('Alt');
  await page.mouse.click(x + width / 2, y + height / 2);
  await page.keyboard.up('Alt');
  const card = page.locator('but-why .card');
  await card.getByRole('heading', { name: `Why ${coins}?` }).waitFor();
  await card.getByRole('button', { name: 'Copy for AI' }).waitFor();
  const lines = await card.locator('dt').evaluateAll((names) => names.map((name) => [name.textContent, name.nextElementSibling.textContent]));
  const answer = { lines: Object.fromEntries(lines.map(([name, text]) => [name, text.replace(/^(?:just now|\d+ (?:s|min) ago), /, '')])),
    more: await card.locator('.body > p, .cause').allTextContents(), prompt: await card.locator('pre').textContent() };
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'detached' });
  return answer;
}

/** Buys something. The card has to lead from the new balance to the line of the server that wrote it, and to the one that read what was there before. */
async function buy(shop, page) {
  await balance(page, '50').waitFor();
  await page.getByRole('button', { name: 'Buy' }).click();
  const line = await shop.line('WRITE:buy'), read = await shop.line('READ:me'), before = await shop.line('READ:buy');
  assert.deepEqual(await ask(page, '20'), {
    lines: { Source: 'users table, id = u1, coins column (strong match)', Read: `GET /api/me, ${read}`, Written: `"Buy", ${line}`,
      Before: `50, read with POST /api/buy, ${before}` },
    more: [],
    prompt: `Value on screen: 20 (page /, next to "Coins")
Source: users.coins, id = u1 (strong match)
Read: GET /api/me, ${read}
History, newest first:
  20  POST /api/buy            ${line}
  50  read with POST /api/buy  ${before}
Task: Find the cause in the code, then fix it. Do not touch unrelated code.`,
  });
  return line;
}

/** Saves the server's file with one more line at its top. The new process has to join by itself, and what the old one did has to stay. */
async function saveAndReward(shop, page, server, bought) {
  const file = path.join(shop.folder, shop.source);
  await writeFile(file, `${shop.sign} Saved again.\n${await readFile(file, 'utf8')}`);
  await server.started(2);
  await page.getByRole('button', { name: 'Daily reward' }).click();
  const line = await shop.line('WRITE:daily'), read = await shop.line('READ:me');
  assert.deepEqual(await ask(page, '120'), {
    lines: { Source: 'users table, id = u1, coins column (strong match)', Read: `GET /api/me, ${read}`, Written: `"Daily reward", ${line}`,
      Before: `20, "Buy", ${bought} (the file has changed since then)` },
    more: [],
    prompt: `Value on screen: 120 (page /, next to "Coins")
Source: users.coins, id = u1 (strong match)
Read: GET /api/me, ${read}
History, newest first:
  120  POST /api/daily  ${line}
  20   POST /api/buy    ${bought} (the file has changed since then)
Task: Find the cause in the code, then fix it. Do not touch unrelated code.`,
  });
}

const ready = (server, vite = server) => Promise.all([server.started(1), vite.says('ready in')]);

describe('a page from Vite, its server behind the proxy', { concurrency: 3 }, () => {
  for (const [name, server, version] of [['Express', 'express'], ['Express on Node 22.15.0', 'express', '22.15.0'], ['Hono', 'hono']]) {
    test(`${name} with tsx watch`, { timeout: allowed(180_000) }, async (t) => {
      const shop = await project(t, server, version && await nodeBinary(version));
      const { context, said } = await newProfile(t);
      const terminal = shop.run(shop.together(shop.node('tsx/dist/cli.mjs', 'watch', 'app.ts'), shop.vite));
      await ready(terminal);
      const page = await context.newPage();
      await page.goto(shop.page);
      await saveAndReward(shop, page, terminal, await buy(shop, page));
      await terminal.told(2);
      assert.deepEqual([terminal.tool(), said], [[...watching, ...next], []]);
    });
  }

  // One command runs both. On Windows a restart of `uvicorn --reload` sends Ctrl+C to its whole console, which ends Vite and the command
  // with it, also without the tool. So there the one command runs without `--reload`, and main.py is saved with a terminal for each.
  const windows = process.platform === 'win32';
  for (const apart of windows ? [false, true] : [false]) {
    const saves = apart || !windows;
    test(`vite and react with fastapi${apart ? ', main.py saved, in two terminals' : ''}`, { timeout: allowed(180_000), skip: noPython }, async (t) => {
      const shop = await project(t, 'fastapi');
      const { context, said } = await newProfile(t);
      const uvicorn = ['uvicorn', 'main:app', '--port', new URL(shop.api).port, ...(saves ? ['--reload'] : [])];
      let server, vite;
      if (apart) [server, vite] = [shop.run(uvicorn), shop.run(shop.vite)];
      else {
        // As `together`, from a file: the line of a terminal on Windows cannot hold the quotes of that script.
        await writeFile(path.join(shop.folder, 'dev.cjs'), `for (const [file, ...args] of ${JSON.stringify([uvicorn, shop.vite])}) require('node:child_process').spawn(file, args, { stdio: 'inherit' });\n`);
        server = vite = shop.run([process.execPath, 'dev.cjs']);
      }
      await ready(server, vite);
      const page = await context.newPage();
      await page.goto(shop.page);
      const bought = await buy(shop, page);
      if (saves) await saveAndReward(shop, page, server, bought);
      const { stdout } = await promisify(execFile)(await python('fastapi'), ['-c', "import importlib.metadata, sqlite3; print(importlib.metadata.version('fastapi'), sqlite3.sqlite_version)"]);
      const [version, sqlite] = stdout.trim().split(' ');
      const will = 'will watch: FastAPI', watched = `watching: FastAPI ${version}, sqlite3 ${sqlite}`;
      if (apart) {
        await Promise.all([server.told(2), vite.told(1)]);
        assert.deepEqual([server.tool(), vite.tool(), said], [[will, watched], next, []]);
      } else {
        await server.told(2);                                // `node` starts it: a project of Node without a database library
        assert.deepEqual([server.tool(), said], [[watched, ...next], []]);
      }
    });
  }

  test('Express, compiled, in a browser that has the page from a run without the tool', { timeout: allowed(180_000) }, async (t) => {
    const shop = await project(t, 'express');
    const [node, ...tsc] = shop.node('typescript/bin/tsc');
    await promisify(execFile)(node, tsc, { cwd: shop.folder });
    const { context, said } = await newProfile(t);
    const command = shop.together([node, 'dist/app.js'], shop.vite);
    const open = async (terminal) => {
      await ready(terminal);
      const page = await context.newPage();
      await page.goto(shop.page);
      await balance(page, '50').waitFor();
      return page;
    };
    const alone = shop.run(command, { watched: false });
    await (await open(alone)).close();
    await alone.stop();

    const terminal = shop.run(command);
    await buy(shop, await open(terminal));
    await terminal.told(2);
    assert.deepEqual([terminal.tool(), said], [[...watching, ...next], []]);
  });

  test('Fastify with tsx watch, the page and the server in two terminals', { timeout: allowed(180_000) }, async (t) => {
    const shop = await project(t, 'fastify');
    const { context, said } = await newProfile(t);
    const [server, vite] = [shop.run(['npm', 'run', 'dev']), shop.run(shop.vite)];
    await ready(server, vite);
    const page = await context.newPage();
    await page.goto(shop.page);
    await saveAndReward(shop, page, server, await buy(shop, page));
    await Promise.all([server.told(1), vite.told(1)]);
    assert.deepEqual([server.tool(), vite.tool(), said], [watching, next, []]);
  });

  test('ts-node on Node 22.24.0 prints the same with and without the tool', { timeout: allowed(180_000) }, async (t) => {
    const shop = await project(t, 'express', await nodeBinary('22.24.0'));
    const start = async (watched) => {
      const terminal = shop.run(shop.node('ts-node/dist/bin.js', 'app.ts'), { watched });
      await terminal.says('API is ready');
      const user = await (await fetch(`${shop.api}/api/me`)).json();
      if (watched) await terminal.told(1);
      await terminal.stop();
      return { out: terminal.out, errors: terminal.errors(), user, tool: terminal.tool() };
    };
    const alone = await start(false);
    assert.deepEqual(alone, { out: 'API is ready\n', errors: '', user: { id: 'u1', name: 'Player 1', coins: 50 }, tool: [] });
    assert.deepEqual(await start(true), { ...alone, tool: watching });
  });
});
