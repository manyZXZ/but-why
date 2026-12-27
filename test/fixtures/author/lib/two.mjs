import pg from 'pg';

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

export async function many(text, params) {
  const { rows } = await pool.query(text, params);
  return rows;
}

/** For example: run('update players set coins = coins + 100 where id = $1', [1]) */
export async function run(text, params) {
  // 'update players set coins = $2 where id = $1'
  const { rowCount } = await pool.query(text, params);
  return rowCount;
}
