import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await pool.query('update users set coins = coins where id = $1', ['u1']);
await pool.end();
const end = performance.now();
process.on('exit', () => console.log(performance.now() - end));
