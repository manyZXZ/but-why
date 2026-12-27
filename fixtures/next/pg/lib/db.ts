import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// As the docs of `pg` recommend it: every query of the app goes through this line.
export const query = <Row extends object>(text: string, params?: unknown[]) => pool.query<Row>(text, params);
