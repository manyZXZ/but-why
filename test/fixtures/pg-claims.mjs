// Says whose each query is, the way the Prisma part does it. Prints how often it was asked, the first line it was given,
// and what is known of a pool's database: at first, after a connection that the app asked for, after a query alone.
import pg from 'pg';
import { claimQueries, dbOfPool } from '../../dist/preload/pg.js';

const asked = [];
claimQueries((text, values, frames) => {
  asked.push([text, values, frames[0].file === import.meta.url ? frames[0].line : frames[0].file]);
  if (text.includes('hidden') || /^(?:begin|commit)$/i.test(text)) return 'hidden';
  return text.includes('claimed') ? { call: { requestId: 'theirs', site: { file: 'their.ts', line: 7 } }, db: 'their database' } : null;
});

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const pools = [dbOfPool(pool)];
const client = await pool.connect();
pools.push(dbOfPool(pool));
await client.query('begin');
await client.query('select 1 as hidden');
await client.query('select $1::int as claimed', [5]);
await client.query('commit');
client.release();
await pool.end();
const second = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await second.query('select 2 as own');
pools.push(dbOfPool(second));
await second.end();
/** A query of the pool that this client changes is still the same one, and nobody is asked again. It has the values that are sent. */
class Signed extends pg.Client {
  query(text, values, ...rest) {
    return super.query(text.includes('plain') ? text : `${text} /* signed */`, values?.map((value) => value * 10), ...rest);
  }
}
const signed = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, Client: Signed });
await signed.query('select $1::int as claimed', [6]);
await signed.query('select 3 as hidden');
await signed.query('select $1::int as plain', [7]);
await signed.end();
process.stdout.write(JSON.stringify({ asked, pools }));
