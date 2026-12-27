import { Pool } from 'pg';

const globals = globalThis as unknown as { pool?: Pool };

export const pool = globals.pool ?? new Pool({ connectionString: process.env.DATABASE_URL });

if (process.env.NODE_ENV !== 'production') globals.pool = pool;
