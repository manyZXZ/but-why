// The usual ways to send every query of an app through one line.
import pg from 'pg';

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });

/** As the docs of `pg` recommend it. */
export const query = (text, params) => pool.query(text, params);

/** With a log. */
export async function timed(text, params) {
  const start = Date.now();
  const result = await pool.query(text, params);
  if (Date.now() - start > 5_000) console.log('slow', text);
  return result;
}

/** With a client of its own: the query runs only after an `await`. */
export async function own(text, params) {
  const client = await pool.connect();
  try {
    return await client.query(text, params);
  } finally {
    client.release();
  }
}

/** A tagged template. */
export const sql = async (parts, ...values) => (await pool.query(parts.reduce((text, part, i) => `${text}$${i}${part}`), values)).rows;

/** On top of another helper. */
export async function one(text, params) {
  const { rows } = await query(text, params);
  return rows[0];
}
