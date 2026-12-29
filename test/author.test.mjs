// Who wrote a query: the call in whose code its text stands. This is known from the first query on.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Lines } from '../dist/collector/lines.js';
import { authorOf, functionAround, readSource, textsAt, unitAround } from '../dist/preload/author.js';
import { runScript } from './support/app.mjs';
import { startPostgres } from './support/postgres.mjs';
import { allowed } from './support/speed.mjs';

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
  'one of several constants in an object': ["const Q = { rich: 'select id from players', all: 'select id from orders' };\n§run(Q.rich)", 'select id from players'],
  'type arguments with a comma and quotes': ["const user = await §one<Pick<User, 'coins'>>('" + BY_ID + "', [id]);", BY_ID],
  'type arguments, nested': ["await §one<Map<string, Array<Record<string, number>>>>('" + BY_ID + "', [id]);", BY_ID],
  'an object as the type, over several lines': ["const rows = await §query<{\n  id: string;\n  tags: [string, number];\n}, Meta>('" + BY_ID + "', [id])\nnext()", BY_ID],
  'a function as the type': ["await §query<(row: Row, i: number) => User, Meta>('" + BY_ID + "', [id]);", BY_ID],
  'type arguments before a template': ['§sql<Pick<User, "id">, Meta>`select id from players where id = ${id}`', BY_ID],
  'type arguments in a line of their own': ["await §one\n  <Pick<User, 'id'>, Meta>\n  ('" + BY_ID + "', [id]);", BY_ID],
  'the bracket in the next line': ["await db.§query\n  ('" + BY_ID + "', [id]);", BY_ID],
  'optional chaining': ["await db?.§query<Pick<User, 'id'>>('" + BY_ID + "', [id]);", BY_ID],
  'optional chaining of the call': ["await db.§query?.('" + BY_ID + "', [id]);", BY_ID],
  'as, for the result and the text': ["const row = (§await one('" + BY_ID + "' as string, [id])) as Pick<User, 'id'>;", BY_ID],
  'satisfies, for the values': ["await §one<User>('" + BY_ID + "', [id] satisfies [string, ...unknown[]]);", BY_ID],
  'constants as const and with satisfies': ["const Q = { byId: '" + BY_ID + "' } as const satisfies Record<string, string>;\n§run<Pick<User, 'id'>>(Q.byId);", BY_ID],
  'a constant with an object as its type': ["const Q: { [name: string]: string } = { byId: '" + BY_ID + "' };\n§run(Q.byId);", BY_ID],
  'a function with type parameters': ["function byId<Row, Key>(id: Key): Statement<Row, Key> { return text('" + BY_ID + "', id); }\n§run(byId<User, string>(7));", BY_ID],
  'an arrow function with a type': ["const byId: (id: string) => string = <Key, Row>(id: Key): Map<Key, Row> => text('" + BY_ID + "');\n§run(byId('u1'));", BY_ID],
  'after a comparison': ["const isFew = a < b;\nawait §one(isFew ? '" + BY_ID + "' : other, [a < b, c > d]);", BY_ID],
  'an arrow function without braces that is handed on': ["await §retry(() => pool.query('" + BY_ID + "', [id]));", BY_ID],
  'a pattern with a quote after an arrow': ["const clean = (text) => text.split(',').map((one) => /['\"`]/.test(one));\n§run('" + BY_ID + "');", BY_ID],
  'a parameter that gets a text in its function': ["function f(text) { text = '" + BY_ID + "'; return §run(text); }", BY_ID],
  'a constant beside a parameter of another function': ["const f = (text) => text.trim();\nconst text = '" + BY_ID + "'\nawait §run(text)", BY_ID],
  'a constant in a function whose outer one has a parameter of that name': ["function f(sql) { return async () => { const sql = '" + BY_ID + "'; return await §run(sql); }; }", BY_ID],
  'after a case': ["switch (a) { case 1: text = other; break; default: text = '" + BY_ID + "'; §run(text); }", BY_ID],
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
  'the text stands after the comma of a comparison': ["const f = (text) => [pool.§query(text) < 1, run('" + BY_ID + "') > (2)];", BY_ID],
  'it stands in a function that is handed on': ["await §libraryCall(async () => { await pool.query('select * from people'); await find(1); });", 'select * from people'],
  'it stands in a method that is handed on': ["await §use({ async find(id: string): Promise<Row[]> { return await run('" + BY_ID + "', [id]); } });", BY_ID],
  'a function that is handed on names it': ["const Q = '" + BY_ID + "';\nawait §libraryCall(async function () { await run(Q); });", BY_ID],
  'a parameter has the name of a constant of the file': ["const sql = '" + BY_ID + "';\nasync function run(sql: string, params: unknown[] = []): Promise<Row[]> { const { rows } = await §pool.query(sql, params); return rows; }", BY_ID],
  'a parameter of an arrow function has it': ["const sql = '" + BY_ID + "';\nexport const run = async (sql, ...params) => (await §pool.query(sql, params)).rows;", BY_ID],
  'a parameter without brackets has it': ["const sql = '" + BY_ID + "';\nconst run = sql => §pool.query(sql);", BY_ID],
  'a parameter in braces has it, in a function around the call': ["const sql = '" + BY_ID + "';\nfunction run({ sql, params }) { return retry(async () => { return await §pool.query(sql, params); }); }", BY_ID],
  'another function has a parameter with this text': ["const run = (text) => §pool.query(text);\nconst all = (text = '" + BY_ID + "') => run(text);", BY_ID],
  'the function around it has a parameter of the same name, with this text': ["function f(text) { text = '" + BY_ID + "'; const run = (text) => §pool.query(text); }", BY_ID],
  'the name is imported, and another function has it as a parameter with this text': ["import { text } from './texts';\nconst all = (text = '" + BY_ID + "') => run(text);\n§run(text);", BY_ID],
  'the text stands in the next line, between two comparisons': ["const isFew = §size(text) < most\nconst isAll = '" + BY_ID + "' > (2)", BY_ID],
  'the text stands between two comparisons': ["f(§size(text) < most, '" + BY_ID + "', a > b);", BY_ID],
  'the constant comes from another file': ["import { TEXT } from './texts';\n§run(TEXT);", BY_ID],
  'a helper that gets the name of the text': ["const Q = { rich: 'select id from players' };\nconst run = (key) => pool.§query(Q[key]);", 'select id from players'],
  'a query without a table': ["§run('select 1')", 'select 1'],
};
Object.assign(yes, {
  'a statement is prepared and run in one go': ["const one = (id) => db.prepare('" + BY_ID + "').pluck().§get(id);", BY_ID],
  'the same in several lines': ["const one = (id) => db\n  .prepare('" + BY_ID + "')\n  .§get(id);", BY_ID],
  'a statement that was prepared before': ["const byId = db.prepare('" + BY_ID + "');\nconst one = (id) => byId.§get(id);", BY_ID],
  'a statement of an object': ["const statements = { byId: db.prepare('" + BY_ID + "') };\nconst one = (id) => statements.byId.§get(id);", BY_ID],
});
Object.assign(yes, {
  'a statement of the file, while another function has one of that name': ["const one = db.prepare('" + BY_ID + "');\nfunction other(sql) { const one = db.prepare(sql); }\nfunction get(id) { return one.§get(id); }", BY_ID],
  'a statement that gets another text later': ["let one = db.prepare('select id from players');\nif (id) one = db.prepare('" + BY_ID + "');\none.§get(id);", BY_ID],
  'a field of a class': ["class Players { one = this.db.prepare('" + BY_ID + "'); get(id) { return this.one.pluck().§get(id); } }", BY_ID],
  'in a loop': ["const one = db.prepare('" + BY_ID + "');\nfunction get(ids) { const rows = [];\n  for (const id of ids) rows.push(one.§get(id)); return rows; }", BY_ID],
  'a loop over what a statement gives': ["const all = db.prepare('select id from players');\nfunction get() { for (const { id } of all.§iterate()) send(id); }", 'select id from players'],
  'a function that makes the statement': ["const make = () => db.prepare('" + BY_ID + "');\nconst one = make();\nconst get = (id) => one.§get(id);", BY_ID],
});
Object.assign(no, {
  'a helper that prepares what it gets': ["const one = (sql, id) => db.prepare(sql).§get(id);\none('" + BY_ID + "', 1);", BY_ID],
  'a helper whose own object has the name of a constant': ["const db = open('" + BY_ID + "');\nconst one = (db, sql) => db.§get(sql);", BY_ID],
  'a helper on an object that sent this itself when it was opened': ["function open() { const db = new Database('a'); db.exec('delete from players'); return db; }\nconst db = open();\nconst run = (sql) => db.prepare(sql).§run();", 'delete from players'],
  'the same in two steps': ["function open() { const db = new Database('a'); db.exec('delete from players'); return db; }\nconst db = open();\nfunction run(sql) { const one = db.prepare(sql); return one.§run(); }", 'delete from players'],
  'a statement of the function has the name of one of the file': ["const one = db.prepare('" + BY_ID + "');\nfunction get(sql, id) { const one = db.prepare(sql); return one.§get(id); }", BY_ID],
  'the function takes the statement out of an object': ["const one = db.prepare('" + BY_ID + "');\nfunction get(all, id) { const { one } = all; return one.§get(id); }", BY_ID],
  'a loop over statements': ["const one = db.prepare('" + BY_ID + "');\nfunction get(all) { for (const one of all) one.§get(1); }", BY_ID],
  'the method has the name of a statement': ["const get = db.prepare('" + BY_ID + "');\nconst first = (list) => list.§get(1);", BY_ID],
  'a call before this one that has nothing to do with it': ["load('" + BY_ID + "').§query(sql);", BY_ID],
  'a function in a call before this one sends it': ["later(async () => { await run('" + BY_ID + "'); }).§get(1);", BY_ID],
});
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
    'class A { find(id: string): Promise<{ id: string; at: Map<string, number> }> «{ return §run(id); } all(): Row[] { } }': 'with an object in its type',
    'function f(send: (text: string) => void, [a]: string[] = []): asserts a is string «{ §run(a); }': 'with a function as parameter',
    'function f(a) «{ switch (a) { case g(a): { §run(a); } } const b = a ? g(a) : { c: 1 }; }': 'a case',
    'function f(a) «{ while (a > 1) { if (a < 2) { §run(a); } } }': 'comparisons',
    'function f(a: A): (b: B) => Row[] «{ §run(a); }': 'a function as its type',
    'function f(a: A): B { return a; }\nclass C { rows = §run(1); }': 'none, but a class after a function',
    'const f = async (id) => await §run(id);': 'none',
  };
  for (const [marked, name] of Object.entries(cases)) {
    const code = marked.replace('§', ''), at = code.indexOf('«');
    const call = marked.indexOf('§') - (at < 0 ? 0 : 1);
    assert.equal(functionAround(readSource(code.replace('«', '')), call), at < 0 ? null : at, name);
  }
});

test('which calls of a function belong together: one statement, or all that hand on a promise', () => {
  // Each function with the number of units its marked calls are in.
  const cases = [
    [1, 'async function f() { const rows = §await §clean(); }'],
    [2, "async function f() { §await users.§find('u1'); §await orders.§find(1); }"],
    [2, 'async function f() {\n  const user = §await users.§find(1)\n  const order = §await orders.§find(user.id)\n  return order\n}'],
    [2, "async function f() { const a = §await one.§find<Pick<A, 'b'>>(1), b = 1; return §two.find<C, D>(a); }"],
    [2, 'async function f(a) { if (a) { §await users.§find(1); } else §await orders.§find(1); }'.replace('else', 'else { } ')],
    [2, 'const routes = { async a() { §await users.§find(1); }, b() { return §users.find(2); } };'],
    [1, 'async function f() { §await §all({ a: §clean(), b: [§other()] }); }'],
    [1, 'async function f() { const mine = §clean(); await other(); §await mine; }'],
    [1, 'async function f() {\n  const a = §clean(), b = §other();\n  const [c] = §await Promise.all([a, b]);\n}'],
    [1, 'async function f(ids) { const jobs = []; for (const id of ids) jobs.push(§clean(id)); §await Promise.allSettled(jobs); }'],
    [1, 'async function f(ids) { const jobs = ids.map((id) => §clean(id)); for (const job of jobs) §await job; }'],
  ];
  for (const [count, marked] of cases) {
    const pieces = marked.split('§'), source = readSource(pieces.join(''));
    const at = pieces.slice(0, -1).map((_, i) => pieces.slice(0, i + 1).join('').length);
    assert.equal(new Set(at.map((call) => unitAround(source, call, 0))).size, count, marked);
  }
});

test('a place that is not in the source: nothing is known, and nothing waits', () => {
  for (const code of ['', 'await run(text)', 'function f() {', '}', 'a, b,', 'run(', '`${']) for (const at of [0, code.length, code.length + 1, 5_000]) {
    const source = readSource(code);
    assert.equal(typeof unitAround(source, at, 0), 'number');
    assert.deepEqual(textsAt(source, at), { own: [], named: [] });
  }
});

/** Sources that nobody writes, but an app can hold: each as long as the longest that is read. */
const most = (part, before = '', after = '') => before + part.repeat(Math.floor((999_999 - before.length - after.length) / part.length)) + after;
const madeUp = {
  'comparisons without semicolons': most('x = a < b\n'), 'comparisons in one line': most('a<b&&'), 'comparisons and commas': most('a<b,'), 'types in types': most('A<', '', 'B'),
  'types that never end': most('a:<b '), 'keys': most('a:'), 'keys in one line': most('a: b '), 'types before a value': most('a: A<B, C> | (b) = 1, '),
  'comments without an end': most('/* '), 'apostrophes that are escaped': most("\\'", "'"), 'quotes in lines': most("a'\n"), 'patterns without an end': most('=/['), 'patterns': most('(/a/'),
  'templates in templates': most('`${'), 'templates without an end': most('`${a}'), 'one name': most('x = 1;'), 'one name in one statement': most('x = x + '), 'one name in brackets': most('x = ('),
  'many names': Array.from({ length: 70_000 }, (_, i) => `a${i}=a${i + 1};`).join(''), 'names of names': Array.from({ length: 70_000 }, (_, i) => `a${i % 190}=[a${(i * 7) % 190}]`).join(' + '),
  'blocks in blocks': most('{'), 'closed blocks in blocks': most('{'.repeat(450_000) + '}'.repeat(450_000) + 'x=1;x;'), 'brackets that close nothing': most(')]}'), 'brackets of other kinds': most('([{)'),
  'functions in functions': most('a=>{'), 'functions that return functions': most('a=>'), 'functions with parameters': most('function f(a: A, b: B): C { '), 'objects in objects': most('{a:'),
  'functions of one name in each other': `${'function a(){'.repeat(900)}${'a;'.repeat(480_000)}${'}'.repeat(900)}`,
  'functions that are handed on': most('f(() => { a(); }), '), 'words before a block': most('a {'), 'long words before an arrow': most('a'.repeat(120) + '=>{'), 'one word': most('a'), 'spaces': most(' ', 'a', 'a'),
  'empty lines': most('\n', 'a', '.b()'), 'lines that go on': most('a\n.'), 'a line and spaces': most('a\n' + ' '.repeat(300) + '.'), 'waiting': most('await a '), 'waiting for nothing': most(' ', 'await', 'a'),
  'texts': most("f('select a from b');"), 'texts in one call': most("'select a from b',", 'f('), 'empty texts': most("'',", 'f('), 'texts that start with a table': most('from "', "f('"),
  'texts of one name': most("x='select a from b';"), 'a text of spaces': most(' ', "f('from", "a')"), 'lines without anything': most('a;\n'),
};
const LIMIT_MS = allowed(100);
for (const [name, code] of Object.entries(madeUp)) {
  test(`made up: ${name}, no place takes more than ${LIMIT_MS} ms`, () => {
    assert.ok(code.length > 700_000 && code.length < 1_000_000, `${code.length}`);
    // The time of this thread, because the machine can be busy. The first query of a file has to read all of it.
    const now = () => { const { user, system } = process.threadCpuUsage?.() ?? process.cpuUsage(); return (user + system) / 1_000; };
    for (const at of [0, code.length >> 1, code.search(/.{0,9}$/)]) {
      let best = Infinity;
      for (let tries = 0; tries < 3 && best > LIMIT_MS; tries++) {
        const start = now(), source = readSource(code);
        if (source) {
          textsAt(source, at);
          unitAround(source, at, 0);
        }
        best = Math.min(best, now() - start);
      }
      assert.ok(best <= LIMIT_MS, `${Math.round(best)} ms at ${at}`);
    }
  });
}

test('made up: many names in a long function that runs a statement', () => {
  const names = Array.from({ length: 190 }, (_, i) => `n${i}`), code = `${names.map((name) => `const ${name} = 1;`).join('')}function f() { ${'let [ '.repeat(140_000)}one.get(${names}); }`, source = readSource(code);
  const start = performance.now();
  textsAt(source, code.lastIndexOf('get('));
  assert.ok(performance.now() - start < allowed(1_000));              // it was half a minute
});

test('what is far more than any code has is not read: then nothing says who wrote the query', () => {
  const inside = (count) => [`${'{'.repeat(count)}run('`, BY_ID, `')${'}'.repeat(count)}`].join(''), textsIn = (count) => textsAt(readSource(inside(count)), count).own.length;
  assert.deepEqual([textsIn(900), textsIn(1_100), unitAround(readSource(inside(1_100)), 1_100, 0)], [1, 0, -1]);
  const isRead = (part, count, after = '') => readSource(part.repeat(count) + after.repeat(count)) !== null;
  assert.deepEqual([isRead('a;', 499_000), isRead('a=1;', 30_000), isRead('a();', 150_000), isRead('`${', 900, '}`')], [true, true, true, true]);
  assert.deepEqual([isRead('a;', 501_000), isRead('a=1;', 50_000), isRead('a();', 210_000), isRead('`${', 1_100, '}`')], [false, false, false, false]);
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
