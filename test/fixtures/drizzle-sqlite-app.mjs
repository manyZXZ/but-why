// An API on Drizzle with better-sqlite3. "// <name>" marks the line that a query belongs to.
import http from 'node:http';
import { setTimeout } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { eq, relations, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { alias, customType, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

const secret = customType({ dataType: () => 'text', toDriver: (value) => `<${value}>`, fromDriver: (value) => value.slice(1, -1) });
const users = sqliteTable('users', {
  id: text('user_id').primaryKey(),
  coins: integer('coin_balance').notNull(),
  isAdmin: integer({ mode: 'boolean' }).default(false),
  joinedAt: integer({ mode: 'timestamp' }),
  seenAt: integer({ mode: 'timestamp_ms' }),
  settings: text({ mode: 'json' }),
  code: secret(),
  score: real(),
});
const orders = sqliteTable('orders', { id: integer().primaryKey({ autoIncrement: true }), userId: text().notNull(), isPaid: integer({ mode: 'boolean' }).notNull().default(false) });
const usersRelations = relations(users, ({ many }) => ({ orders: many(orders) }));
const ordersRelations = relations(orders, ({ one }) => ({ customer: one(users, { fields: [orders.userId], references: [users.id] }) }));

const client = new Database(process.env.DATABASE_FILE ?? ':memory:');
client.exec(`create table if not exists users (user_id text primary key, coin_balance integer not null, is_admin integer default 0, joined_at integer, seen_at integer, settings text, code text, score real);
  create table if not exists orders (id integer primary key autoincrement, user_id text not null, is_paid integer not null default 0)`);
const db = drizzle(client, { schema: { users, orders, usersRelations, ordersRelations }, casing: 'snake_case' });
const at = new Date('2026-12-27T09:00:00.000Z');
for (let i = 0; i < 25; i++) {
  db.insert(users).values({ id: `u${i}`, coins: 100 + i, isAdmin: i % 2 === 1, joinedAt: at, seenAt: new Date(at.getTime() + 7), settings: 'dark', code: 'c', score: 1.5 }).onConflictDoNothing().run();
  db.insert(orders).values({ userId: `u${i}`, isPaid: i % 2 === 0 }).run();
}
const everyone = db.select({ id: users.id }).from(users).limit(3); // shared
const byId = db.select({ who: users.id, balance: users.coins }).from(users).where(eq(users.id, sql.placeholder('id'))).prepare(); // prepared

const seen = (error) => ({ name: error.name, message: error.message, code: error.code, stack: error.stack.replaceAll('\\', '/').replaceAll(/file:\/\/\S*?\/(?=test\/|node_modules\/)/g, ''),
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
  atOnce: (id) => db.select({ coins: users.coins }).from(users).where(eq(users.id, id)).get(), // atOnce
  all: (id) => db.select({ coins: users.coins }).from(users).where(eq(users.id, id)).all(), // all
  shared: () => everyone,
  prepared: (id) => byId.get({ id }),
  executed: (id) => byId.execute({ id }),
  updated: async (id) => {
    await db.update(users).set({ score: 2 }).where(eq(users.id, id)); // updated
    return null;
  },
  inserted: (id) => db.insert(orders).values({ userId: id }).returning(), // inserted
  deleted: (id) => db.delete(orders).where(eq(orders.userId, `none ${id}`)).run().changes, // deleted
  raw: (id) => db.all(sql`select user_id as id from users where user_id = ${id}`), // raw
  rawGet: (id) => db.get(sql`select user_id as id from users where user_id = ${id}`), // rawGet
  relational: (id) => db.query.users.findFirst({ where: eq(users.id, id), with: { orders: true } }), // relational
  relationalNow: (id) => db.query.users.findMany({ where: eq(users.id, id), columns: { id: true, isAdmin: true } }).sync(), // relationalNow
  forms: (id) => db.select({ admin: users.isAdmin, joined: users.joinedAt, seen: users.seenAt, other: alias(users, 'x').code }).from(users).innerJoin(alias(users, 'x'), eq(alias(users, 'x').id, users.id)).where(eq(users.id, id)), // forms
  transaction: (id) => db.transaction((tx) => {
    tx.update(users).set({ isAdmin: true }).where(eq(users.id, id)).run(); // inside
    try {
      tx.transaction((inner) => {
        inner.update(users).set({ coins: 0 }).where(eq(users.id, id)).run();
        inner.rollback();
      });
    } catch {}
    return tx.select({ coins: users.coins }).from(users).where(eq(users.id, id)).get();
  }),
  // A query that cannot be built leaves nothing behind for the one that comes next.
  leftOver: (id) => {
    try {
      db.insert(users).values({ id, coins: { get bad() { throw new Error('bad'); } }, joinedAt: 'no date' }).run(); // bad
    } catch {}
    return db.get(sql`select ${id} as id`); // leftOver
  },
  errors: async () => [
    await failed(() => db.insert(users).values({ id: 'u1', coins: 1 }).run()),
    await failed(async () => { await db.insert(users).values({ id: 'u1', coins: 1 }); }), // broken
    await failed(() => db.select({ nothing: sql`missing` }).from(users).all()),
    await failed(async () => { await db.select({ nothing: sql`missing` }).from(users); }), // unprepared
    await failed(() => db.run(sql`insert into missing values (1)`)),
    await failed(() => db.transaction(() => { throw new Error('mine'); })),
  ],
  shapes: () => {
    const query = db.select().from(users), prepared = query.prepare();
    return [Object.keys(query).sort(), Object.getOwnPropertyNames(prepared).sort(), Object.keys(prepared.stmt), prepared.stmt.source, Object.keys(db.session).sort()];
  },
};

if (process.env.PORT) {
  http.createServer(async (request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'http://localhost'), route = routes[pathname.slice(1)];
    try {
      if (!route) return response.writeHead(404).end();
      response.end(JSON.stringify(await route(searchParams.get('id') ?? 'u3') ?? null));
    } catch (error) {
      response.writeHead(500).end(error.stack);
    }
  }).listen(Number(process.env.PORT), 'localhost');
} else {
  const results = {};
  for (const [name, route] of Object.entries(routes)) results[name] = await route('u3') ?? null;
  console.log(JSON.stringify(results));
}
