// Uses postgres.js in every way apps do and prints all they can see of it. The test compares a run with the tool to one without.
// It needs the empty tables things and notes (id int primary key, name text), and a publication "alltables".
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import postgres, { isOld } from './postgres-js.mjs';

const url = process.env.DATABASE_URL;
const seen = { rowsAfter: {}, unhandled: [] };
process.on('unhandledRejection', (error) => seen.unhandled.push(error.message));

const context = new AsyncLocalStorage();
context.run('start', () => {});

const options = { max: 3, onnotice() {} };
const sql = postgres(url, options);

/** Not the ids that differ in each run, nor the library's own state in a result. */
// Before Node 24 every `AsyncLocalStorage` puts a key of its own on what waits, the one of the tool too.
const isOfNode = (key) => Number(process.versions.node.split('.')[0]) < 24 && key.description === 'kResourceStore';
const keysOf = (value) => Reflect.ownKeys(value).filter((key) => !/^\d+$/.test(String(key)) && !isOfNode(key)).map(String);
const shown = (result) => {
  if (!Array.isArray(result)) return result;
  if (!('command' in result)) return { type: result.constructor.name, rows: result.map(shown) };
  const { command, count, columns } = result;
  return { type: result.constructor.name, keys: keysOf(result), command, count, columns: columns?.map(({ name, table, number, type }) => [name, table > 0, number, type]), rows: [...result] };
};
const shownError = (error) => ({ ...error, keys: keysOf(error), type: error.constructor.name, message: error.message, stack: error.stack });
const failed = (promise) => Promise.resolve(promise).then(() => 'no error', shownError);
const later = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

let id = 0;
/** A way to insert one row: shows what comes back, and how many rows there are after it. */
async function insert(name, run) {
  seen[name] = await run(++id, name);
  seen.rowsAfter[name] = (await sql`select count(*)::int as n from things`)[0].n;
}

await insert('tagged', async (n, name) => shown(await sql`insert into things values (${n}, ${name}) returning *`));
await insert('tagged again', async (n, name) => shown(await sql`insert into things values (${n}, ${name}) returning *`));
await insert('unsafe', async (n, name) => shown(await sql.unsafe('insert into things values ($1, $2) returning *', [n, name])));
await insert('unsafe without values', async (n) => shown(await sql.unsafe(`insert into things values (${n}, null) returning *`)));
await insert('file', async (n, name) => shown(await sql.file(path.resolve('test/fixtures/postgres-js-query.sql'), [n, name])));
await insert('fragments', async (n, name) => shown(await sql`insert into ${sql('things')} ${sql({ id: n, name })} returning ${sql(['id', 'name'])}`));
await insert('several rows', async (n, name) => shown(await sql`insert into things ${sql([{ id: n, name }, { id: ++id, name }], 'id', 'name')}`));
await insert('values', async (n, name) => shown(await sql`insert into things values (${n}, ${name}) returning *`.values()));
await insert('raw', async (n, name) => shown(await sql`insert into things values (${n}, ${name}) returning *`.raw()));
await insert('executed', async (n, name) => {
  const query = sql`insert into things values (${n}, ${name}) returning *`;
  const same = query.execute() === query;
  await later(20);
  return [same, shown(await query), shown(await query), keysOf(query).sort()];
});
await insert('never run', async (n, name) => {
  const query = sql`insert into things values (${n}, ${name})`;
  await later(20);
  return [query instanceof Promise, Object.prototype.toString.call(query), keysOf(query).sort()];
});
await insert('then, catch and finally', async (n, name) => {
  const query = sql`insert into things values (${n}, ${name}) returning id`;
  const all = await Promise.all([query.then(shown), query.catch(() => {}).then(shown), query.finally(() => {}).then(shown)]);
  return all;
});
await insert('cursor', async (n) => {
  const parts = [];
  for await (const rows of sql`insert into things select ${n} + i, 'c' from generate_series(0, 4) i returning *`.cursor(2)) parts.push(shown(rows));
  id += 4;
  return parts;
});
await insert('cursor with a function', async (n) => {
  const parts = [], query = sql`insert into things select ${n} + i, 'c' from generate_series(0, 4) i returning *`;
  const end = await query.cursor(2, (rows) => { parts.push(shown(rows)); });
  id += 4;
  return [parts, shown(end)];
});
await insert('a cursor that is left', async () => {
  for await (const rows of sql`select i from generate_series(1, 5) i`.cursor(1)) return shown(rows);
});
await insert('a function ends the cursor', async () => {
  const parts = [], query = sql`select i from generate_series(1, 5) i`;
  const end = await query.cursor(1, (rows) => (parts.push(shown(rows)) === 2 ? sql.CLOSE : undefined));
  return [parts, shown(end)];
});
await insert('for each', async (n, name) => {
  const rows = [];
  const end = await sql`insert into things values (${n}, ${name}) returning *`.forEach((row, result) => { rows.push([row, shown(result)]); });
  return [rows, shown(end)];
});
await insert('several statements', async (n) => shown(await sql`insert into things values (1000, 'a'); select 1 as a; select 2 as b, 3 as c`.simple()) && n);
await insert('described', async () => {
  const { string, types, columns } = await sql`insert into things values (${1}, ${'b'})`.describe();
  return { string, types, columns };
});
await insert('copy', async (n) => {
  const lines = [];
  await pipeline([`${n}\tcopied\n`], await sql`copy things from stdin`.writable());
  await pipeline(await sql`copy (select 1 as n) to stdout`.readable(), new Writable({ write(part, _, done) {
    lines.push(String(part));
    done();
  } }));
  return lines;
});
if (!isOld) await insert('batch', async (n, name) => (await sql.batch([sql`insert into things values (${n}, ${name})`, sql`select 1 as one`])).map(shown));

await insert('the same key again', () => failed(sql`insert into things values (${1}, ${'b'})`));
await insert('the same key again, unsafe', () => failed(sql.unsafe('insert into things values ($1, $2)', [1, 'b'])));
await insert('the same key again, cursor', () => failed((async () => { for await (const _ of sql`insert into things values (${1}, ${'b'}) returning *`.cursor(1)); })()));
await insert('undefined', () => failed(sql`insert into things values (${undefined}, ${'b'})`));
await insert('too few values', () => failed(sql.unsafe('insert into things values ($1, $2)', [1])));
await insert('no template', () => {
  try {
    return typeof sql.unsafe();
  } catch (error) {
    return shownError(error);
  }
});
await insert('no file', () => failed(sql.file('nowhere.sql')));
// Version 3 does not get its connection in order again after these two.
for (const [name, run] of [['thrown in a cursor', (own) => own`select i from generate_series(1, 5) i`.cursor(1, () => { throw new Error('of the app'); })],
  ['not outside of a transaction', (own) => own`begin`]]) await insert(name, async () => {
  const own = postgres(url, { ...options, max: 2 });
  const error = await failed(run(own));
  await own.end({ timeout: 1 });
  // Where the app is called back, a line of the tool stands in the stack.
  return { ...error, stack: error.message === 'of the app' ? error.stack.match(/postgres-js-behaviour\.mjs:\d+:\d+/g) : error.stack };
});

await insert('transaction', (n, name) => sql.begin(async (tx) => {
  await tx`insert into things values (${n}, ${name})`;
  return (await sql`select count(*)::int as n from things`)[0].n;
}));
await insert('transaction with a list', async (n, name) => (await sql.begin('isolation level serializable', (tx) => [tx`insert into things values (${n}, ${name})`, tx`select 1 as one`])).map(shown));
await insert('transaction taken back', (n, name) => failed(sql.begin(async (tx) => {
  await tx`insert into things values (${n}, ${name})`;
  throw new Error('taken back');
})));
await insert('transaction that fails', (n, name) => failed(sql.begin(async (tx) => {
  await tx`insert into things values (${n}, ${name})`;
  await tx`select nope`;
})));
await insert('savepoint', (n, name) => sql.begin(async (tx) => {
  await tx`insert into things values (${n}, ${name})`;
  return failed(tx.savepoint(async (inner) => {
    await inner`insert into things values (${1}, ${'again'})`;
  }));
}));
await insert('reserved', async (n, name) => {
  const own = await sql.reserve();
  await own`begin`;
  await own`insert into things values (${n}, ${name})`;
  const end = shown(await own`rollback`);
  own.release();
  return [end, typeof own.unsafe, keysOf(own).sort()];
});

const own = postgres(url, { ...options, max: 1, transform: { ...postgres.camel, undefined: null, row: { from: (row) => ({ ...row, more: true }) } }, types: { bigint: postgres.BigInt } });
await insert('settings of its own', async (n) => {
  const rows = await own`insert into things values (${n}, ${undefined}) returning id as my_id, 5::int8 as my_big`;
  return [...rows].map((row) => ({ ...row, myBig: typeof row.myBig }));
});

class Template {
  constructor(strings) {
    this.tagged = Array.isArray(strings) && Array.isArray(strings.raw);
  }
}
seen.template = typeof new Template([]).handle;

let calls = 0, parsed = 0;
const custom = postgres(url, { max: 1, types: { counter: { to: 1700, from: [], serialize: () => String(++calls), parse: String },
  stamp: { to: 1114, from: [1114], serialize: String, parse: () => ++parsed } } });
seen.parsed = [await custom`select now()::timestamp as stamp`, await custom`select now()::timestamp as stamp`];
seen.serialized = [];
for (let i = 0; i < 2; i++) seen.serialized.push((await custom`select ${custom.typed.counter(10)}::numeric as n`)[0].n);
await custom.end();

const rows = await sql`select n, 'row ' || n as name from generate_series(1, 10000) n`;
seen['10,000 rows'] = [rows.length, rows[0], rows[9_999], rows.reduce((sum, { n }) => sum + n, 0)];

seen.cancelled = await failed((async () => {
  const query = sql`select pg_sleep(20)`.execute();
  await later(200);
  query.cancel();
  await query;
})());

const news = [];
const { unlisten } = await sql.listen('news', (payload) => news.push([payload, context.getStore() ?? null]));
await sql.notify('news', 'one');
await until(() => news.length === 1);
await unlisten();
await sql.notify('news', 'two');
seen.news = news;
const changes = [];
const { unsubscribe } = await sql.subscribe('insert:things', (row, { command, relation }) => changes.push([row, command, relation.table, context.getStore() ?? null]));
await insert('seen by a subscriber', async (n, name) => shown(await sql`insert into things values (${n}, ${name})`));
// Postgres itself sometimes sends a change only 10 seconds later, with the tool or without it. The next commit wakes it.
while (!changes.length) {
  await sql`select pg_logical_emit_message(true, 'wake', '')`;
  await new Promise((resolve) => { setTimeout(resolve, 20); });
}
await unsubscribe();
seen.changes = changes;

const nowhere = postgres(url.replace(/[^/]*$/, 'nowhere'), { ...options, max: 1 });
seen['no such database'] = await failed(nowhere`select 1`);
seen['nobody listens'] = await failed(postgres(url.replace(/:\d+\//, ':1/'), { ...options, max: 1 })`select 1`);

// Nobody handles this one. The next query on the same client still works.
sql`select nobody_handles_this`.execute();
await until(() => seen.unhandled.some((message) => message.includes('nobody_handles_this')));
seen['after that'] = shown(await sql`select 1 as fine`);
(async () => { await sql`select nor_this`; })();
await until(() => seen.unhandled.some((message) => message.includes('nor_this')));

// In which context the app's functions run is for postgres.js to say.
const single = postgres(url, { ...options, max: 1 });
const contexts = [];
const note = (name) => contexts.push([name, context.getStore() ?? null]);
await context.run('first', () => single`select 1`.then(() => note('then')));
await context.run('second', () => single`select 1 as one`.forEach(() => note('for each')));
await context.run('third', () => single`select 1 as one`.cursor(1, () => note('cursor')));
await context.run('fourth', () => single.begin(async (tx) => {
  note('begin');
  await tx`select 1`;
  note('in begin');
}));
seen.contexts = contexts;

await sql.end();
await Promise.all([own, nowhere, single].map((client) => client.end()));
seen.ended = await failed(sql`select 1`);
if (!isOld) seen['ended, begin'] = await failed(sql.begin(() => {}));

async function until(condition) {
  while (!condition()) await later(5);
}
process.stdout.write(JSON.stringify(seen));
