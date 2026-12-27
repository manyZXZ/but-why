// A server with one path for each thing that `pg.test.mjs` looks at. "// <name>" marks the line of a query.
// It needs an empty table: notes (id int primary key, name text).
import http from 'node:http';
import pg from 'pg';

const connectionString = process.env.DATABASE_URL;
const pool = new pg.Pool({ connectionString, max: 2 });
const single = new pg.Pool({ connectionString, max: 1 });
for (const each of [pool, single]) each.on('error', () => {});
single.on('connect', (client) => { client.query("set application_name = 'listener'"); }); // listener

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

const routes = {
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
  '/at-once': () => Promise.all(Array.from({ length: 50 }, (_, n) => pool.query('select $1::int as n', [n]))).then((results) => results.length),
  '/nested': (id) => nested(id),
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
