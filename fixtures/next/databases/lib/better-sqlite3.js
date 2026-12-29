import Database from 'better-sqlite3';

const db = globalThis.db ??= new Database(process.env.DATABASE_URL);
db.pragma('busy_timeout = 5000');

function me() {
  return db.prepare("SELECT id, name, coins FROM users WHERE id = 'u1'").get(); // READ:me
}

async function buy() {
  const user = db.prepare("SELECT coins FROM users WHERE id = 'u1'").get(); // READ:buy
  console.log('Buy has read');
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const coins = user.coins - 30;
  db.prepare("UPDATE users SET coins = ? WHERE id = 'u1'").run(coins); // WRITE:buy
  return { coins };
}

function daily() {
  return db.prepare("UPDATE users SET coins = coins + 100 WHERE id = 'u1' RETURNING coins").get(); // WRITE:daily
}

function products() {
  return db.prepare('SELECT id, name, price, stock FROM products ORDER BY id').all(); // READ:products
}

function take(id) {
  return db.prepare('UPDATE products SET stock = stock - 1 WHERE id = ? RETURNING id, stock').get(id); // WRITE:take
}

function failing(id) {
  const cancel = new Error('Cancelled');
  const reserve = db.transaction(() => {
    db.prepare('UPDATE products SET stock = stock - 1 WHERE id = ?').run(id); // WRITE:failing
    throw cancel;
  });
  try {
    reserve();
  } catch (error) {
    if (error !== cancel) throw error;
  }
  return { ok: true };
}

export default { me, buy, daily, products, take, failing };
