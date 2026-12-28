// An API on Drizzle with mysql2. "// <name>" marks the line that a query belongs to.
import http from 'node:http';
import { setTimeout } from 'node:timers/promises';
import { eq, inArray, relations, sql } from 'drizzle-orm';
import { alias, boolean, customType, date, datetime, decimal, int, json, mysqlEnum, mysqlTable, serial, timestamp, varchar } from 'drizzle-orm/mysql-core';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2';
import mysqlPromise from 'mysql2/promise';

const secret = customType({ dataType: () => 'varchar(20)', toDriver: (value) => `<${value}>`, fromDriver: (value) => value.slice(1, -1) });
const users = mysqlTable('users', {
  id: varchar('user_id', { length: 20 }).primaryKey(),
  coins: int('coin_balance').notNull(),
  isAdmin: boolean().default(false),
  role: mysqlEnum(['member', 'admin']).default('member'),
  joinedAt: datetime({ fsp: 3 }),
  seenAt: timestamp({ fsp: 3 }),
  bornOn: date(),
  settings: json(),
  code: secret(),
});
const orders = mysqlTable('orders', { id: serial().primaryKey(), userId: varchar({ length: 20 }).notNull(), total: decimal({ precision: 10, scale: 2 }).notNull(), isPaid: boolean().notNull().default(false) });
const usersRelations = relations(users, ({ many }) => ({ orders: many(orders) }));
const ordersRelations = relations(orders, ({ one }) => ({ customer: one(users, { fields: [orders.userId], references: [users.id] }) }));
const schema = { users, orders, usersRelations, ordersRelations };

const uri = process.env.MYSQL_URL;
const pool = mysqlPromise.createPool({ uri, connectionLimit: 4 }), settings = { schema, casing: 'snake_case', mode: 'default' };
const db = drizzle(pool, settings), withCallbacks = drizzle(mysql.createPool({ uri, connectionLimit: 1 }), settings);
// A client of the app that signs what it sends.
const signs = drizzle({ query: (options, params) => pool.query({ ...options, sql: `${options.sql} /* own */` }, params) }, settings);
const everyone = db.select({ id: users.id }).from(users).limit(3); // shared
const byId = db.select({ who: users.id, balance: users.coins }).from(users).where(eq(users.id, sql.placeholder('id'))).prepare(); // prepared

const seen = (error) => ({ type: error.constructor.name, message: error.message, code: error.code, stack: error.stack.replaceAll('\\', '/').replaceAll(/file:\/\/\S*?\/(?=test\/|node_modules\/)/g, ''),
  cause: error.cause && seen(error.cause) });
const failed = async (step) => {
  try {
    return { result: await step() };
  } catch (error) {
    return seen(error);
  }
};

export const routes = {
  awaited: async (id) => {
    await setTimeout(1);
    const [row] = await db.select().from(users).where(eq(users.id, id)); // awaited
    return row;
  },
  returned: (id) => db.select({ id: users.id }).from(users).where(eq(users.id, id)), // returned
  atOnce: (id) => db.select({ coins: users.coins }).from(users).where(eq(users.id, id)).execute(), // atOnce
  shared: () => everyone,
  prepared: (id) => byId.execute({ id }),
  callbacks: (id) => withCallbacks.select({ id: users.id }).from(users).where(eq(users.id, id)), // callbacks
  signed: (id) => signs.select({ who: users.id }).from(users).where(eq(users.id, id)), // signed
  streamed: async (id) => {
    const rows = [];
    for await (const row of db.select({ who: users.id }).from(users).where(eq(users.id, id)).iterator()) rows.push(row); // streamed
    return rows;
  },
  updated: async (id) => {
    await db.update(users).set({ role: 'admin' }).where(eq(users.id, id)); // updated
    return null;
  },
  inserted: (id) => db.insert(orders).values({ userId: `new ${id}`, total: '1.50' }).$returningId(), // inserted
  deleted: async (id) => (await db.delete(orders).where(eq(orders.userId, `none ${id}`)))[0].affectedRows, // deleted
  raw: async (id) => (await db.execute(sql`select user_id as id from users where user_id = ${id}`))[0], // raw
  relational: (id) => db.query.users.findFirst({ where: eq(users.id, id), with: { orders: { with: { customer: { columns: { coins: true } } } } } }), // relational
  extras: (id) => db.query.users.findMany({ where: eq(users.id, id), columns: { id: true, isAdmin: true }, extras: { twice: sql`2 * ${users.coins}`.as('twice') } }).execute(), // extras
  joined: (id) => db.select({ admin: users.isAdmin, at: users.seenAt, other: alias(users, 'x').code, paid: orders.isPaid }).from(users).innerJoin(alias(users, 'x'), eq(alias(users, 'x').id, users.id))
    .leftJoin(orders, eq(orders.userId, users.id)).where(eq(users.id, id)),
  transaction: (id) => db.transaction(async (tx) => {
    await tx.update(users).set({ isAdmin: true }).where(eq(users.id, id)); // inside
    await tx.transaction(async (inner) => {
      await inner.update(users).set({ coins: 0 }).where(eq(users.id, id));
      inner.rollback();
    }).catch(() => {});
    return tx.query.users.findFirst({ where: eq(users.id, id), columns: { coins: true } });
  }),
  settled: async () => {
    const { id } = await db.transaction(async (tx) => {
      const [added] = await tx.insert(orders).values({ userId: 'settled', total: '2' }).$returningId();
      return added;
    }, { isolationLevel: 'read committed', accessMode: 'read write' });
    return typeof id;
  },
  other: () => db.transaction(async (tx) => {
    await tx.execute(sql`use other`);
    try {
      return await tx.query.users.findMany({ columns: { id: true } });
    } finally {
      await tx.execute(sql`use shop`);
    }
  }),
  // A query that cannot be built leaves nothing behind for the one that comes next.
  leftOver: async (id) => {
    try {
      await db.insert(users).values({ id, coins: 1, joinedAt: 'no date' }); // bad
    } catch {}
    return (await db.execute(sql`select ${id} as id`))[0]; // leftOver
  },
  errors: async () => [
    await failed(() => db.insert(users).values({ id: 'u1', coins: 1 }).execute()),
    await failed(async () => { await db.insert(users).values({ id: 'u1', coins: 1 }); }), // broken
    await failed(async () => { await db.select({ nothing: sql`missing` }).from(users); }), // unknown
    await failed(() => db.query.users.findMany({ where: sql`missing = 1` })),
    await failed(() => db.execute(sql`insert into missing values (1)`)),
    await failed(() => db.select({ id: users.id }).from(orders)),
    await failed(() => db.transaction(() => { throw new Error('mine'); })),
    await failed(() => db.transaction((tx) => tx.insert(users).values({ id: 'u1', coins: 1 }))),
  ],
  shapes: async () => {
    const query = db.select().from(users), prepared = query.prepare(), relational = db.query.users.findMany();
    const own = db.select({ id: users.id }).from(users).where(eq(users.id, 'u1')), { prepare } = own;
    own.prepare = function (...args) { return prepare.apply(this, args); };
    return [Object.keys(query).sort(), Object.getOwnPropertyNames(prepared).sort(), prepared.client === pool, Object.keys(db.session).sort(), Object.keys(relational), query.toSQL(), relational.toSQL(), await own,
      await db.$count(users), await db.select().from(users).where(inArray(users.id, ['u1', 'u2'])).orderBy(users.id).then((rows) => rows.length)];
  },
};

if (process.env.PORT) {
  http.createServer(async (request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'http://localhost'), route = routes[pathname.slice(1)];
    try {
      if (!route) return response.writeHead(404).end();
      response.end(JSON.stringify(await route(searchParams.get('id') ?? 'u3') ?? null));
    } catch (error) {
      response.writeHead(500).end(`${error.stack}\n${error.cause?.stack}`);
    }
  }).listen(Number(process.env.PORT), 'localhost');
} else {
  const results = {}, unhandled = [];
  for (const [name, route] of Object.entries(routes)) results[name] = await route('u3') ?? null;
  // Nobody listens to these two: Node must still say so.
  process.on('unhandledRejection', (error) => unhandled.push(error.message));
  void db.insert(users).values({ id: 'u1', coins: 1 }).execute();
  void db.query.users.findMany({ where: sql`missing = 1` }).execute();
  while (unhandled.length < 2) await setTimeout(5);
  console.log(JSON.stringify({ ...results, unhandled: unhandled.sort() }));
  process.exit();
}
