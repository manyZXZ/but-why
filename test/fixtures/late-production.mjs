// Becomes production after its start, as `next start` does.
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await pool.query('select 1 as before');
process.env.NODE_ENV = 'production';
const lines = [];
const { write } = process.stderr;
process.stderr.write = (text) => lines.push(text);
const { rows } = await pool.query('select 2 as after');
await pool.query('select 3 as later');
process.stderr.write = write;
await pool.end();
process.stdout.write(JSON.stringify({ rows, lines }));
