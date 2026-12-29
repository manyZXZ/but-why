// A server with one path for each thing that `pg.test.mjs` looks at. "// <name>" marks the line of a query.
// It needs an empty table: notes (id int primary key, name text).
import http from 'node:http';
import { drizzle } from 'drizzle-orm/node-postgres';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import pg from 'pg';

const connectionString = process.env.DATABASE_URL;
const pool = new pg.Pool({ connectionString, max: 2 });
const single = new pg.Pool({ connectionString, max: 1 });
for (const each of [pool, single]) each.on('error', () => {});
single.on('connect', (client) => { client.query("set application_name = 'listener'"); }); // listener

/** Pools whose one connection is opened by the first request, in one of two ways. */
const notes = pgTable('notes', { id: integer().primaryKey(), name: text() });
const opened = Object.fromEntries(['drizzle', 'pg'].map((by) => {
  const own = new pg.Pool({ connectionString, max: 1, idleTimeoutMillis: 0 });
  own.on('error', () => {});
  own.on('connect', (client) => { client.query("set application_name = 'opened'"); }); // opened
  return [by, own];
}));

/** Sends a statement of its own before each query, as apps with row level security do. */
class TenantClient extends pg.Client {
  query(...args) {
    super.query("select set_config('app.tenant', '1', false) as name").catch(() => {});
    return super.query(...args);
  }
}
const tenants = new pg.Pool({ connectionString, max: 1, Client: TenantClient });
tenants.on('error', () => {});

async function inTransaction(end, work) {
  const client = await pool.connect();
  let error;
  try {
    await client.query('BEGIN');
    await work(client);
    return (await client.query(end)).command;
  } catch (reason) {
    error = reason;
    throw reason;
  } finally {
    client.release(error);
  }
}

/** `one` waits for the only connection, and asks for more from inside its callback. */
const nested = (id) => new Promise((resolve, reject) => {
  single.query('select $1::text as outer', [id], (error) => { // outer
    if (error) return reject(error);
    single.query('select $1::text as inner', [id], (problem, result) => { // inner
      if (problem) return reject(problem);
      resolve(result.rows[0].inner);
    });
  });
});

/** Every way to change the search path of a connection. After each of them the app asks Postgres what it is now. */
const PATH = "select current_setting('search_path') as path";
const pathChanges = [
  ['select 1'], [`set local search_path to a; ${PATH}`], ["select set_config('search_path', 'a', true)"], ['set search_path to a; select nope'],
  ['begin; set search_path to a; commit; select nope'], ['reset search_path'],
  ["set schema 'a'"], ['reset all'], ['/* why */ SET "search_path" = a, "b" -- so'], ['discard all'],
  ['select set_config($1, $2, $3)', ['SEARCH_PATH', 'a, b', false]], ['set session search_path to default'],
  [`set search_path to a; ${PATH}`], [`set search_path to default; set time zone 'UTC'`],
  ['begin'], ['set search_path to a'], ['rollback'],
  ['begin'], ['set local search_path to a'], ['savepoint s'], ['reset search_path'], ['rollback to s'], ['commit'],
  ['begin'], ["select set_config('search_path', $1, true), set_config('app.tenant', '1', false)", ['a']], ['commit and chain'], ['set local search_path to a'], ['end'],
  ['begin'], ['set local search_path to a'], ['set search_path to b'], ['commit'], ['set search_path to nowhere; begin'], ['reset search_path'], ['rollback'], ['reset search_path'],
  ["select set_config('search_path', coalesce(current_setting('app.none', true), 'a'), false)"], ['reset search_path'],
  ['begin'], ["select set_config('search_path', quote_ident(concat('a', 'b')), true)"], ['commit'],
  ['begin'], ['set search_path to a; savepoint s; select nope'], ['rollback to s'], ['commit'], ['reset search_path'],
  // Two savepoints of one name: the newest that is left counts.
  ['begin'], ['set local search_path to a'], ['savepoint s'], ['reset search_path'], ['savepoint s'], ['release savepoint s'], ['rollback to s'], ['commit'],
  ['begin'], ['set local search_path to a'], ['savepoint s'], ['reset search_path'], ['savepoint t'], ['savepoint S'], ['release T'], ['rollback to s'], ['commit'],
  ['begin'], ['set local search_path to a'], ['savepoint s'], ['reset search_path'], ['savepoint t'], ['savepoint s'], ['rollback to t'], ['rollback to s'], ['commit'],
  // One of them, or the only one, comes from a text that has failed.
  ['begin'], ['savepoint s'], ['set search_path to a; savepoint s; select nope'], ['rollback to s'], ['reset search_path'], ['rollback to s'], ['commit'], ['reset search_path'],
  ['begin'], ['set search_path to a; savepoint t; select nope'], ['rollback to t'], ['reset search_path'], ['rollback to t'], ['commit'], ['reset search_path'],
  ['begin'], ['savepoint s'], ['set search_path to a'], ['savepoint s; select nope'], ['rollback to s'], ['commit'], ['reset search_path'],
  ['begin'], ['savepoint s; select nope'], ['rollback to s'], ['commit'],
  ['begin'], ['set local search_path to a'], ['savepoint s; select nope'], ['rollback to s'], ['commit'],
  ["select set_config('app.tenant', 'search_path', false)"], ["set app.tenant to 'search_path'"], [`begin; set local search_path to a; ${PATH}; commit`],
];

const routes = {
  '/search-path': async () => {
    const client = await pool.connect();
    for (const [i, [text, values]] of pathChanges.entries()) {
      await client.query(text, values).catch(() => {});
      await client.query(`${PATH} -- ${i}, after ${text}`).catch(() => {});       // refused in a transaction that has failed
    }
    client.release();
  },
  '/path-of-its-own': async () => {
    const client = new pg.Client({ connectionString, options: '-c search_path=a' });
    await client.connect();
    await client.query(PATH);
    await client.query('set search_path to b');
    await client.query('reset search_path');
    await client.query(PATH);
    await client.end();
  },
  '/commit': () => inTransaction('COMMIT', (client) => client.query("insert into notes values (1, 'one') on conflict do nothing")),
  '/rollback': () => inTransaction('ROLLBACK', (client) => client.query("insert into notes values (2, 'two')")),
  '/failed-commit': () => inTransaction('COMMIT', (client) => client.query('select nope').catch(() => {})),
  '/savepoints': () => inTransaction('end;', async (client) => {
    for (const text of ['SAVEPOINT "My ""Point"', 'savepoint Mixed;', '/* a note */ ROLLBACK WORK TO SAVEPOINT "My ""Point"', 'SAVEPOINT MIXED',
      'rollback transaction to mixed;', 'RELEASE SAVEPOINT mixed']) await client.query(text);
  }),
  '/chain': () => inTransaction('COMMIT', async (client) => {
    await client.query('select 1 as before');
    await client.query('COMMIT AND CHAIN');
    await client.query('select 1 as after');
  }),
  '/lost': async () => {
    const client = new pg.Client(connectionString);
    client.on('error', () => {});
    await client.connect();
    const { rows: [{ pid }] } = await client.query('select pg_backend_pid() as pid');
    await client.query("start transaction; insert into notes values (3, 'three')");
    const gone = new Promise((resolve) => { client.once('end', resolve); });
    await pool.query('select pg_terminate_backend($1)', [pid]);
    await gone;
  },
  '/several': async () => {
    const client = await pool.connect();
    await client.query("begin; insert into notes values (4, 'a;b') on conflict do nothing; commit; select 1 as a; select 2 as b, 3 as c");
    client.release();
  },
  '/many': async () => (await pool.query('select n from generate_series(1, 10000) n')).rows.length,
  '/long': async () => (await pool.query("select 1 as id, repeat('x', 5000) as text, repeat('y', 2000) as short")).rows[0].text.length,
  '/secrets': async () => {
    await pool.query('insert into safes (id, recovery_codes, backup_codes, tags) values ($1, $2, $3, $4)', [2, ['WRIT-1111'], JSON.stringify(['WRIT-2222']), ['sent']]);
    return (await pool.query('select * from safes order by id')).rows[0];
  },
  '/at-once': () => Promise.all(Array.from({ length: 50 }, (_, n) => pool.query('select $1::int as n', [n]))).then((results) => results.length),
  '/nested': (id) => nested(id),
  '/open': async (by) => {
    if (by === 'drizzle') await drizzle(opened.drizzle).select().from(notes);
    else await opened.pg.query('select 1 as first');
  },
  // The events of a connection come from its socket, which belongs to the request that opened it.
  '/events': async (by) => {
    const client = await opened[by].connect();
    await new Promise((resolve, reject) => {
      client.query(new pg.Query('select 1 as n')).on('error', reject).on('end', () => {
        client.query('select 1 as after_end').then(resolve, reject); // after the end
      });
    });
    const told = new Promise((resolve, reject) => {
      client.once('notification', () => {
        client.query('select 1 as when_told').then(resolve, reject); // when told
      });
    });
    await client.query('listen news');
    await pool.query('notify news');
    await told;
    client.release();
  },
  '/tenant': async () => {
    const insert = () => tenants.query("insert into notes values (10, 'ten') returning name"); // insert
    await insert();
    return insert().catch(({ code }) => code);
  },
  '/promise': async (id) => (await single.query('select $1::text as id', [id])).rows[0].id, // promise
  '/types': async () => (await pool.query(`select 1::int2 as small, 2.50::numeric as amount, 9007199254740993::int8 as big, true as yes, null::int as nothing,
    'NaN'::float8 as nan, '2026-12-27 09:00:00+00'::timestamptz as moment, '{"a":1}'::jsonb as json, array[1,2] as list, '\\x01'::bytea as bytes, interval '1 day' as span`)).rowCount,
  '/params': async () => (await pool.query('select $1::timestamptz, $2::int8, $3::jsonb, $4::int[], $5::bytea, $6::text, $7::numeric, $8::text, $9::float8',
    [new Date(Date.UTC(2026, 11, 27, 9)), 2n ** 60n, { a: 1 }, [1, 2], Buffer.from('a'), undefined, { toFixed: () => '2.50', toPostgres: () => '2.50' }, 'x'.repeat(2_001), Infinity])).rowCount,
  '/same-names': async () => (await pool.query("select 1 as id, 'a' as name, 2 as id")).rows,
  '/same-names-in-order': async () => (await pool.query({ text: "select 1 as id, 'a' as name, 2 as id", rowMode: 'array' })).rows,
  '/failing-value': async () => (await pool.query('select $1::text as value', [{
    get toFixed() { throw new Error('not for you'); },
    toPostgres: () => 'fine',
  }])).rows[0].value,
};

http.createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://localhost');
  try {
    const answer = await routes[pathname](searchParams.get('id'));
    response.end(JSON.stringify(answer ?? null));
  } catch (error) {
    response.writeHead(500).end(String(error?.stack));
  }
}).listen(Number(process.env.PORT), 'localhost');
