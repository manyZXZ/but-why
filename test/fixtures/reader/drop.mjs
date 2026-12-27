// What a test suite does: it uses a database, closes its own connection and drops the database. Postgres waits 5 seconds
// for connections of others and then refuses. Goes on after the first query when its input ends. Prints how long `drop` took.
import { once } from 'node:events';
import pg from 'pg';

const { DATABASE_URL, ADMIN_URL } = process.env;
const admin = new pg.Client(ADMIN_URL);
await admin.connect();
const pool = new pg.Pool({ connectionString: DATABASE_URL });
await pool.query('select coins from users');
await once(process.stdin.resume(), 'end');
await pool.end();
const begin = performance.now();
await admin.query(`drop database "${new URL(DATABASE_URL).pathname.slice(1)}"`);
console.log(performance.now() - begin);
await admin.end();
