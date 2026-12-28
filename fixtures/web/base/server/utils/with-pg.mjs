import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

async function me() {
  const { rows } = await pool.query("SELECT id, name, coins FROM users WHERE id = 'u1'"); // READ:me
  return rows[0];
}

/** Loses what somebody else wrote while it waits. */
async function buy() {
  const { rows } = await pool.query("SELECT coins FROM users WHERE id = 'u1'"); // READ:buy
  console.log('Buy has read');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const coins = rows[0].coins - 30;
  await pool.query("UPDATE users SET coins = $1 WHERE id = 'u1'", [coins]); // WRITE:buy
  return { coins };
}

async function daily() {
  const { rows } = await pool.query("UPDATE users SET coins = coins + 100 WHERE id = 'u1' RETURNING coins"); // WRITE:daily
  return rows[0];
}

async function products() {
  const { rows } = await pool.query('SELECT id, name, price, stock FROM products ORDER BY id'); // READ:products
  return rows;
}

async function take(id) {
  const { rows } = await pool.query('UPDATE products SET stock = stock - 1 WHERE id = $1 RETURNING id, stock', [id]); // WRITE:take
  return rows[0];
}

/** Says that it went well, but its transaction was rolled back. */
async function failing(id) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE products SET stock = stock - 1 WHERE id = $1', [id]); // WRITE:failing
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
  return { ok: true };
}

export default { me, buy, daily, products, take, failing };
