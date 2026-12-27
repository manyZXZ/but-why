// Uses `pg` in every way apps do and prints all they can see of it. The test compares a run with the tool to one without.
// It needs an empty table: things (id int primary key, name text).
import { AsyncLocalStorage } from 'node:async_hooks';
import { drizzle } from 'drizzle-orm/node-postgres';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import pg from 'pg';

const connectionString = process.env.DATABASE_URL;
const seen = { rowsAfter: {}, unhandled: [] };
process.on('unhandledRejection', (error) => seen.unhandled.push(error.message));

// The app's own context, used from the start as frameworks do: Node 22 adds a line of its own to some stacks after its first use.
const context = new AsyncLocalStorage();
context.run('start', () => {});

const pool = new pg.Pool({ connectionString, max: 3 });
const client = await pool.connect();
const INSERT = 'insert into things values ($1, $2) returning *';

const shown = (result) => (Array.isArray(result) ? result.map(shown) : result && { ...result, type: result.constructor.name });
const shownError = (error) => ({ ...error, type: error.constructor.name, message: error.message, stack: error.stack });
const failed = (promise) => promise.then(() => 'no error', shownError);
/** The app's own places in a stack. Where the app is called back, and where `pg` throws at once, a line of the tool stands between them. */
const ownPlaces = ({ stack }) => stack.match(/pg-behaviour\.mjs:\d+:\d+/g);

/** Calls `run` with a callback, and shows what the callback gets and what the call returns. */
const withCallback = (run) => new Promise((resolve) => {
  const returned = run(function callback(...given) {
    const [error, result] = given;
    resolve({ returned: typeof returned, self: this?.constructor.name, given: given.length, error: error ? shownError(error) : String(error), result: shown(result),
      made: ownPlaces(new Error('made in here')) });
  });
});

let id = 0;
/** A way to insert one row: shows what comes back, and how many rows there are after it. */
async function insert(name, run) {
  seen[name] = await run([++id, name]);
  seen.rowsAfter[name] = (await pool.query('select count(*)::int as n from things')).rows[0].n;
}

await insert('promise', async (values) => shown(await pool.query(INSERT, values)));
await insert('promise of a client', async (values) => shown(await client.query(INSERT, values)));
await insert('callback', (values) => withCallback((callback) => pool.query(INSERT, values, callback)));
await insert('callback of a client', (values) => withCallback((callback) => client.query(INSERT, values, callback)));
await insert('callback without values', ([number]) => withCallback((callback) => client.query(`insert into things values (${number}, null)`, callback)));
await insert('object', async (values) => shown(await pool.query({ text: INSERT, values })));
await insert('object and values', async (values) => shown(await client.query({ text: INSERT }, values)));
await insert('object with a callback', (values) => withCallback((callback) => client.query({ text: INSERT, values, callback })));
await insert('frozen object with a callback', (values) => withCallback((callback) => client.query(Object.freeze({ text: INSERT, values, callback }))));
await insert('one object with a callback, twice', ([number]) => new Promise((resolve) => {
  const got = [];
  const config = { text: "insert into things values ((select min(id) - 1 from things), 'twice')", callback(error, result) {
    got.push([this?.constructor.name, error ? shownError(error) : String(error), shown(result)]);
    if (got.length === 2) resolve({ got, keys: Object.keys(config), number });
  } };
  client.query(config);
  client.query(config);
}));
await insert('rows as arrays', async (values) => shown(await pool.query({ text: INSERT, values, rowMode: 'array' })));
await insert('prepared', async (values) => shown(await client.query({ name: 'one', text: INSERT, values })));
await insert('prepared again', async (values) => shown(await client.query({ name: 'one', text: INSERT, values })));
await insert('query object', (values) => new Promise((resolve) => {
  const query = new pg.Query(INSERT, values);
  const rows = [];
  const returned = client.query(query);
  query.on('row', (row) => rows.push(row)).on('end', (result) => resolve({ same: returned === query, rows, result: shown(result) }));
}));
await insert('several statements', async ([number]) => shown(await client.query(`insert into things values (${number}, 'a'); select 1 as a, 2 as a; select 3 as b`)));

const other = (values) => [1, ...values];
await insert('the same key again', () => failed(pool.query(INSERT, other(['b']))));
await insert('the same key again, client', () => failed(client.query(INSERT, other(['b']))));
await insert('the same key again, callback', () => withCallback((callback) => pool.query(INSERT, other(['b']), callback)));
await insert('too few values', () => failed(client.query(INSERT, [1])));
seen['no text'] = [null, undefined].map((config) => {
  try {
    return typeof client.query(config);
  } catch (error) {
    return [error.constructor.name, error.message, ownPlaces(error)];
  }
});

await insert('transaction', async (values) => {
  await client.query('BEGIN');
  await client.query(INSERT, values);
  const outside = (await pool.query('select count(*)::int as n from things')).rows[0].n;
  return { outside, end: shown(await client.query('COMMIT')) };
});
await insert('transaction taken back', async (values) => {
  await client.query('BEGIN');
  await client.query(INSERT, values);
  return shown(await client.query('ROLLBACK'));
});

const things = pgTable('things', { id: integer().primaryKey(), name: text() });
const db = drizzle(pool);
await insert('drizzle', ([number, name]) => db.insert(things).values({ id: number, name }).returning());
await insert('drizzle, taken back', ([number, name]) => failed(db.transaction(async (tx) => {
  await tx.insert(things).values({ id: number, name });
  tx.rollback();
})));

const { rows } = await pool.query("select n, 'row ' || n as name from generate_series(1, 10000) n");
seen['10,000 rows'] = [rows.length, rows[0], rows[9_999], rows.reduce((sum, { n }) => sum + n, 0)];

const nowhere = new pg.Pool({ connectionString: connectionString.replace(/[^/]*$/, 'nowhere') });
seen['no such database'] = await failed(nowhere.connect());
seen['no such database, query'] = await failed(nowhere.query('select 1'));
seen['no such database, callback'] = await withCallback((callback) => nowhere.connect(callback));
seen['no such database, client'] = await failed(new pg.Client(nowhere.options.connectionString).connect());
const refused = nowhere.connect();
await new Promise((resolve) => { process.once('unhandledRejection', resolve); });
seen['nobody handles the connection'] = refused instanceof Promise && refused.constructor === Promise;

// Nobody handles these two. The queries behind them end later on the same connection.
client.query('select nobody_handles_this');
await client.query('select 1').catch(() => {});
const [waiting] = [pool.query('select nor_this')];
await new Promise((resolve) => { process.once('unhandledRejection', resolve); });
seen['not handled'] = waiting instanceof Promise && waiting.constructor === Promise;

// A pool with one connection: in which context the app's callbacks run is for `pg` to say.
const single = new pg.Pool({ connectionString, max: 1 });
seen.contexts = await new Promise((resolve) => {
  const contexts = [];
  const note = (name) => contexts.push([name, context.getStore() ?? null, ownPlaces(new Error('made in here'))]);
  context.run('first', () => single.connect((error, holder, release) => {
    note('connect');
    context.run('second', () => single.query('select 1', () => {
      note('query that waited');
      context.run('third', () => single.query('select 2', () => {
        note('query inside');
        resolve(contexts);
      }));
    }));
    holder.query('select 3', () => {
      note('query of the client');
      context.run('fourth', release);
    });
  }));
});

client.release();
await single.end();
await pool.end();
seen.ended = await failed(pool.query('select 1'));
process.stdout.write(JSON.stringify(seen));
