import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { initialize, load } from '../dist/preload/esm-loader.js';
import { hooksRunInThread, replaceText } from '../dist/preload/loader.js';
import { transformSource } from '../dist/preload/transform.js';
import { allowed } from './support/speed.mjs';

const fixture = (name) => path.resolve('test/fixtures/loader', name);
const library = (name) => realpathSync(path.resolve('node_modules', name));

async function run(entry, { hooks = true, env = {} } = {}) {
  const args = hooks ? ['--require', fixture('hooks.cjs'), entry] : [entry];
  return promisify(execFile)(process.execPath, args, { env: { ...process.env, ...env }, timeout: allowed(30_000) });
}

const report = async (entry, options) => JSON.parse((await run(entry, options)).stdout);

const pg = { file: library('pg/lib/client.js'), libraries: ['pg'], calls: ['pgClient Client', 'pgPool Pool'] };
const drizzle = { file: library('drizzle-orm/query-promise.js'), libraries: ['Drizzle'], calls: ['born', 'run', 'execute'] };
const ways = [
  { way: 'require', entry: 'require.cjs', ...pg, user: 'user.cjs' },
  { way: 'import', entry: 'import.mjs', ...drizzle, user: 'user.mjs' },
  { way: 'import of a CommonJS file', entry: 'import-cjs.mjs', ...pg, user: 'user.cjs' },
  { way: 'require of an ES module', entry: 'require-esm.cjs', ...drizzle, user: 'user.mjs' },
  { way: 'import inside a required ES module', entry: 'require-graph.cjs', ...drizzle, user: 'user.mjs' },
  { way: 'a loader that reads the file itself', entry: 'own-loader.cjs', ...pg, user: 'user.cjs', compiled: '\n// compiled' },
];

for (const { way, entry, file, libraries, calls, user, compiled = '' } of ways) test(way, async (t) => {
  const seen = await report(fixture(entry));

  await t.test('the added code runs exactly once', () => assert.deepEqual(seen.calls, calls));

  await t.test('the file is reported exactly once', () => {
    assert.deepEqual(seen.loaded.filter((info) => info.file === file), [{ file, patched: true, libraries, unwatched: null }]);
    assert.equal(new Set(seen.loaded.map((info) => info.file)).size, seen.loaded.length);
  });

  await t.test('the text of the app\'s own file is given before it runs', () => {
    const [{ file: ran, before }, ...others] = seen.users;
    assert.equal(ran, fixture(user));
    assert.deepEqual(others, []);
    const expected = [readFileSync(fixture(user), 'utf8') + compiled];
    // An imported CommonJS file is linked first and compiled later, with other files in between: it may be given twice.
    assert.deepEqual(way === 'import of a CommonJS file' ? [...new Set(before)] : before, expected);
  });

  await t.test('files in node_modules are not given', () => {
    assert.deepEqual(seen.sources.filter((source) => source.file.includes('node_modules')), []);
  });
});

test('libraries work as before when the tool is not there', async () => {
  const seen = await report(fixture('import.mjs'), { env: { NO_TOOL: '1' } });
  assert.deepEqual(seen.calls, ['execute']);
  assert.equal(seen.result, 'rows');
  assert.deepEqual((await report(fixture('require.cjs'), { env: { NO_TOOL: '1' } })).calls, []);
});

test('a library that cannot be watched is reported once', async (t) => {
  const folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'but-why Çağrı #1 ')));
  // Not rmSync: on Windows, some Node versions silently leave a folder with such a name.
  t.after(() => rm(folder, { recursive: true, force: true }));
  const write = (name, text) => {
    const file = path.join(folder, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const esm = (file) => `{ "type": "module", "exports": "${file}" }`;
  write('node_modules/ioredis/package.json', esm('./index.js'));
  write('node_modules/postgres/package.json', esm('./src/index.js'));
  write('node_modules/other/package.json', esm('./index.js'));
  write('node_modules/other/index.js', 'export default 1;');
  const expected = [
    [write('node_modules/ioredis/index.js', 'export default 1;'), false, 'ioredis'],
    [write('node_modules/postgres/src/index.js', 'export default 1;'), false, 'postgres.js'],
    [write('node_modules/redis/index.js', 'exports.a = 1;'), false, 'redis'],
    [write('node_modules/@prisma/client/runtime/library.js', 'exports.a = 1;'), false, 'Prisma'],
    [write('node_modules/drizzle-orm/query-promise.cjs', 'exports.Q = class { [Symbol.toStringTag] = "QueryPromise"; };'), false, 'Drizzle'],
  ].map(([file, patched, unwatched]) => ({ file, patched, libraries: [], unwatched }));
  const entry = write('app.mjs', `
    import 'ioredis';
    import 'postgres';
    import 'other';
    import 'redis';
    import './node_modules/@prisma/client/runtime/library.js';
    import './node_modules/drizzle-orm/query-promise.cjs';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const again = require.resolve('./node_modules/@prisma/client/runtime/library.js');
    delete require.cache[again];
    require(again);
    await finish();
  `);
  const seen = await report(entry);
  const byFile = (a, b) => a.file.localeCompare(b.file);
  assert.deepEqual(seen.loaded.filter(({ file }) => file.startsWith(folder)).sort(byFile), expected.sort(byFile));
});

test('an app with load hooks of its own sees the same with and without the tool', async () => {
  const [alone] = (await run(fixture('own-hook/app.mjs'), { hooks: false })).stdout.trim().split('\n');
  const [withTool, seen] = (await run(fixture('own-hook/app.mjs'))).stdout.trim().split('\n');
  assert.deepEqual(JSON.parse(withTool), JSON.parse(alone));
  assert.equal(JSON.parse(alone).seen.greeting, 'hello world');
  assert.deepEqual(JSON.parse(seen).calls, [...pg.calls, 'born', 'run']);
  for (const name of ['greeting.mjs', 'imported.cjs', 'required.cjs', 'later.cjs']) {
    const file = fixture(`own-hook/${name}`);
    const texts = JSON.parse(seen).sources.filter((given) => given.file === file).map(({ source }) => source);
    assert.deepEqual([...new Set(texts)], [readFileSync(file, 'utf8')], name);
  }
});

test('a short script ends by itself', async () => {
  const { stdout } = await run(fixture('short.mjs'));
  assert.equal(stdout.trim(), 'done');
});

test('other kinds of files and loading errors stay the same', async () => {
  const { stdout } = await run(fixture('odd.mjs'));
  assert.equal(stdout, (await run(fixture('odd.mjs'), { hooks: false })).stdout);
  assert.match(stdout, /^import json "@dotgist\/but-why"$/m);
});

test('a load result without a text of a file on disk passes through', () => {
  const see = () => assert.fail('must not be read');
  for (const [url, format, source] of [
    ['node:fs', 'builtin', null],
    ['data:text/javascript,1', 'module', '1'],
    ['file:///C:/a%2Fb.js', 'module', '1'],
    ['file:///C:/p/a.js', 'commonjs', null],
    ['file:///C:/p/a.js', 'commonjs', undefined],
    ['file:///C:/p/a.json', 'json', '{}'],
    ['file:///C:/p/a.wasm', 'wasm', new Uint8Array(4)],
  ]) {
    const result = { format, source };
    assert.equal(replaceText(url, result, see), result);
  }
});

test('a changed source keeps its type', () => {
  const change = (source) => replaceText('file:///C:/p/a.mjs', { format: 'module', source }, () => 'new').source;
  assert.equal(change('old'), 'new');
  assert.deepEqual(change(Buffer.from('old')), Buffer.from('new'));
});

test('the half on the other thread changes ES modules only', async (t) => {
  const { port1, port2 } = new MessageChannel();
  t.after(() => port1.close());
  initialize({ port: port2 });
  const url = pathToFileURL(drizzle.file).href;
  const source = readFileSync(drizzle.file, 'utf8');
  for (const format of ['commonjs', 'commonjs-typescript', 'json', 'builtin', null, undefined]) {
    const result = { format, source };
    assert.equal(await load(url, {}, async () => result), result);
  }
  assert.equal(receiveMessageOnPort(port1), undefined);
  assert.deepEqual(await load(url, {}, async () => ({ format: 'module', source: Buffer.from(source), responseURL: url })),
    { format: 'module', source: Buffer.from(transformSource(drizzle.file, source)), responseURL: url });
  assert.deepEqual(receiveMessageOnPort(port1), { message: { file: drizzle.file, patched: true, libraries: ['Drizzle'], unwatched: null } });

  const own = { file: fixture('user.mjs'), source: 'export {};' };
  for (const format of ['module', 'module-typescript']) {
    await load(pathToFileURL(own.file).href, {}, async () => ({ format, source: own.source }));
    assert.deepEqual(receiveMessageOnPort(port1), { message: own });
  }
});

test('Node versions whose load hooks run in the app\'s thread', () => {
  const versions = { '22.15.0': false, '22.22.2': false, '22.22.3': true, '22.23.0': true, '22.24.0': true, '23.11.1': false,
    '24.0.0': false, '24.11.0': false, '24.11.1': true, '24.12.0': true, '24.24.0': true, '25.0.0': false, '25.0.9': false,
    '25.1.0': true, '25.9.0': true, '26.0.0': true, '26.15.1': true, '27.0.0': true };
  for (const [version, expected] of Object.entries(versions)) assert.equal(hooksRunInThread(version), expected, version);
});
