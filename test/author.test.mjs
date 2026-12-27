// Who wrote a query: the call in whose code its text stands. This is known from the first query on.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Lines } from '../dist/collector/lines.js';
import { authorOf, functionAround, readSource, textsAt } from '../dist/preload/author.js';
import { runScript } from './support/app.mjs';
import { startPostgres } from './support/postgres.mjs';

const fixtures = fileURLToPath(new URL('fixtures/author/', import.meta.url));
/** The package itself, not a copy of it in the compiled file: the tool watches it by its path. */
const pgOutside = { name: 'pg', setup: ({ onResolve }) => onResolve({ filter: /^pg$/ }, () => ({ path: import.meta.resolve('pg'), external: true })) };
let postgres, databases = 0;
before(async () => { postgres = await startPostgres(); });
after(() => postgres?.stop());

/** The lines that the history names for the queries of this script, each as soon as it came, and those where they are written. */
async function linesOf(script, name) {
  const database = `author_${++databases}`, url = Object.assign(new URL(postgres.url), { pathname: database }).href;
  await postgres.sql(`create database ${database}`);
  await runScript('author/setup.mjs', { env: { DATABASE_URL: url } });
  const events = [], lines = new Lines(), named = [];
  await runScript(script, { env: { DATABASE_URL: url }, watch: true, events });
  for (const event of events.filter(({ t }) => t === 'sql')) {
    const { site } = await lines.place(event);
    named.push(`${path.basename(site.file)}:${site.line}`);
  }
  // The number at the end of a line says which query of the script is written there.
  const written = [];
  for (const [i, text] of (await readFile(path.join(fixtures, name), 'utf8')).split('\n').entries()) {
    const [, no] = / \/\/ (\d)$/.exec(text) ?? [];
    if (no) written[no - 1] = `${name}:${i + 1}`;
  }
  return { named, written };
}

// ---- One call, marked with "§", and whether it wrote the query

const wrote = (code, query) => Object.values(textsAt(readSource(code.replace('§', '')), code.indexOf('§'))).some((texts) => authorOf([texts], query) === 0);
const BY_ID = 'select id from players where id = $1';
const yes = {
  'its own text': ["await §run('" + BY_ID + "', [id]);", BY_ID],
  'in double quotes, with quotes in it': ['await §run("select \\"id\\" from \\"public\\".\\"players\\"")', 'select "id" from "public"."players"'],
  'without semicolons, after other texts': ["const a = 'x'\nconst rows = await §run('select id from players')\nconst b = 'y'", 'select id from players'],
  'values in a template': ['§sql`select id from players where id = ${id} and coins > ${min}`', 'select id from players where id = $1 and coins > $2'],
  'a condition in a template, with a template in it': ["§run(`select id from players ${id ? `where id = ${id}` : ''} limit 5`)", 'select id from players where id = 7 limit 5'],
  'put together from pieces': ["§run('select id ' +\n  'from players ' +\n  'where id = $1', [id])", BY_ID],
  'an object for pg': ["§query({ name: 'by-id', text: '" + BY_ID + "', values: [id] })", BY_ID],
  'marks that the helper turns into $1': ["§run('select id from players where id = ? and coins > ?')", 'select id from players where id = $1 and coins > $2'],
  'a helper that evens out the white space': ['§run(`\r\n  select id\r\n  from players\r\n`)', 'select id from players'],
  'a helper that adds to it': ["§run('select id from players')", '/* app */ select id from players limit 10'],
  'a constant with a type': ["const TEXT: string = 'select id from players';\nfunction f() { return §run(TEXT); }", 'select id from players'],
  'a text that grows': ["function f() { let text = 'select id from players'; if (id) text += ' where id = $1'; return §run(text); }", BY_ID],
  'a function that makes the text': ["const byId = (id) => `select id from players where id = ${id}`;\n§run(byId(7))", 'select id from players where id = 7'],
  'a promise that is awaited later': ["const mine = run('select id from players');\nawait other();\nconst rows = §await mine;", 'select id from players'],
  'after an apostrophe in JSX and a quote in a pattern': ["const a = <p>Don't</p>;\nconst b = text.replace(/['\"`]/g, '');\n§run('select id from players');", 'select id from players'],
  'the first table counts, not the one in a condition': ["§run('with rich as (select id from players) update orders set paid = true')", 'with rich as (select id from players) update orders set paid = true'],
};
const no = {
  'it hands on a parameter': ['const run = (text, params) => pool.§query(text, params);', BY_ID],
  'the text stands in a comment': ["// '" + BY_ID + "'\nconst run = (text) => pool.§query(text /* '" + BY_ID + "' */);", BY_ID],
  'the text stands in the next line': ["pool.§query(text)\nrun('" + BY_ID + "')", BY_ID],
  'a parameter has the name that a constant has in another function': ["const run = (text) => pool.§query(text);\nfunction f() { const text = '" + BY_ID + "'; return run(text); }", BY_ID],
  'another query on the same table': ["§page(await run('select name from players'))", BY_ID],
  'a part of another query on the same table': ["§run('select id from players where name = $1')", 'select id from players where id = $1'],
  'the table is a value': ['const list = (table) => pool.§query(`select * from ${table}`);', 'select * from players'],
  'a helper that adds the pages': ["const page = (text) => pool.§query(`select * from (${text}) as x limit 10`);", 'select * from (select id from players) as x limit 10'],
  'a helper that adds what to do with a double': ["const save = (text) => pool.§query(text + ' on conflict (id) do update set at = now()');", 'insert into players values ($1) on conflict (id) do update set at = now()'],
  'a helper that sets something first': ["const run = (text) => pool.§query('set local role app; ' + text);", 'set local role app; select id from players'],
  'the constant comes from another file': ["import { TEXT } from './texts';\n§run(TEXT);", BY_ID],
  'a query without a table': ["§run('select 1')", 'select 1'],
};
for (const [cases, expected] of [[yes, true], [no, false]]) for (const [name, [code, query]] of Object.entries(cases)) {
  test(`${expected ? 'wrote it' : 'did not write it'}: ${name}`, () => assert.equal(wrote(code, query), expected));
}

test('the function around a call, not a block of another kind and not one that is handed to a call in a function', () => {
  const cases = {
    'async function f(id) «{ if (id) { for (const a of b(c)) { §run(a); } } }': 'an if and a loop',
    'const routes = { async find(id: string): Promise<User> «{ return §run(id); }, async all() { } };': 'a method',
    'class A { b = 1; find() «{ try { §run(); } catch (error) { } } }': 'a method of a class',
    "app.get('/a', async (c) => «{ const f = { a: 1 }; §run(); });": 'a route',
    'async function f() «{ await Promise.all(ids.map((id) => { return §run(id); })); }': 'handed to a call',
    'function f() «{ const text = "}"; /* } */ return `${ids.map((id) => { return §run(id); })}`; }': 'in a text',
    'const f = async (id) => await §run(id);': 'none',
  };
  for (const [marked, name] of Object.entries(cases)) {
    const code = marked.replace('§', ''), at = code.indexOf('«');
    const call = marked.indexOf('§') - (at < 0 ? 0 : 1);
    assert.equal(functionAround(readSource(code.replace('«', '')), call), at < 0 ? null : at, name);
  }
});

test('of several calls the innermost that wrote it', () => {
  const texts = [[], [['select id from players']], [['select id from players']]];
  assert.deepEqual([authorOf(texts, 'select id from players'), authorOf(texts, 'select id from orders'), authorOf([[], []], 'select id from players')], [1, -1, -1]);
});

test('code that is not complete, and code that is too long, is read without an error', () => {
  for (const code of ['`', '`${', "'", '}', '{', '/* ', '`${a', '\\', '/']) assert.deepEqual(textsAt(readSource(code), 0), { own: [], named: [] }, code);
  assert.equal(readSource(' '.repeat(1_000_001)), null);
});

test('the kinds also learn from queries whose author is known', async () => {
  const lines = new Lines(), helper = { file: 'db.ts', line: 6, block: 'query', spot: '1' };
  const send = async (line, text, more) => (await lines.place({ t: 'sql', site: null, text, stack: [helper, { file: 'app.ts', line, block: `${line}`, spot: '1', ...more }] })).site;
  const built = await send(1, 'select * from players');
  assert.deepEqual(built, { file: 'db.ts', line: 6 });
  assert.deepEqual(await send(2, 'select id from orders', { wrote: true }), { file: 'app.ts', line: 2 });
  assert.deepEqual(built, { file: 'app.ts', line: 1 });
});

// ---- Whole apps

for (const name of ['small.mjs', 'four.mjs', 'places.mjs']) {
  test(`${name}: every query has the line that wrote it, the first one too`, async () => {
    const { named, written } = await linesOf(`author/${name}`, name);
    assert.deepEqual(named, written);
  });

  test(`${name}, compiled into one file with a source map`, async () => {
    // Stays there, as the other examples that are built for tests. The next run writes it again.
    const outfile = path.join(os.tmpdir(), 'but-why-fixtures/author', name);
    await build({ entryPoints: [path.join(fixtures, name)], outfile, bundle: true, minify: true, format: 'esm', sourcemap: 'inline', plugins: [pgOutside] });
    const { named, written } = await linesOf(outfile, name);
    assert.deepEqual(named, written);
  });
}
