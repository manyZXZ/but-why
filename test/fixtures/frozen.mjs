// Raw SQL of Drizzle in a process whose built-in objects cannot be changed (--frozen-intrinsics).
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const { rows } = await drizzle(pool).execute(sql`select 1 as n`);
await pool.end();
process.stdout.write(JSON.stringify(rows));
