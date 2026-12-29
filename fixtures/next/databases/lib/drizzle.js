import { eq, sql } from 'drizzle-orm';
import { int, mysqlTable, varchar } from 'drizzle-orm/mysql-core';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';

const pool = globalThis.pool ??= mysql.createPool(process.env.DATABASE_URL);
const db = drizzle(pool);
const users = mysqlTable('users', { id: varchar({ length: 20 }).primaryKey(), name: varchar({ length: 80 }), coins: int() });
const items = mysqlTable('products', { id: int().primaryKey(), name: varchar({ length: 80 }), price: int(), stock: int() });

async function me() {
  const [user] = await db.select().from(users).where(eq(users.id, 'u1')); // READ:me
  return user;
}

async function buy() {
  const [user] = await db.select({ coins: users.coins }).from(users).where(eq(users.id, 'u1')); // READ:buy
  console.log('Buy has read');
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const coins = user.coins - 30;
  await db.update(users).set({ coins }).where(eq(users.id, 'u1')); // WRITE:buy
  return { coins };
}

async function daily() {
  await db.update(users).set({ coins: sql`${users.coins} + 100` }).where(eq(users.id, 'u1')); // WRITE:daily
  const [user] = await db.select({ coins: users.coins }).from(users).where(eq(users.id, 'u1'));
  return user;
}

function products() {
  return db.select().from(items).orderBy(items.id); // READ:products
}

async function take(id) {
  await db.update(items).set({ stock: sql`${items.stock} - 1` }).where(eq(items.id, id)); // WRITE:take
  const [row] = await db.select({ id: items.id, stock: items.stock }).from(items).where(eq(items.id, id));
  return row;
}

async function failing(id) {
  const cancel = new Error('Cancelled');
  try {
    await db.transaction(async (tx) => {
      await tx.update(items).set({ stock: sql`${items.stock} - 1` }).where(eq(items.id, id)); // WRITE:failing
      throw cancel;
    });
  } catch (error) {
    if (error !== cancel) throw error;
  }
  return { ok: true };
}

export default { me, buy, daily, products, take, failing };
