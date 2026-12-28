import mysql from 'mysql2/promise';

const pool = globalThis.pool ??= mysql.createPool(process.env.DATABASE_URL);

async function me() {
  const [rows] = await pool.execute("SELECT id, name, coins FROM users WHERE id = 'u1'"); // READ:me
  return rows[0];
}

async function buy() {
  const [rows] = await pool.execute("SELECT coins FROM users WHERE id = 'u1'"); // READ:buy
  console.log('Buy has read');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const coins = rows[0].coins - 30;
  await pool.execute("UPDATE users SET coins = ? WHERE id = 'u1'", [coins]); // WRITE:buy
  return { coins };
}

async function daily() {
  await pool.execute("UPDATE users SET coins = coins + 100 WHERE id = 'u1'"); // WRITE:daily
  const [rows] = await pool.execute("SELECT coins FROM users WHERE id = 'u1'");
  return rows[0];
}

async function products() {
  const [rows] = await pool.execute('SELECT id, name, price, stock FROM products ORDER BY id'); // READ:products
  return rows;
}

async function take(id) {
  await pool.execute('UPDATE products SET stock = stock - 1 WHERE id = ?', [id]); // WRITE:take
  const [rows] = await pool.execute('SELECT id, stock FROM products WHERE id = ?', [id]);
  return rows[0];
}

async function failing(id) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    try {
      await connection.execute('UPDATE products SET stock = stock - 1 WHERE id = ?', [id]); // WRITE:failing
    } finally {
      await connection.rollback();
    }
  } finally {
    connection.release();
  }
  return { ok: true };
}

export default { me, buy, daily, products, take, failing };
