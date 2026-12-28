import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { build } from 'esbuild';
import { UNWATCHED, patchSource, transformSource, unwatched } from '../dist/preload/transform.js';

const places = (s) => s.split('__BUT_WHY__').length - 1;
const lines = (s) => s.split('\n').length;

test('Turbopack: a chunk holding just the Mongoose query module', () => {
  const file = '.next/dev/server/chunks/node_modules_mongoose_lib_query_123.js';
  const body = readFileSync('node_modules/mongoose/lib/query.js', 'utf8');
  const module = `"[project]/node_modules/mongoose/lib/query.js [app-route] (ecmascript)",((__turbopack_context__, module, exports) => {\n${body}\n})`;
  const source = `module.exports=[${module}];`, mixed = `module.exports=[${module},${module}];`;
  const { libraries, text } = patchSource(file, source);
  assert.deepEqual(libraries, ['Mongoose']);
  assert.equal(places(text), 4);
  assert.equal(lines(text), lines(source));
  assert.equal(transformSource(file, mixed), mixed);
  assert.equal(transformSource(file, source.replace('mongoose/', 'other/')), source.replace('mongoose/', 'other/'));
  assert.equal(unwatched(file, source.replace('function Query(', 'function Other(')), 'Mongoose');
});

function isModule(file) {
  if (!file.endsWith('.js')) return file.endsWith('.mjs');
  let folder = path.dirname(file);
  while (!existsSync(path.join(folder, 'package.json'))) folder = path.dirname(folder);
  return JSON.parse(readFileSync(path.join(folder, 'package.json'), 'utf8')).type === 'module';
}

async function assertParses(file, source) {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'but-why-parse-'));
  try {
    const copy = path.join(folder, isModule(file) ? 'copy.mjs' : 'copy.cjs');
    writeFileSync(copy, source);
    const { status, stderr } = spawnSync(process.execPath, ['--check', copy], { encoding: 'utf8' });
    assert.equal(status, 0, stderr);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

const real = { 'pg/lib/client.js': 1, 'pg-pool/index.js': 1, 'drizzle-orm/query-promise.js': 2, 'drizzle-orm/query-promise.cjs': 2,
  'drizzle-orm/pg-core/query-builders/select.js': 1, 'drizzle-orm/pg-core/query-builders/select.cjs': 1,
  'drizzle-orm/mysql-core/query-builders/select.js': 1, 'drizzle-orm/mysql-core/query-builders/select.cjs': 1,
  'mysql2/lib/base/connection.js': 1, 'mysql2/lib/base/pool.js': 1, 'mysql2/lib/pool_cluster.js': 1, 'mysql2/lib/commands/prepare.js': 1, 'mysql2/lib/connection.js': 0, 'mysql2/lib/pool.js': 0,
  'drizzle-orm/sqlite-core/query-builders/select.js': 1, 'drizzle-orm/sqlite-core/query-builders/select.cjs': 1,
  'better-sqlite3/lib/database.js': 1,
  ...Object.fromEntries(['postgres-3/src', 'postgres-3/cjs/src'].flatMap((folder) => [['query', 1], ['index', 3], ['connection', 3]].map(([name, count]) => [`${folder}/${name}.js`, count]))),
  'postgres/src/query.js': 1, 'postgres/src/index.js': 6, 'postgres/src/connection.js': 1,
  'prisma-5/runtime/library.js': 3, 'prisma-6/runtime/library.js': 3, 'prisma-7/runtime/client.js': 2, 'prisma-7/runtime/client.mjs': 2,
  ...Object.fromEntries(['mongodb', 'mongodb-8', 'mongoose-8/node_modules/mongodb'].flatMap((name) => Object.entries({ 'operations/execute_operation': 1, 'cmap/commands': 2, 'cursor/abstract_cursor': 3, 'bulk/common': 5, collection: 3, mongo_client: 2 })
    .map(([file, places]) => [`${name}/lib/${file}.js`, places]))),
  'mongoose/lib/query.js': 4, 'mongoose/lib/aggregate.js': 5, 'mongoose/lib/cursor/queryCursor.js': 2, 'mongoose/lib/cursor/aggregationCursor.js': 2, 'mongoose/lib/model.js': 28, 'mongoose/lib/collection.js': 3, 'mongoose/lib/drivers/node-mongodb-native/collection.js': 3,
  'mongoose-8/lib/query.js': 4, 'mongoose-8/lib/aggregate.js': 5, 'mongoose-8/lib/cursor/queryCursor.js': 2, 'mongoose-8/lib/cursor/aggregationCursor.js': 4, 'mongoose-8/lib/model.js': 22, 'mongoose-8/lib/collection.js': 3, 'mongoose-8/lib/drivers/node-mongodb-native/collection.js': 1 };
for (const [name, expected] of Object.entries(real)) test(`${name}: ${expected} places`, async () => {
  const file = path.resolve('node_modules', name), source = readFileSync(file, 'utf8');
  const out = transformSource(file, source);
  assert.equal(places(out), expected);
  assert.equal(lines(out), lines(source));
  assert.equal(transformSource(file, out), out);
  await assertParses(file, out);
});

for (const [version, count, expected] of [[5, 6, 3], [6, 13, 3], [7, 4, 2]]) test(`Prisma ${version}: all ${count} runtime files that hold a client get their ${expected} places`, () => {
  const folder = path.resolve(`node_modules/prisma-${version}/runtime`);
  const clients = readdirSync(folder).filter((name) => /\.m?js$/.test(name))
    .map((name) => ({ name, source: readFileSync(path.join(folder, name), 'utf8') }))
    .filter(({ source }) => source.includes('_request('));
  assert.equal(clients.length, count);
  for (const { name, source } of clients) assert.equal(places(transformSource(path.join(folder, name), source)), expected, name);
});

const chunk = '/p/.next/dev/server/chunks/a.js';
const runtime = '/p/.next/dev/server/chunks/[turbopack]_runtime.js';
const table = [
  ['the end of pg\'s client', '/p/node_modules/pg/lib/client.js',
    'module.exports = Client\n',
    'module.exports = Client\n;globalThis.__BUT_WHY__?.pgClient(module.exports,typeof defaults==="object"?defaults:{},typeof Connection==="function"?Connection:null);'],
  ['the end of pg-pool', '/p/node_modules/pg-pool/index.js',
    'module.exports = Pool\n',
    'module.exports = Pool\n;globalThis.__BUT_WHY__?.pgPool(module.exports);'],
  ['a new Drizzle query', chunk,
    'class Q { [Symbol.toStringTag] = "QueryPromise"; }',
    'class Q { [Symbol.toStringTag] = (globalThis.__BUT_WHY__?.born(this), "QueryPromise"); }'],
  ['a new Drizzle select, ES module', chunk,
    'class S { static [entityKind] = "PgSelect"; a = 1; }',
    'class S { static [entityKind] = "PgSelect"; #butWhy = globalThis.__BUT_WHY__?.born(this); a = 1; }'],
  ['a new Drizzle select, CommonJS', chunk,
    'class S { static [import_entity.entityKind] = "PgSelect"; a = 1; }',
    'class S { static [import_entity.entityKind] = "PgSelect"; #butWhy = globalThis.__BUT_WHY__?.born(this); a = 1; }'],
  ['a new Drizzle select, bundled', chunk,
    'class S { static [$a__["entityKind"]] = "PgSelect"; a = 1; }',
    'class S { static [$a__["entityKind"]] = "PgSelect"; #butWhy = globalThis.__BUT_WHY__?.born(this); a = 1; }'],
  ['a Drizzle query that runs', chunk,
    'class Q { then(onFulfilled, onRejected) { return this.execute().then(onFulfilled, onRejected); } }',
    'class Q { then(onFulfilled, onRejected) { return (globalThis.__BUT_WHY__?.run(this, () => this.execute()) ?? this.execute()).then(onFulfilled, onRejected); } }'],
  ['a Prisma query that runs', chunk,
    'class C{_request(n){n.otelParentCtx=this._tracingHelper.getActiveContext();let i=1}}',
    'class C{_request(n){{const bw=globalThis.__BUT_WHY__?.prisma(this,n);if(bw)return bw;}n.otelParentCtx=this._tracingHelper.getActiveContext();let i=1}}'],
  ['a new Prisma query, Prisma 5', chunk,
    'function f(e){return function(r){let n,i=(o=e)=>{try{return o===void 0||o?.kind==="itx"?1:2}catch{}}}}',
    'function f(e){return function(r){r=globalThis.__BUT_WHY__?.prismaBorn(r)??r;let n,i=(o=e)=>{try{return o===void 0||o?.kind==="itx"?1:2}catch{}}}}'],
  ['a new Prisma query, Prisma 6 and 7', chunk,
    'function f(e){return function($r,n){let i,o=(s=e)=>{try{return s===void 0||s?.kind==="itx"?1:2}catch{}}}}',
    'function f(e){return function($r,n){$r=globalThis.__BUT_WHY__?.prismaBorn($r)??$r;let i,o=(s=e)=>{try{return s===void 0||s?.kind==="itx"?1:2}catch{}}}}'],
  ['a database of better-sqlite3', '/p/node_modules/better-sqlite3/lib/database.js',
    'function Database(name, options) { Object.defineProperties(this, { [util.cppdb]: { value: new addon.Database(name, verbose || null) }, ...wrappers.getters }); }',
    'function Database(name, options) { Object.defineProperties(this, { [util.cppdb]: { value: new addon.Database(name, verbose || null) }, ...wrappers.getters });globalThis.__BUT_WHY__?.sqlite(this,this[util.cppdb],options); }'],
  ['a new query of postgres.js', chunk,
    'this.tagged = Array.isArray(strings) && Array.isArray(strings.raw)',
    'this.tagged = (globalThis.__BUT_WHY__?.postgresJs.born(this), Array.isArray(strings) && Array.isArray(strings.raw))'],
  ['a new client of postgres.js', chunk,
    'let subscribe = options.no_subscribe || Subscribe(Postgres, { ...options })',
    'let subscribe = (globalThis.__BUT_WHY__?.postgresJs.made(Postgres, options), options.no_subscribe) || Subscribe(Postgres, { ...options })'],
  ['a new client of postgres.js, bundled', chunk,
    'let subscribe = options.no_subscribe || (0, $a__["default"])(Postgres, { ...options })',
    'let subscribe = (globalThis.__BUT_WHY__?.postgresJs.made(Postgres, options), options.no_subscribe) || (0, $a__["default"])(Postgres, { ...options })'],
  ['a handler of postgres.js 3', chunk,
    'function Sql(handler) { handler.debug = options.debug; Object.entries(options.types) } // no_subscribe',
    'function Sql(handler) { handler.debug = (globalThis.__BUT_WHY__?.postgresJs.sql(handler, options), options.debug); Object.entries(options.types) } // no_subscribe'],
  ['a handler of postgres.js 4', chunk,
    'function Sql(handler) { handler.debug = options.debug; handler.options = options } // no_subscribe',
    'function Sql(handler) { handler.debug = (globalThis.__BUT_WHY__?.postgresJs.sql(handler, options), options.debug); handler.options = options } // no_subscribe'],
  ['the text of a file, postgres.js 3', chunk,
    'query.strings = [string]; handler(query) // no_subscribe',
    'query.strings = [string], globalThis.__BUT_WHY__?.postgresJs.file(query, handler); handler(query) // no_subscribe'],
  ['the end of a connection of postgres.js 3', chunk,
    'const backend = { pid: null, secret: null }; function closed() { closedTime = performance.now(); hadError && options.shared.retries++ } // CONNECTION_CLOSED',
    'const backend = { pid: null, secret: null }; function closed() { closedTime = (globalThis.__BUT_WHY__?.postgresJs.closed(backend), performance.now()); hadError && options.shared.retries++ } // CONNECTION_CLOSED'],
  ['the end of a connection of postgres.js 4', chunk,
    'connection.closed = closed = Errors.connection("CONNECTION_CLOSED")',
    'connection.closed = closed = (globalThis.__BUT_WHY__?.postgresJs.closed(connection.backend), Errors).connection("CONNECTION_CLOSED")'],
  ['a hot update of Next.js', runtime,
    'return (0, eval)(`(require) => ${code}`)(require);',
    'return (0, eval)(`(require) => ${globalThis.__BUT_WHY__?.hot(code) ?? code}`)(require);'],
];

for (const [name, file, before, after] of table) test(`added text: ${name}`, () => assert.equal(transformSource(file, before), after));

for (const [name, file, before] of table) test(`white space does not matter: ${name}`, () => {
  const tokens = before.match(/"[^"]*"|`[^`]*`|===|\+\+|\|\||&&|\?\.|\.{3}|=>|[\w$]+|\S/g);
  const spread = tokens.join('\n\t').replaceAll('return\n\t', 'return  ');
  const tight = tokens.join(' ').replace(/(?<![\w$]) | (?![\w$])/g, '');
  for (const text of [spread, tight]) {
    const out = transformSource(file, text);
    assert.equal(places(out), 1, text);
    assert.equal(lines(out), lines(text));
  }
});

for (const [name, file, before] of table) test(`the library is named: ${name}`, () => {
  const library = ['pg', 'Drizzle', 'Prisma', 'better-sqlite3', 'postgres.js', 'mysql2'].filter((word) => name.includes(word));
  assert.deepEqual(patchSource(file, before), { text: transformSource(file, before), libraries: library });
});

test('a chunk can hold several libraries, and each is named once', () => {
  const all = table.filter(([, file]) => file === chunk).map(([, , before]) => before).join('\n');
  assert.deepEqual(patchSource(chunk, all).libraries, ['Drizzle', 'Prisma', 'postgres.js']);
  assert.deepEqual(patchSource(chunk, 'let a = 1').libraries, []);
  assert.deepEqual(patchSource(chunk, transformSource(chunk, all)).libraries, []);
});

test('what Drizzle runs its queries with is named, without a change', () => {
  const session = (name, key = 'entityKind') => `class A { static [${key}] = "${name}"; }`, on = ['Drizzle on a driver'], other = ['Drizzle on another driver'];
  for (const [text, libraries] of [[session('NodePgSession'), on], [session('NodePgSession', 'import_entity.entityKind'), on], [session('NodePgSession', '$a__["entityKind"]'), on],
    ...['PostgresJsSession', 'MySql2Session', 'BetterSQLiteSession'].map((name) => [session(name), on]),
    ...['LibSQLSession', 'NeonHttpSession', 'MySqlRemoteSession'].map((name) => [session(name), other]),
    ...['PgSession', 'MySqlSession', 'SQLiteSession', 'SingleStoreSession', 'GelSession', 'PgRemoteSession', 'NodePgPreparedQuery'].map((name) => [session(name), []]), ['const type = "NodePgSession"; a[kind] = "UserSession";', []]]) {
    assert.deepEqual(patchSource(chunk, text), { text, libraries });
  }
  const [, , before, after] = table.find(([name]) => name === 'a new Drizzle query'), both = [session('NodePgSession'), session('NeonHttpSession')].join('\n');
  assert.deepEqual(patchSource(chunk, before + both), { text: after + both, libraries: ['Drizzle', ...on, ...other] });
});

test('`mysql2` before 3.12, where the classes have other names and stand in other files', () => {
  const older = { connection: "class Connection extends EventEmitter { static createQuery(sql) {} }\nmodule.exports = Connection;", pool: 'class Pool extends EventEmitter { constructor() { this._connectionQueue = 1; } }\nmodule.exports = Pool;' };
  for (const [name, text] of Object.entries(older)) {
    const file = `/p/node_modules/mysql2/lib/${name}.js`;
    assert.equal(unwatched(file, text), null);
    assert.ok(transformSource(file, text).endsWith(`;globalThis.__BUT_WHY__?.mysql(\`${name}\`,${name === 'pool' ? 'Pool' : 'Connection'});`));
  }
  const others = 'class Pool { constructor() { this.connections = []; } }\nmodule.exports = Pool;\nclass Connection { createQuery() {} }\nmodule.exports = Connection;';
  assert.equal(transformSource('/p/node_modules/other/index.js', others), others, 'classes of another library');
});

test('`mysql2` as webpack keeps it, in a text between quotes: the text stays one', () => {
  for (const name of ['base/connection', 'base/pool', 'pool_cluster', 'commands/prepare']) {
    const source = readFileSync(path.resolve(`node_modules/mysql2/lib/${name}.js`), 'utf8');
    const out = transformSource('/p/.next/server/vendor-chunks/mysql2.js', `eval(${JSON.stringify(source)});`);
    assert.equal(places(out), 1, name);
    assert.equal(JSON.parse(out.slice('eval('.length, -2)).replace(/globalThis\.__BUT_WHY__[^;]*;/, ''), source, name);
  }
});

test('two copies in one file both get the text', () => {
  for (const [, file, before, after] of table.slice(2)) assert.equal(transformSource(file, `${before}\n${before}`), `${after}\n${after}`);
});

test('code at the end does not become part of a comment there', () => {
  // Compilers leave such an end behind. Only here a line is added, below all others.
  const compiled = 'module.exports = Client\n//# sourceMappingURL=data:application/json;base64,e30=';
  const patched = `${compiled}\n;globalThis.__BUT_WHY__?.pgClient(module.exports,typeof defaults==="object"?defaults:{},typeof Connection==="function"?Connection:null);`;
  assert.equal(transformSource('/p/node_modules/pg/lib/client.js', compiled), patched);
  assert.equal(transformSource('/p/node_modules/pg/lib/client.js', `${compiled}\n`), patched);
});

for (const name of ['postgres', 'postgres-3']) for (const format of ['esm', 'cjs']) for (const minify of [false, true]) test(`${name} in a bundle of esbuild, ${format}${minify ? ', minified' : ''}: no place is missing`, async () => {
  const { outputFiles: [{ text }] } = await build({ stdin: { contents: `import postgres from '${name}'; export default postgres`, resolveDir: path.resolve('.') }, bundle: true, write: false, platform: 'node', format, minify });
  const hooks = [...transformSource('/p/dist/server.js', text).matchAll(/postgresJs\.(\w+)/g)].map(([, hook]) => hook).sort();
  assert.deepEqual(hooks, name === 'postgres' ? ['born', 'closed', 'made', 'open', 'open', 'sql'] : ['born', 'closed', 'file', 'made', 'open', 'sql']);
});

test('found in the form Next.js bundles it', () => {
  const chunk = 'class A { static [__TURBOPACK__m__["entityKind"]] = "PgSelect"; }\nclass B { _request(n) {\n  n.otelParentCtx = this._tracingHelper.getActiveContext();\n} }';
  assert.equal(places(transformSource('/p/.next/dev/server/chunks/a.js', chunk)), 2);
});

test('the earlier forms of postgres.js 3 and 4', () => {
  const query = 'this.tagged = Array.isArray(strings.raw); this.strings = strings; this.args = args; this.handler = handler';
  assert.match(transformSource(chunk, query), /postgresJs\.born/);
  assert.equal(transformSource(chunk, 'this.tagged = Array.isArray(strings.raw)'), 'this.tagged = Array.isArray(strings.raw)');
  assert.match(transformSource(chunk, 'function Sql(handler, instant) { handler.debug = options.debug; Object.entries(options.types) } // no_subscribe'), /postgresJs\.sql/);
  for (const now of ['performance.now()', 'Number(process.hrtime.bigint() / 1000000n)']) {
    const code = `const backend = { pid: null, secret: null }; function reconnect() { setTimeout(connect, closedDate ? closedDate + delay - ${now} : 0) }
      closedDate = ${now}; hadError && options.shared.retries++ // CONNECTION_CLOSED`;
    const text = transformSource(chunk, code);
    assert.match(text, /postgresJs\.open/);
    assert.match(text, /postgresJs\.closed\(backend\)/);
  }
  assert.match(transformSource(chunk, "pool.lease('transaction') // no_subscribe"), /postgresJs\.open/);
  assert.match(transformSource(chunk, "closed = Errors.connection(closing ? 'CONNECTION_DESTROYED' : 'CONNECTION_CLOSED', options, ready.host, ready.port); closed.cause = connection.fatal || error"), /postgresJs\.closed\(connection.backend\)/);
});

test('connections of postgres.js in the form Next.js bundles them', () => {
  const open = (what) => `globalThis.__BUT_WHY__ ? globalThis.__BUT_WHY__.postgresJs.open(() => ${what}) : ${what}`;
  const lease = 'pool.lease("transaction", handle)', wait = 'setTimeout(connect, closedTime ? Math.max(0, closedTime + delay - $a__["performance"].now()) : 0)';
  for (const [before, after] of [[`${lease} // no_subscribe`, `(${open(lease)}) // no_subscribe`],
    [`function reconnect() { ${wait} } // CONNECTION_CLOSED`, `function reconnect() { ${open(wait)} } // CONNECTION_CLOSED`],
    ['a.closed = b = $a__["Errors"].connection("CONNECTION_CLOSED")', 'a.closed = b = (globalThis.__BUT_WHY__?.postgresJs.closed(a.backend), $a__["Errors"]).connection("CONNECTION_CLOSED")'],
    ['c = { pid: null, secret: null }; t = $a__["performance"].now(); e && o.shared.retries++ // CONNECTION_CLOSED',
      'c = { pid: null, secret: null }; t = (globalThis.__BUT_WHY__?.postgresJs.closed(c), $a__["performance"].now()); e && o.shared.retries++ // CONNECTION_CLOSED']]) assert.equal(transformSource(chunk, before), after);
});

test('the hot update text passes through hot()', () => {
  const runtime = 'return (0, eval)(`(require) => ${code}`)(require);';
  assert.equal(places(transformSource('/p/.next/dev/server/chunks/[turbopack]_runtime.js', runtime)), 1);
  assert.equal(transformSource('/p/a.js', runtime), runtime);
});

test('Windows paths are understood', () => {
  for (const [file, text] of [
    ['C:\\p\\node_modules\\pg\\lib\\client.js', 'module.exports = Client'],
    ['C:\\p\\node_modules\\pg-pool\\index.js', 'module.exports = Pool'],
    ['C:\\p\\.next\\dev\\server\\chunks\\ssr\\[turbopack]_runtime.js', '(0, eval)(`(require) => ${code}`)(require)'],
  ]) assert.equal(places(transformSource(file, text)), 1, file);
});

test('an unrelated file comes back unchanged', () => assert.equal(transformSource('/p/a.js', 'let a = 1'), 'let a = 1'));

test('a similar text is left alone', () => {
  for (const text of [
    'class A { [Symbol.toStringTag] = "Promise"; }',
    'class A { static [entityKind] = "PgSelectBuilder"; }',
    'class A { static [entityKind] = "SingleStoreSelect"; }',
    'class A { then(onFulfilled, onRejected) { return this.run().then(onFulfilled, onRejected); } }',
    'class A { _request(n) { n.otelParentCtx = 1; } }',
    'class A { _request(n) { m.otelParentCtx = this._tracingHelper.getActiveContext(); } }',
    'return function(r){let n,i=(o=e)=>{try{return n===void 0||n?.kind==="itx"',
  ]) assert.equal(transformSource('/p/a.js', text), text);
});

test('an ES module at the path of a pg file is left alone: it has no `module`', () => {
  const own = 'export default class Client {}\n';
  assert.equal(transformSource('/p/packages/pg/lib/client.js', own), own);
  assert.equal(transformSource('/p/packages/pg-pool/index.js', own), own);
});

test('a file that already holds the text is not touched', () => {
  for (const [file, text] of [
    ['/p/a.js', 'class A { static [entityKind] = "PgSelect"; } // __BUT_WHY__'],
    ['/p/node_modules/pg/lib/client.js', 'module.exports = 1; // __BUT_WHY__'],
  ]) assert.equal(transformSource(file, text), text);
});

test('Prisma 5 and 6 bring along what the tool noted when a client was made', () => {
  const made = 'function f(e){return function(r){let n,i=(o=e)=>{try{return o===void 0||o?.kind==="itx"?r():2}catch{}};return i()}}';
  const uses = 'const inlineDatasources={},one=f(),two=f();[one(()=>1),two(()=>2),one(()=>3)].join()';
  const code = transformSource(chunk, `${made}${uses}`);
  assert.equal(code, 'function f(e){const butWhy=globalThis.__BUT_WHY__?.prismaMade?.();return function(r){r=globalThis.__BUT_WHY__?.prismaBorn(r,butWhy)??r;'
    + `let n,i=(o=e)=>{try{return o===void 0||o?.kind==="itx"?r():2}catch{}};return i()}}${uses}`);
  const run = (tool) => vm.runInNewContext(code, { __BUT_WHY__: tool });
  let clients = 0;
  assert.equal(run({ prismaMade: () => `client ${++clients}`, prismaBorn: (execute, note) => () => `${execute()} of ${note}` }), '1 of client 1,2 of client 2,3 of client 1');
  assert.equal(run({ prismaMade: () => undefined, prismaBorn: () => undefined }), '1,2,3');
  assert.equal(run(undefined), '1,2,3');
  // Without a block around it there is no room for a second statement, and nothing else changes.
  const bare = made.replace('{return function', '{if(1)return function') + uses;
  assert.equal(transformSource(chunk, bare), bare.replace('function(r){', 'function(r){r=globalThis.__BUT_WHY__?.prismaBorn(r)??r;'));
});

test('Prisma asks the tool first and goes on alone when it has no answer', () => {
  const code = transformSource('/p/node_modules/@prisma/client/runtime/library.js', [
    'function bw() { return "own request"; }',      // a name of the file itself that is also the name of the added variable
    'class C { _tracingHelper = { getActiveContext() {} }; _request(n) { n.otelParentCtx = this._tracingHelper.getActiveContext(); return bw(); } }',
    'function make(e) { return function(r, n) { let i, o = (s = e) => { try { return s === void 0 || s?.kind === "itx" ? r() : 0 } catch (t) { throw t } }; return o(); } }',
    '[new C()._request({}), make()(() => "own query")].join()',
  ].join('\n'));
  assert.equal(places(code), 2);
  const run = (tool) => vm.runInNewContext(code, { __BUT_WHY__: tool });
  assert.equal(run(undefined), 'own request,own query');
  assert.equal(run({ prisma: () => undefined, prismaBorn: () => undefined }), 'own request,own query');
  assert.equal(run({ prisma: () => 'tool request', prismaBorn: () => () => 'tool query' }), 'tool request,tool query');
});

test('a library that cannot be watched is named', () => {
  assert.equal(unwatched('/p/node_modules/@prisma/client/runtime/client.js', 'class A {}'), 'Prisma');
  assert.equal(unwatched('/p/node_modules/@prisma/client/runtime/query_compiler_fast_bg.postgresql.js', ''), null);
  assert.equal(unwatched('C:\\p\\node_modules\\redis\\lib\\index.js', ''), 'redis');
  assert.equal(unwatched('/p/node_modules/pg/lib/client.js', ''), null);
  // A version of these that looks different is named as the library, a file of another package never is.
  for (const [file, name] of [['mongodb/lib/operations/execute_operation.js', 'MongoDB'], ['mongodb/lib/collection.js', 'MongoDB'], ['mongoose/lib/query.js', 'Mongoose'], ['mongoose/lib/collection.js', 'Mongoose'], ['.pnpm/mongoose@8.1.0_x/node_modules/mongoose/lib/model.js', 'Mongoose'],
    ['mongodb/lib/db.js', null], ['mongoose/lib/schema.js', null], ['waterline/lib/collection.js', null], ['waterline/lib/query.js', null], ['connect-mongo/lib/mongo_client.js', null]]) assert.equal(unwatched(`/p/node_modules/${file}`, 'exports.a = 1;'), name, file);
});

test('the packages that cannot be watched', () => {
  assert.deepEqual([...UNWATCHED].sort(), ['@libsql/client', '@neondatabase/serverless', '@supabase/supabase-js',
    'ioredis', 'pg-native', 'redis']);
  for (const name of UNWATCHED) {
    assert.equal(unwatched(`/p/node_modules/${name}/lib/index.js`, ''), name);
    assert.equal(unwatched(`/p/node_modules/.pnpm/${name.replace('/', '+')}@1.0.0/node_modules/${name}/index.js`, ''), name);
    assert.equal(unwatched(`/p/node_modules/${name}-extra/index.js`, ''), null);
    assert.equal(unwatched(`/p/src/${name}/index.js`, ''), null, 'a folder of the app itself');
    assert.equal(unwatched(`/p/node_modules/${name}/node_modules/ms/index.js`, ''), null, 'a dependency of the package');
  }
});

test('a known file is named and stays as it is when any text it should hold is missing', () => {
  const refused = (file, text, name) => {
    assert.equal(unwatched(file, text), name);
    assert.deepEqual(patchSource(file, text), { text, libraries: [] });
  };
  const read = (name) => readFileSync(path.resolve('node_modules', name), 'utf8');
  const prisma = read('prisma-6/runtime/library.js');
  const promise = read('drizzle-orm/query-promise.js');
  const select = read('drizzle-orm/pg-core/query-builders/select.js');
  for (const name of ['library.js', 'library.mjs', 'binary.js', 'binary.mjs', 'client.js', 'client.mjs']) {
    const file = `/p/node_modules/@prisma/client/runtime/${name}`;
    assert.equal(unwatched(file, prisma), null);
    refused(file, prisma.replaceAll('otelParentCtx', 'other'), 'Prisma');
    refused(file, prisma.replaceAll('"itx"', '"other"'), 'Prisma');
    assert.equal(unwatched(file, transformSource(file, prisma)), null, 'a text that is already patched');
  }
  for (const end of ['js', 'cjs']) {
    const promiseFile = `/p/node_modules/drizzle-orm/query-promise.${end}`;
    assert.equal(unwatched(promiseFile, promise), null);
    refused(promiseFile, promise.replace('onFulfilled', 'done'), 'Drizzle');
    refused(promiseFile, promise.replace('toStringTag', 'other'), 'Drizzle');
    const selectFile = `C:\\p\\node_modules\\drizzle-orm\\pg-core\\query-builders\\select.${end}`;
    assert.equal(unwatched(selectFile, select), null);
    refused(selectFile, select.replace('"PgSelect"', '"Other"'), 'Drizzle');
    refused(selectFile.replace('pg-core', 'mysql-core'), select.replace('"PgSelect"', '"Other"'), 'Drizzle');
    refused(selectFile.replace('pg-core', 'sqlite-core'), select.replace('"PgSelect"', '"Other"'), 'Drizzle');
  }
  const sqliteFile = '/p/node_modules/better-sqlite3/lib/database.js', sqlite = read('better-sqlite3/lib/database.js');
  assert.equal(unwatched(sqliteFile, sqlite), null);
  refused(sqliteFile, sqlite.replaceAll('cppdb', 'other'), 'better-sqlite3');
  for (const [real, folder] of [['postgres', 'src'], ['postgres-3', 'src'], ['postgres-3', 'cjs/src']]) for (const [name, texts] of [['query', ['strings.raw']], ['index', ['no_subscribe', 'handler.debug', real === 'postgres' ? 'Object.assign(' : '.strings = ']]]) {
    const file = `/p/node_modules/postgres/${folder}/${name}.js`, source = read(`${real}/${folder}/${name}.js`);
    assert.equal(unwatched(file, source), null);
    assert.equal(unwatched(file, transformSource(file, source)), null, 'a text that is already patched');
    for (const text of texts) refused(file, source.replaceAll(text, 'other'), 'postgres.js');
  }
  for (const [name, needed] of [['base/connection', 'createQuery'], ['base/pool', '_connectionQueue'], ['pool_cluster', 'PoolNamespace'], ['commands/prepare', 'PreparedStatementInfo'], ['connection', './base/connection'], ['pool', './base/pool']]) {
    const file = `C:\\p\\node_modules\\mysql2\\lib\\${name.replace('/', '\\')}.js`, text = read(`mysql2/lib/${name}.js`);
    assert.equal(unwatched(file, text), null);
    refused(file, text.replaceAll(needed, 'other'), 'mysql2');
  }
  assert.equal(unwatched('/p/node_modules/mysql2/lib/base/pool_connection.js', ''), null);
  assert.equal(unwatched('/p/node_modules/drizzle-orm/pg-core/query-builders/insert.js', ''), null);
  assert.equal(unwatched('/p/node_modules/drizzle-orm/singlestore-core/query-builders/select.js', ''), null);
  assert.equal(unwatched('/p/node_modules/drizzle-orm/query-promise.d.ts', ''), null);
});
