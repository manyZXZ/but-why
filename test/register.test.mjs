import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { runScript, startReceiver, stopTree, until, watchedEnv } from './support/app.mjs';
import { startStranger } from './support/collector.mjs';
import { startPostgres } from './support/postgres.mjs';

const dist = new URL('../dist/', import.meta.url).href;
let db;
let env;
let folder;
before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'bw-register-'));
  db = await startPostgres();
  env = { DATABASE_URL: db.url };
  await db.sql('create table things (id int primary key, name text)');
});
after(async () => {
  await db?.stop();
  await rm(folder, { recursive: true, maxRetries: 10 });
});

const isWatching = ({ t }) => t === 'watching';

test('a CommonJS entry keeps module.id "." and module.parent null', async () => {
  const plain = await runScript('entry.cjs');
  const watched = await runScript('entry.cjs', { watch: true });
  assert.deepEqual([plain.tool, watched.tool], ['undefined', 'object']);
  assert.deepEqual(watched.own, plain.own);
  assert.deepEqual([watched.own.id, watched.own.parent, watched.own.isMain], ['.', null, true]);
});

test('without a collector and in production the tool does nothing', async () => {
  const on = watchedEnv({ url: 'http://127.0.0.1:9', token: 'x' }, process.cwd());
  assert.equal((await runScript('entry.cjs', { env: { ...on, BUT_WHY_URL: '' } })).tool, 'undefined');
  // `set NODE_ENV=production && node server.js` leaves a space behind the word on Windows.
  for (const name of ['production', 'production ', 'Production']) assert.equal((await runScript('entry.cjs', { env: { ...on, NODE_ENV: name } })).tool, 'undefined', `"${name}"`);
  assert.equal((await runScript('entry.cjs', { env: { ...on, NODE_ENV: 'development' } })).tool, 'object');
});

test('a Node that is too old says so to the collector, and nothing to another program that has its port by now', async (t) => {
  const old = (place) => {
    const { NODE_OPTIONS, ...env } = watchedEnv(place, process.cwd());
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
      env: { ...process.env, ...env, NODE_OPTIONS: `--no-experimental-require-module ${NODE_OPTIONS}` } });
    t.after(() => stopTree(child));
    child.said = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (part) => { child.said += part; });
    return child;
  };
  const receiver = await startReceiver(), { asked, open, url } = await startStranger(t);
  t.after(receiver.stop);
  const apps = [old(receiver), old({ url, token: receiver.token })];
  await until(() => receiver.events.length, 'the line');
  assert.deepEqual(receiver.events, [{ t: 'watching', name: `Node ${process.versions.node}`, known: false }]);
  await until(() => asked.length && !open.size, 'the end of the connection');
  assert.deepEqual([asked, apps.map(({ said }) => said)], [['GET /health x-but-why-question'], ['', '']]);
});

test('an app that becomes production after its start: one line, and nothing more is watched', async () => {
  const events = [];
  const { rows, lines } = await runScript('late-production.mjs', { watch: true, env, events });
  assert.deepEqual(rows, [{ after: 2 }]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^but-why: .*production/);
  const reported = events.filter(({ t }) => t === 'sql').map(({ text }) => text);
  assert.ok(!reported.includes('select 2 as after') && !reported.includes('select 3 as later'), reported.join());
});

test('an app that calls module.register() itself starts', async () => {
  const events = [];
  assert.deepEqual(await runScript('own-loader.mjs', { watch: true, events }), await runScript('own-loader.mjs'));
  assert.equal(events.filter(isWatching).length, 1);
});

test('nothing from outside the app and dist/ is loaded', async () => {
  const loaded = async (name, options) => {
    const NODE_V8_COVERAGE = path.join(folder, name);
    await db.sql('truncate things');
    await runScript('pg-behaviour.mjs', { ...options, env: { ...env, NODE_V8_COVERAGE } });
    const reports = await Promise.all((await readdir(NODE_V8_COVERAGE)).map((file) => readFile(path.join(NODE_V8_COVERAGE, file), 'utf8')));
    return new Set(reports.flatMap((report) => JSON.parse(report).result.map(({ url }) => url)));
  };
  const plain = await loaded('plain', {});
  const more = [...await loaded('watched', { watch: true })].filter((url) => !plain.has(url) && !url.startsWith('node:'));
  assert.ok(plain.size > 50 && more.includes(`${dist}preload/pg.js`), 'the list holds what is loaded');
  assert.deepEqual(more.filter((url) => !url.startsWith(dist)), []);
});

test('it says which libraries it watches, each once and with its version', async () => {
  const { version } = createRequire(import.meta.url)('pg/package.json');
  const drizzle = JSON.parse(await readFile(new URL('../node_modules/drizzle-orm/package.json', import.meta.url), 'utf8'));
  const events = [];
  await db.sql('truncate things');
  await runScript('pg-behaviour.mjs', { watch: true, env, events });
  assert.deepEqual(events.filter(isWatching).map(({ name, known }) => [name, known]).sort(), [[`Drizzle ${drizzle.version}`, true], [`pg ${version}`, true]]);
});

test('it says which libraries it cannot watch, and that stays the last word', async () => {
  const files = {
    'node_modules/redis/package.json': '{ "version": "3.0.0" }',
    'node_modules/redis/index.js': "require('./more.js');",
    'node_modules/redis/more.js': '',
    // `pg.native`: the file in `pg` is also there for an app that only looks whether this package is installed.
    'node_modules/pg/lib/native/index.js': "require('pg-native');",
    'node_modules/pg-native/index.js': '',
    'node_modules/drizzle-orm/package.json': '{ "version": "9.8.7" }',
    'node_modules/drizzle-orm/good.js': 'exports.A = class { [Symbol.toStringTag] = "QueryPromise"; };',
    'node_modules/drizzle-orm/node-postgres/session.js': 'const { entityKind } = {}; exports.C = class { static [entityKind] = "NodePgSession"; };',
    'node_modules/drizzle-orm/query-promise.js': '// a version that looks different',
    'node_modules/drizzle-orm/later.js': 'exports.B = class { [Symbol.toStringTag] = "QueryPromise"; };',
    'app.cjs': "for (const name of ['redis', 'pg/lib/native', 'drizzle-orm/good.js', 'drizzle-orm/node-postgres/session.js', 'drizzle-orm/query-promise.js', 'drizzle-orm/later.js']) require(name); console.log('[]');",
  };
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await writeFile(path.join(folder, name), text);
  }
  const events = [];
  await runScript(path.join(folder, 'app.cjs'), { watch: true, events });
  assert.deepEqual(events.filter(isWatching).map(({ name, known }) => [name, known]), [['redis', false], ['pg-native', false], ['Drizzle 9.8.7', true], ['Drizzle', false]]);
});

test('Drizzle counts as watched where its driver for `pg` is loaded, and one on something else is named', async () => {
  const { version } = JSON.parse(await readFile(new URL('../node_modules/drizzle-orm/package.json', import.meta.url), 'utf8'));
  const said = async (driver) => {
    const events = [];
    assert.deepEqual(await runScript('drizzle-drivers.mjs', { watch: true, env: { DRIVER: driver }, events }), [{ id: 1 }]);
    return events.filter(isWatching).map(({ name, known }) => [name, known]).sort();
  };
  assert.deepEqual(await said('node-postgres'), [[`Drizzle ${version}`, true], [`pg ${createRequire(import.meta.url)('pg/package.json').version}`, true]]);
  assert.deepEqual(await said('postgres-js'), [[`Drizzle ${version}`, true]], 'the fixture brings a client of its own');
  for (const driver of ['sqlite-proxy', 'mysql-proxy']) assert.deepEqual(await said(driver), [['Drizzle on another driver', false]], driver);
  assert.deepEqual(await said('pg-proxy'), [], 'a function of the app runs the queries, perhaps with `pg`');
});

test('in production a process only tells the command, and only once it opens a server', async () => {
  const said = async (start, env) => {
    const events = [], code = `${start}; require('net').createServer().listen(0, '127.0.0.1', function () { setTimeout(() => { this.close(); console.log('[]'); }, 300); })`;
    await writeFile(path.join(folder, 'opens.cjs'), code);
    await runScript(path.join(folder, 'opens.cjs'), { watch: true, env, events });
    return events.map(({ t, name, known }) => [t, name, known]);
  };
  for (const name of ['production', 'production ']) assert.deepEqual(await said('', { NODE_ENV: name }), [['watching', 'production', false]]);
  assert.deepEqual(await said("process.env.NODE_ENV = 'production'", { NODE_ENV: '' }), [['watching', 'switched off', false]], 'as `next start`, which says itself that the tool is off');
  assert.deepEqual(await said('', { NODE_ENV: 'development' }), []);
  const events = [];
  await runScript('entry.cjs', { watch: true, env: { NODE_ENV: 'production' }, events });
  assert.deepEqual(events, []);
});

test('Next.js with webpack: only its server process says that this is not watched', async () => {
  const files = {
    // The processes and threads that the server starts have the same environment.
    'server/lib/start-server.js': `const { fork } = require('node:child_process');
      const { Worker } = require('node:worker_threads');
      const other = require.resolve('../../lib/other.js');
      new Worker(other).on('exit', () => fork(other).on('exit', () => console.log('[]')));`,
    'lib/other.js': '',
  };
  const next = path.join(folder, 'node_modules/next/dist');
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(next, name)), { recursive: true });
    await writeFile(path.join(next, name), text);
  }
  const said = async (TURBOPACK) => {
    const events = [];
    await runScript(path.join(next, 'server/lib/start-server.js'), { watch: true, env: { TURBOPACK }, events });
    return events.filter(isWatching).map(({ name, known }) => [name, known]);
  };
  assert.deepEqual(await said('auto'), []);
  assert.deepEqual(await said(''), [['Next.js (webpack)', false]]);
});
