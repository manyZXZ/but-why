// A shop with the mistakes that the tool explains. LIBRARY: 'callbacks' for mysql2, 'promises' for mysql2/promise, or 'drizzle'. "// <library> <name>" marks a line.
import http from 'node:http';
import { eq } from 'drizzle-orm';
import { boolean, datetime, int, mysqlTable, varchar } from 'drizzle-orm/mysql-core';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2';
import mysqlPromise from 'mysql2/promise';

const { MYSQL_URL: uri, LIBRARY, PORT } = process.env, pool = mysqlPromise.createPool({ uri, connectionLimit: 3 }), old = mysql.createPool({ uri, connectionLimit: 3 });
const users = mysqlTable('users', { id: int().primaryKey(), email: varchar({ length: 40 }), coins: int().notNull(), vip: boolean().notNull(), joined: datetime({ mode: 'string' }).notNull() });
const items = mysqlTable('items', { id: varchar({ length: 36 }).primaryKey(), left: int().notNull() });
const orders = mysqlTable('orders', { id: int().primaryKey().autoincrement(), item: varchar({ length: 20 }).notNull() });
const db = drizzle(pool, { schema: { users }, mode: 'default' });

const answer = (resolve, reject) => (error, result) => (error ? reject(error) : resolve(result));
const callbacks = {
  me: async () => (await new Promise((...done) => { old.query('select id, email, coins, vip, joined from users where id = ?', [1], answer(...done)); }))[0], // callbacks me
  coins: async () => (await new Promise((...done) => { old.query('select coins from users where id = ?', [1], answer(...done)); }))[0].coins, // callbacks coins
  set: (coins) => new Promise((...done) => { old.query('update users set ? where id = ?', [{ coins }, 1], answer(...done)); }), // callbacks set
  add: (n) => new Promise((...done) => { old.execute('update users set coins = coins + ? where id = ?', [n, 1], answer(...done)); }), // callbacks add
  setNobody: () => new Promise((...done) => { old.query('update users set coins = 5 where id = ?', [404], answer(...done)); }), // callbacks setNobody
  email: () => new Promise((...done) => { old.query('update users set email = ? where id = ?', ['bob@x.y', 1], answer(...done)); }), // callbacks email
  item: async (id) => (await new Promise((...done) => { old.query('select * from items where id = ?', id, answer(...done)); }))[0], // callbacks item
  more: (id) => new Promise((...done) => { old.query({ sql: 'update items set `left` = 2 where id = ?', values: [id] }, answer(...done)); }), // callbacks more
  order: (item) => new Promise((...done) => { old.query('insert into orders set ?', { item }, answer(...done)); }).then(({ insertId }) => insertId), // callbacks order
  orders: () => new Promise((...done) => { old.query('select * from orders order by id desc', answer(...done)); }), // callbacks orders
  back: () => new Promise((...done) => {
    old.getConnection((error, connection) => {
      if (error) return done[1](error);
      connection.beginTransaction(() => connection.query("update users set coins = 1 where id = 1", () => connection.rollback(() => { // callbacks back
        connection.release();
        done[0]();
      })));
    });
  }),
};
const promises = {
  me: async () => (await pool.query('select id, email, coins, vip, joined from users where id = ?', [1]))[0][0], // promises me
  coins: async () => (await pool.execute('select coins from users where id = ?', [1]))[0][0].coins, // promises coins
  set: (coins) => pool.execute('update users set coins = ? where id = ?', [coins, 1]), // promises set
  add: (n) => pool.query('update users set coins = coins + ? where id = ?', [n, 1]), // promises add
  setNobody: () => pool.query('update users set coins = ? where id = ?', [5, 404]), // promises setNobody
  email: () => pool.query('update users set email = ? where id = ?', ['bob@x.y', 1]), // promises email
  item: async (id) => (await pool.query('select * from items where id = ?', [id]))[0][0], // promises item
  more: (id) => pool.execute({ sql: 'update items set `left` = 2 where id = ?', values: [id] }), // promises more
  order: async (item) => (await pool.query('insert into orders (item) values (?)', [item]))[0].insertId, // promises order
  orders: async () => (await pool.query('select * from orders order by id desc'))[0], // promises orders
  back: async () => {
    const connection = await pool.getConnection();
    await connection.beginTransaction();
    await connection.query("update users set coins = 1 where id = 1"); // promises back
    await connection.rollback();
    connection.release();
  },
};
const withDrizzle = {
  me: async () => (await db.select().from(users).where(eq(users.id, 1)))[0], // drizzle me
  coins: async () => (await db.select({ coins: users.coins }).from(users).where(eq(users.id, 1)))[0].coins, // drizzle coins
  set: async (coins) => { await db.update(users).set({ coins }).where(eq(users.id, 1)); }, // drizzle set
  found: () => db.query.users.findFirst({ where: eq(users.id, 1) }), // drizzle found
  vip: async () => { await db.update(users).set({ vip: true }).where(eq(users.id, 1)); }, // drizzle vip
  add: (n) => pool.query('update users set coins = coins + ? where id = ?', [n, 1]), // drizzle add
  setNobody: async () => { await db.update(users).set({ coins: 5 }).where(eq(users.id, 404)); }, // drizzle setNobody
  email: async () => { await db.update(users).set({ email: 'bob@x.y' }).where(eq(users.id, 1)); }, // drizzle email
  item: async (id) => (await db.select().from(items).where(eq(items.id, id)))[0], // drizzle item
  more: (id) => db.update(items).set({ left: 2 }).where(eq(items.id, id)).execute(), // drizzle more
  order: async (item) => (await db.insert(orders).values({ item }).$returningId())[0].id, // drizzle order
  orders: () => db.select().from(orders), // drizzle orders
  back: () => db.transaction(async (tx) => {
    await tx.update(users).set({ coins: 1 }).where(eq(users.id, 1)); // drizzle back
    tx.rollback();
  }).catch(() => {}),
};
const read = Promise.withResolvers(), paid = Promise.withResolvers();
const use = { callbacks, promises, drizzle: withDrizzle }[LIBRARY];

const routes = {
  'GET /me': () => use.me(),
  'GET /found': () => use.found(),
  'POST /vip': () => use.vip(),
  'GET /orders': async () => (await use.orders()).at(-1),
  'POST /daily': async () => { await use.add(100); },
  'POST /buy': async () => {
    const coins = await use.coins();
    read.resolve();
    await paid.promise;
    await use.set(coins - 30);
  },
  'GET /has-read': () => read.promise,
  'POST /paid': () => paid.resolve(),
  'POST /order': () => use.order('a cap'),
  'GET /item': (id) => use.item(id),
  'POST /item': async (id) => { await use.more(id); },
  'POST /nobody': async () => { await use.setNobody(); },
  'POST /email': async () => { await use.email(); },
  'POST /taken': async () => { await use.email().catch(() => {}); },
  'POST /debt': async () => { await use.set(-5).catch(() => {}); },
  'POST /back': () => use.back(),
  'POST /joined': async () => { await pool.query("update users set joined = '2026-12-28 09:00:00' where id = 1"); },
};

http.createServer(async (request, response) => {
  try {
    const [path, id] = request.url.split('?');
    response.end(JSON.stringify(await routes[`${request.method} ${path}`](id) ?? null));
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
}).listen(Number(PORT), 'localhost');
