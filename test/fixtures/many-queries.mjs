// 1,000 queries, one after the other. Prints the milliseconds they took.
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const ask = (n) => pool.query('select $1::int as id, $2::text as name, now() as at', [n, `name ${n}`]);
for (let n = 0; n < 200; n++) await ask(n);
const start = performance.now();
for (let n = 0; n < 1_000; n++) await ask(n);
const ms = performance.now() - start;
await pool.end();
process.stdout.write(JSON.stringify(ms));
process.stdin.resume();                                      // stays until the test has all events: a process that ends leaves out the oldest reads that still wait
