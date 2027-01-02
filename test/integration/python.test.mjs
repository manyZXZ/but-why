import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { stopTree, until } from '../support/app.mjs';
import { startInTerminal } from '../support/console.mjs';
import { freePort } from '../support/postgres.mjs';
import { noOldPython, noPython, python } from '../support/python.mjs';
import { balance, drawn, edited, end, go, list, open, places, warmUp } from '../support/shop.mjs';
import { allowed } from '../support/speed.mjs';
import { temporary } from '../support/temporary.mjs';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const examples = fileURLToPath(new URL('../../fixtures/python/', import.meta.url));

/** `framework`: the name that the tool shows and the name of its package. `set`: the packages of its virtual environment.
 *  `command`: what is typed after the tool, with that environment in front of PATH. The rest is what the steps of `shop.mjs` ask for. */
const plain = { SQL: 'shop_sqlite3.py', shop: 'pages.py', stays: false, behindLink: '/server' };
const apps = {
  flask: { ...plain, framework: ['Flask', 'flask'], set: 'flask', command: (port) => ['flask', '--app', 'app', 'run', '--debug', '--port', port] },
  // On Windows `uvicorn --reload` restarts only once in the test's console, also without the tool: both files are saved before that one restart.
  fastapi: { ...plain, framework: ['FastAPI', 'fastapi'], savesAtOnce: process.platform === 'win32', set: 'fastapi',
    command: (port) => ['uvicorn', 'main:app', '--reload', '--port', port] },
  django: { ...plain, framework: ['Django', 'django'], set: 'django-old', old: true, SQL: 'shop/shop_sqlite3.py', shop: 'shop/templates/shop.html', byName: ["order_by('id')", "order_by('name')"],
    command: (port) => ['python', 'manage.py', 'runserver', port] },
};

let browser;
// Making an environment takes longer than a test may.
before(async () => {
  for (const { set, old } of Object.values(apps)) if (!(old ? noOldPython : noPython)) await python(set, { old });
  browser = await chromium.launch({ channel: 'chrome' });
});
after(() => browser?.close());

/** A copy of an example with a database and a temp folder of its own, started in a terminal of its own with the tool in front of its dev command. */
async function start(t, name) {
  const undo = [];
  t.after(async () => { for (const step of undo.reverse()) await step(); });
  const temporaryFolder = async (prefix) => {
    const folder = await mkdtemp(path.join(temporary, prefix));
    undo.push(() => rm(folder, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 }));
    return folder;
  };
  const folder = await temporaryFolder('bw-py-app-'), temp = await temporaryFolder('bw-py-');
  for (const from of ['base', name]) await cp(path.join(examples, from), folder, { recursive: true, filter: (file) => !file.endsWith('__pycache__') });

  const app = apps[name], DATABASE_URL = path.join(temp, 'shop.db');
  const db = new Database(DATABASE_URL);
  undo.push(() => db.close());
  db.pragma('busy_timeout = 5000');
  db.exec(await readFile(path.join(folder, 'schema.sql'), 'utf8'));

  const port = String(await freePort()), url = `http://localhost:${port}`;
  const env = { ...process.env, NODE_OPTIONS: '', NODE_ENV: '', PYTHONPATH: '', TEMP: temp, TMP: temp, TMPDIR: temp, LC_ALL: 'en_US.UTF-8', DATABASE_URL };
  const search = Object.keys(env).find((key) => key.toUpperCase() === 'PATH');  // `Path` on Windows
  env[search] = `${path.dirname(await python(app.set, { old: app.old }))}${path.delimiter}${env[search]}`;
  const child = startInTerminal([process.execPath, cli, ...app.command(port)].map((part) => `"${part}"`).join(' '), { cwd: folder, env });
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
    ...app, name, url, child, wait, answers,
    ...places(folder, app.SQL, '#'), sql: (text) => db.exec(text), users: 'users', products: 'products',
    output: () => said.out, said: () => `${said.out}\n${said.err}`, tool: () => said.err.split(/\r?\n/).filter((line) => line.startsWith('but-why: ')).map((line) => line.slice('but-why: '.length)),
  };
}

/** The tool's lines, as in web.test.mjs. */
const toolLines = (shop) => shop.tool().filter((line) => !process.env.CI || !line.startsWith('I have not seen your app use a database library'));

/** What the tool says of an app, with the versions that its environment has. */
async function lines({ framework: [shown, name], set, old }) {
  const { stdout } = await promisify(execFile)(await python(set, { old }), ['-c', `import importlib.metadata, sqlite3; print(importlib.metadata.version('${name}'), sqlite3.sqlite_version)`]);
  const [version, sqlite] = stdout.trim().split(' ');
  return [`will watch: ${shown}`, `watching: ${shown} ${version}, sqlite3 ${sqlite}`, 'ready: hold Alt on the page and click a value'];
}

/** The example with all the steps, from its first page to Ctrl+C. */
async function visit(t, name) {
  const shop = await start(t, name);
  await warmUp(browser, shop);
  const { page, said, state } = await open(browser, t);
  for (const step of [balance, list, drawn, edited]) await t.test(step.name, () => go(step, shop, page, state));
  assert.deepEqual([toolLines(shop), said], [await lines(shop), []]);
  await end(shop);
}

describe('Python apps', () => {
  const options = { timeout: allowed(180_000) };
  test('flask with sqlite3', { ...options, skip: noPython }, (t) => visit(t, 'flask'));
  test('django 5.2 on Python 3.11 with sqlite3', { ...options, skip: noOldPython }, (t) => visit(t, 'django'));
  test('fastapi with sqlite3', { ...options, skip: noPython }, (t) => visit(t, 'fastapi'));
});
