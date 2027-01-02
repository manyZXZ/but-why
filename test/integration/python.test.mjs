import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import pg from 'pg';
import { chromium } from 'playwright';
import { sets } from '../../scripts/python.mjs';
import { hasEnded, stopTree, until } from '../support/app.mjs';
import { startInTerminal, touch } from '../support/console.mjs';
import { noMysql, startMysql } from '../support/mysql.mjs';
import { freePort, startPostgres } from '../support/postgres.mjs';
import { noOldPython, noPython, python } from '../support/python.mjs';
import { balance, drawn, edited, end, go, list, open, places, warmUp } from '../support/shop.mjs';
import { allowed } from '../support/speed.mjs';
import { temporary } from '../support/temporary.mjs';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const examples = fileURLToPath(new URL('../../fixtures/python/', import.meta.url));

/** `framework`, `driver`: the name that the tool shows and the name of its package. `set`: the packages of its virtual environment.
 *  `restarts`: what the server says when it has seen a save, if it then needs `touch`.
 *  `command`: what is typed after the tool, with that environment in front of PATH. The rest is what the steps of `shop.mjs` ask for. */
const plain = { SQL: 'shop_sqlite3.py', shop: 'pages.py', stays: false, behindLink: '/server' };
const sqlite = {
  flask: { ...plain, framework: ['Flask', 'flask'], set: 'flask', command: (port) => ['flask', '--app', 'app', 'run', '--debug', '--port', port] },
  fastapi: { ...plain, framework: ['FastAPI', 'fastapi'], restarts: 'Reloading...', set: 'fastapi',
    command: (port) => ['uvicorn', 'main:app', '--reload', '--port', port] },
  django: { ...plain, framework: ['Django', 'django'], set: 'django-old', old: true, SQL: 'shop/shop_sqlite3.py', shop: 'shop/templates/shop.html', byName: ["order_by('id')", "order_by('name')"],
    command: (port) => ['python', 'manage.py', 'runserver', port] },
};
const { flask, fastapi, django } = sqlite, django6 = { ...django, set: 'django-postgres', old: false };
const psycopg = { database: 'postgres', driver: ['psycopg', 'psycopg'] }, psycopg2 = { database: 'postgres', driver: ['psycopg2', 'psycopg2-binary'] };
const pymysql = { database: 'mysql', driver: ['PyMySQL', 'pymysql'] }, mysqlclient = { database: 'mysql', driver: ['mysqlclient', 'mysqlclient'] };
const byProduct = ['order_by(Product.id)', 'order_by(Product.name)'];
/** The same examples with another database. `example`: the folder. `uses`: what a file says then, in place of what it says for SQLite. */
const apps = {
  ...sqlite,
  'flask and sqlalchemy with psycopg2': { ...flask, ...psycopg2, example: 'flask', set: 'flask-postgres', SQL: 'shop_psycopg2_sqlalchemy.py', byName: byProduct,
    uses: { 'app.py': ['shop_sqlite3', 'shop_psycopg2_sqlalchemy'] } },
  'flask with pymysql': { ...flask, ...pymysql, example: 'flask', set: 'flask-mysql', SQL: 'shop_pymysql.py', uses: { 'app.py': ['shop_sqlite3', 'shop_pymysql'] } },
  'fastapi and sqlalchemy, async with psycopg': { ...fastapi, ...psycopg, example: 'fastapi', set: 'fastapi-postgres', SQL: 'shop_sqlalchemy.py', byName: byProduct,
    command: (port) => ['uvicorn', 'main_async:app', '--reload', '--port', port] },
  'django 6.1 with psycopg': { ...django6, ...psycopg, example: 'django', SQL: 'shop/shop_psycopg.py',
    uses: { 'shop/views.py': ['shop_sqlite3', 'shop_psycopg'], 'manage.py': ['config.settings', 'config.settings_postgres'] } },
  // `uvicorn --reload` only looks at files in Python, so the template is saved together with one.
  'django 6.1 on uvicorn, async with psycopg': { ...django6, ...psycopg, example: 'django', SQL: 'shop/shop_psycopg_async.py', savesAtOnce: true, restarts: 'Reloading...',
    uses: { 'config/urls.py': ['import views', 'import views_async as views'], 'config/asgi.py': ['config.settings', 'config.settings_postgres'] },
    command: (port) => ['uvicorn', 'config.asgi:application', '--reload', '--port', port] },
  'django 6.1 with mysqlclient': { ...django6, ...mysqlclient, example: 'django', set: 'django-mysql', SQL: 'shop/shop_mysqlclient.py',
    uses: { 'shop/views.py': ['shop_sqlite3', 'shop_mysqlclient'], 'manage.py': ['config.settings', 'config.settings_mysql'] } },
};

let browser, postgres;
// Making an environment takes longer than a test may.
before(async () => {
  for (const { set, old, database } of Object.values(apps)) if (!(old ? noOldPython : noPython) && !(database === 'mysql' && noMysql)) await python(set, { old });
  if (!noPython) postgres = await startPostgres();
  browser = await chromium.launch({ channel: 'chrome' });
});
after(async () => {
  await browser?.close();
  await postgres?.stop();
});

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
  const app = apps[name], ofShop = app.database === 'mysql' ? 'shop.' : '';
  for (const from of ['base', app.example ?? name]) await cp(path.join(examples, from), folder, { recursive: true, filter: (file) => !file.endsWith('__pycache__') });
  for (const [file, [before, now]] of Object.entries(app.uses ?? {})) {
    const text = await readFile(path.join(folder, file), 'utf8');
    assert.ok(text.includes(before), `No "${before}" in ${file}`);
    await writeFile(path.join(folder, file), text.replace(before, now));
  }
  // The one of the example only names what it needs with SQLite.
  if (app.database) await writeFile(path.join(folder, 'requirements.txt'), Object.entries(sets[app.set]).map(([name, version]) => `${name}==${version}\n`).join(''));

  const schema = await readFile(path.join(folder, 'schema.sql'), 'utf8');
  let DATABASE_URL, sql;
  if (app.database === 'postgres') {
    const database = `python_${randomUUID().replaceAll('-', '')}`;
    await postgres.sql(`create database ${database}`);
    DATABASE_URL = postgres.url.replace(/[^/]*$/, database);
    const client = new pg.Client({ connectionString: DATABASE_URL });
    await client.connect();
    undo.push(() => client.end());
    await client.query(schema);
    sql = (text) => client.query(text);
  } else if (app.database === 'mysql') {
    const mysql = await startMysql();
    undo.push(() => mysql.stop());
    DATABASE_URL = mysql.url;
    sql = mysql.sql;
    for (const statement of schema.split(';')) if (statement.trim()) await sql(statement);
  } else {
    DATABASE_URL = path.join(temp, 'shop.db');
    const db = new Database(DATABASE_URL);
    undo.push(() => db.close());
    db.pragma('busy_timeout = 5000');
    db.exec(schema);
    sql = (text) => db.exec(text);
  }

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
    if (hasEnded(child)) throw new Error(`It ended with ${child.exitCode ?? child.signalCode}`);
    return condition();
  }, what, allowed(60_000)).catch((error) => { throw new Error(`${name}: ${error.message}\n${said.out}\n${said.err}`); });
  await wait(answers, 'the first page');
  let saves = 0;
  const saved = app.restarts && (async () => {
    saves++;
    await wait(() => said.err.split(app.restarts).length > saves, 'the restart');
    await touch(child);
  });

  return {
    ...app, name, url, child, wait, answers, ...(saved && { saved }),
    ...places(folder, app.SQL, '#'), sql, users: `${ofShop}users`, products: `${ofShop}products`,
    output: () => said.out, said: () => `${said.out}\n${said.err}`, tool: () => said.err.split(/\r?\n/).filter((line) => line.startsWith('but-why: ')).map((line) => line.slice('but-why: '.length)),
  };
}

/** The tool's lines, as in web.test.mjs. The framework and the driver are named when the app loads or first uses them, in any order, and share a line only within a
 *  second of each other. Here they always share it, the framework first. */
function toolLines(shop) {
  const said = shop.tool().filter((line) => !process.env.CI || !line.startsWith('I have not seen your app use a database library'));
  const sign = 'watching: ', watching = said.filter((line) => line.startsWith(sign)), isFramework = (name) => Number(name.startsWith(`${shop.framework[0]} `));
  const names = watching.flatMap((line) => line.slice(sign.length).split(', ')).sort((a, b) => isFramework(b) - isFramework(a));
  return said.flatMap((line) => (line === watching[0] ? sign + names.join(', ') : watching.includes(line) ? [] : line));
}

/** What the tool says of an app, with the versions that its environment has. */
async function lines({ framework: [shown, name], driver, set, old }) {
  const ofDriver = driver ? `version('${driver[1]}')` : 'sqlite3.sqlite_version';
  const { stdout } = await promisify(execFile)(await python(set, { old }), ['-c', `import sqlite3; from importlib.metadata import version; print(version('${name}'), ${ofDriver})`]);
  const [version, its] = stdout.trim().split(' ');
  // `sqlite3` belongs to Python: no requirements.txt names it.
  return [`will watch: ${driver ? `${shown}, ${driver[0]}` : shown}`, `watching: ${shown} ${version}, ${driver?.[0] ?? 'sqlite3'} ${its}`,
    'ready: hold Alt on the page and click a value'];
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
  for (const [name, { database }] of Object.entries(apps)) if (database) test(name, { ...options, skip: noPython || (database === 'mysql' && noMysql) }, (t) => visit(t, name));
});
