import Database from 'better-sqlite3';

// Nuxt loads this module even when DATABASE_URL belongs to another driver.
let connection;
function database() {
  if (!connection) {
    connection = new Database(process.env.DATABASE_URL);
    connection.pragma('busy_timeout = 5000');
  }
  return connection;
}

function me() {
  return database().prepare("SELECT id, name, coins FROM users WHERE id = 'u1'").get(); // READ:me
}

async function buy() {
  const user = database().prepare("SELECT coins FROM users WHERE id = 'u1'").get(); // READ:buy
  console.log('Buy has read');
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const coins = user.coins - 30;
  database().prepare("UPDATE users SET coins = ? WHERE id = 'u1'").run(coins); // WRITE:buy
  return { coins };
}

function daily() {
  return database().prepare("UPDATE users SET coins = coins + 100 WHERE id = 'u1' RETURNING coins").get(); // WRITE:daily
}

function products() {
  return database().prepare('SELECT id, name, price, stock FROM products ORDER BY id').all(); // READ:products
}

function take(id) {
  return database().prepare('UPDATE products SET stock = stock - 1 WHERE id = ? RETURNING id, stock').get(id); // WRITE:take
}

function failing(id) {
  const db = database(), cancel = new Error('Cancelled');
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
