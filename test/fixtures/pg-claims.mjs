// Says whose each query is, the way the Prisma part does it. Prints how often it was asked, the first line it was given,
// and what is known of the pool's database before and after its first query.
import pg from 'pg';
import { claimQueries, dbOfPool } from '../../dist/preload/pg.js';

const asked = [];
claimQueries((text, values, frames) => {
  asked.push([text, values, frames[0].file === import.meta.url ? frames[0].line : frames[0].file]);
  if (text.includes('hidden') || /^(?:begin|commit)$/i.test(text)) return 'hidden';
  return text.includes('claimed') ? { call: { requestId: 'theirs', site: { file: 'their.ts', line: 7 } }, db: 'their database' } : null;
});

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const client = await pool.connect();
await client.query('begin');
await client.query('select 1 as hidden');
await client.query('select $1::int as claimed', [5]);
await client.query('commit');
client.release();
const pools = [dbOfPool(pool)];
await pool.query('select 2 as own');
pools.push(dbOfPool(pool));
await pool.end();
process.stdout.write(JSON.stringify({ asked, pools }));
