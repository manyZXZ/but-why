// What a test suite does: it uses a database, closes its own connection and drops the database. Prints how long `drop` had to wait for others.
import pg from 'pg';

const { DATABASE_URL, ADMIN_URL } = process.env;
const name = new URL(DATABASE_URL).pathname.slice(1);
const admin = new pg.Client(ADMIN_URL);
await admin.connect();
const pool = new pg.Pool({ connectionString: DATABASE_URL });
await pool.query('select coins from users');
await new Promise((resolve) => setTimeout(resolve, Number(process.env.WORK)));
await pool.end();
const begin = performance.now();
while ((await admin.query('select from pg_stat_activity where datname = $1', [name])).rowCount) await new Promise((resolve) => setTimeout(resolve, 20));
console.log(performance.now() - begin);
await admin.query(`drop database "${name}"`);
await admin.end();
