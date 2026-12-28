import postgres from 'postgres';

const sql = globalThis.sql ??= postgres(process.env.DATABASE_URL);

async function me() {
  const [user] = await sql`SELECT id, name, coins FROM users WHERE id = 'u1'`; // READ:me
  return user;
}

async function buy() {
  const [user] = await sql`SELECT coins FROM users WHERE id = 'u1'`; // READ:buy
  console.log('Buy has read');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const coins = user.coins - 30;
  await sql`UPDATE users SET coins = ${coins} WHERE id = 'u1'`; // WRITE:buy
  return { coins };
}

async function daily() {
  const [user] = await sql`UPDATE users SET coins = coins + 100 WHERE id = 'u1' RETURNING coins`; // WRITE:daily
  return user;
}

function products() {
  return sql`SELECT id, name, price, stock FROM products ORDER BY id`; // READ:products
}

async function take(id) {
  const [product] = await sql`UPDATE products SET stock = stock - 1 WHERE id = ${id} RETURNING id, stock`; // WRITE:take
  return product;
}

async function failing(id) {
  const cancel = new Error('Cancelled');
  try {
    await sql.begin(async (tx) => {
      await tx`UPDATE products SET stock = stock - 1 WHERE id = ${id}`; // WRITE:failing
      throw cancel;
    });
  } catch (error) {
    if (error !== cancel) throw error;
  }
  return { ok: true };
}

export default { me, buy, daily, products, take, failing };
