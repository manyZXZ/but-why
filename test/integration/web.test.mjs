import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import pg from 'pg';
import { chromium } from 'playwright';
import { installSets, makeFixture, readNow } from '../../scripts/fixture.mjs';
import { nodeBinary } from '../../scripts/with-node.mjs';
import { stopTree, until } from '../support/app.mjs';
import { startInTerminal } from '../support/console.mjs';
import { noMysql, startMysql } from '../support/mysql.mjs';
import { freePort, startPostgres } from '../support/postgres.mjs';
import { balance, drawn, edited, end, go, list, open, places, warmUp } from '../support/shop.mjs';
import { allowed } from '../support/speed.mjs';
import { temporary } from '../support/temporary.mjs';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
/** `shop`: the file of that page. `reloadsItself`: the page hears that this file was saved. `stays`: a link leads to another page without loading a new document, and the data for `/server` comes from `behindLink` then. `dev`: the program of its dev command. */
const apps = {
  express: { shop: 'pages.mjs', stays: false, behindLink: '/server' },
  sveltekit: { shop: 'src/routes/shop/+page.svelte', stays: true, reloadsItself: true, behindLink: '/server/__data.json', dev: ['vite/bin/vite.js', 'dev'] },
  nuxt: { shop: 'app/pages/shop.vue', stays: true, reloadsItself: true, behindLink: '/api/products' },
  astro: { shop: 'src/pages/shop.astro', stays: false, reloadsItself: true, behindLink: '/server' },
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
    ...places(folder, SQL, '//'), sql, users: driver === 'mysql2' ? 'shop.users' : 'users', products: driver === 'mysql2' ? 'shop.products' : 'products',
    output: () => said.out, said: () => `${said.out}\n${said.err}`, tool: () => said.err.split(/\r?\n/).filter((line) => line.startsWith('but-why: ')).map((line) => line.slice('but-why: '.length)),
  };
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
    await warmUp(browser, shop);
    const { page, said, state } = await open(browser, t);
    for (const step of [balance, list, drawn, edited]) await t.test(step.name, () => go(step, shop, page, state));
    assert.deepEqual([toolLines(shop), said], [lines(name, driver), []]);
    await end(shop);
  });

  test('sveltekit on Node 22.15.0, started without npm', { timeout: allowed(180_000) }, async (t) => {
    const shop = await start(t, 'sveltekit', 'pg', '22.15.0');
    await warmUp(browser, shop);
    const { page, said, state } = await open(browser, t);
    for (const step of [balance, drawn]) await go(step, shop, page, state);
    assert.deepEqual([toolLines(shop), said], [lines('sveltekit', 'pg'), []]);
    await end(shop);
  });
});
