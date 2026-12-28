// A small API on Drizzle over postgres.js. The mark at the end of a line names the route whose query the call stack places there.
import http from 'node:http';
import { eq, inArray, relations, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { integer, jsonb, numeric, pgSchema, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import postgres from './postgres-js.mjs';

const users = pgTable('users', { id: text('user_id').primaryKey(), name: text(), coins: integer('coin_balance').notNull(), joinedAt: timestamp({ withTimezone: true }), seenAt: timestamp(), settings: jsonb() });
const orders = pgSchema('shop').table('orders', { id: integer().primaryKey(), userId: text().notNull(), total: numeric({ precision: 10, scale: 2 }).notNull() });
const notes = pgTable('notes', { id: text().primaryKey(), body: text() });
const usersRelations = relations(users, ({ many }) => ({ orders: many(orders) }));
const ordersRelations = relations(orders, ({ one }) => ({ customer: one(users, { fields: [orders.userId], references: [users.id] }) }));

const client = postgres(process.env.DATABASE_URL, { max: 3, onnotice() {} });
const schema = { users, orders, notes, usersRelations, ordersRelations };
const db = drizzle(client, { schema, casing: 'snake_case' });

const everyone = db.select({ id: users.id }).from(users).limit(3); // shared
const byId = db.select({ who: users.id, balance: users.coins }).from(users).where(eq(users.id, sql.placeholder('id'))).prepare('by_id'); // prepared

// Runs what the requests leave here. It started before the first request, so it is in none of them.
const jobs = [];
let wake;
(async () => {
  for (;;) {
    if (!jobs.length) await new Promise((resolve) => { wake = resolve; });
    for (const { query, done } of jobs.splice(0)) done(await query);
  }
})();

const routes = {
  async awaited(id) {
    await db.update(users).set({ coins: 1 }).where(eq(users.id, id)); // awaited
  },
  returned(id) {
    return db.update(users)
      .set({ name: id }) // returned
      .where(eq(users.id, id));
  },
  executed(id) {
    return db.select({ customer: users.name })
      .from(users) // executed
      .where(eq(users.id, id))
      .execute();
  },
  shared: async () => await everyone,
  prepared: (id) => byId.execute({ id }),
  async raw(id) {
    return db.execute(sql`select user_id from users where user_id = ${id}`); // raw
  },
  later(id) {
    const query = db.select({ customer: users.name }).from(users).where(eq(users.id, id)); // later
    return new Promise((done) => {
      jobs.push({ query, done });
      wake();
    });
  },
  joined: (id) => db.select({ customer: users.name, order: { number: orders.id, total: orders.total }, twice: sql`${orders.total} * 2` })
    .from(orders).innerJoin(users, eq(orders.userId, users.id)).where(eq(users.id, id)), // joined
  returning: (id) => db.update(users).set({ coins: sql`${users.coins} + 1` }).where(eq(users.id, id)).returning({ now: users.coins, who: users.id }),
  async dates(id) {
    const at = new Date(Date.UTC(2026, 6, 27, 23, 30));
    await db.update(users).set({ joinedAt: at, seenAt: at }).where(eq(users.id, id));
    return db.select({ joined: users.joinedAt, seen: users.seenAt, heldJoined: sql`joined_at::text`, heldSeen: sql`seen_at::text` }).from(users).where(eq(users.id, id));
  },
  async relational(id) {
    return await db.query.users.findMany({ // relational
      where: eq(users.id, id), columns: { id: true, coins: true },
      with: { orders: { with: { customer: { columns: { coins: true } } } } },
    });
  },
  first: (id) => db.query.users.findFirst({ columns: { coins: true }, extras: { twice: sql`2 * ${users.coins}`.as('twice') }, where: eq(users.id, id) }).execute(),
  nobody: () => db.query.users.findFirst({ where: eq(users.id, 'nobody') }),
  broken: () => db.query.users.findMany({ where: sql`nope = 1` }),
  tenant: () => db.transaction(async (tx) => {
    await tx.execute(sql`set local search_path to tenant_b`);
    return tx.query.notes.findMany();
  }),
  inTransaction: (id) => db.transaction((tx) => tx.query.orders.findFirst({ where: eq(orders.userId, id) }), { isolationLevel: 'serializable' }),
  nested: () => db.transaction(async (tx) => {
    await tx.insert(notes).values({ id: 'kept' }).onConflictDoNothing();
    await tx.transaction(async (inner) => {
      await inner.insert(notes).values({ id: 'gone' });
      inner.rollback();
    }).catch(() => {});
    return tx.select({ id: notes.id }).from(notes).where(inArray(notes.id, ['kept', 'gone']));
  }),
  'side by side': (id) => Promise.all([db.select({ name: users.name }).from(users).where(eq(users.id, id)), client`select ${id}::text as beside`]).then(([, [row]]) => row.beside), // beside
  behaviour,
};

const describe = (error) => error && { type: error.constructor.name, name: error.name, message: error.message, code: error.code, stack: error.stack, cause: describe(error.cause) };

/** Everything the app can see of Drizzle, as JSON: the same with the tool and without it. */
async function behaviour() {
  const seen = {};
  const step = async (name, run) => {
    let answer;
    try {
      answer = { value: await run() };
    } catch (error) {
      answer = { error: describe(error) };
    }
    seen[name] = { ...answer, notes: (await client`select count(*)::int from notes`)[0].count };
  };
  await client`truncate notes`;
  await step('insert', async () => (await db.insert(notes).values({ id: 'a', body: 'one' })).count);
  await step('insert, returning', () => db.insert(notes).values({ id: 'b', body: 'two' }).returning());
  const insert = db.insert(notes).values({ id: sql.placeholder('id'), body: 'prepared' }).returning({ key: notes.id }).prepare('insert_note');
  await step('prepared', async () => [await insert.execute({ id: 'd' }), await insert.execute({ id: 'e' }), Object.keys(insert), insert.getQuery().sql]);
  await step('select', () => db.select().from(notes).orderBy(notes.id));
  await step('then', () => db.select({ key: notes.id }).from(notes).where(eq(notes.id, 'a')).then(([note]) => note.key));
  await step('all at once', () => Promise.all(['a', 'b', 'c'].map((id) => db.select().from(notes).where(eq(notes.id, id)))));
  await step('raw', async () => [...await db.execute(sql`select body from notes where id = ${'a'}`)]);
  await step('raw SQL that fails', () => db.execute(sql`select nope`));
  await step('count', () => db.$count(notes));
  await step('findMany', () => db.query.users.findMany({ where: inArray(users.id, ['u0', 'u1']), with: { orders: true }, orderBy: users.id }));
  await step('findFirst without a row', () => db.query.users.findFirst({ where: eq(users.id, 'nobody') }));
  await step('duplicate key', () => db.insert(notes).values({ id: 'a' }));
  await step('duplicate key, prepared', () => insert.execute({ id: 'a' }));
  await step('a relational query fails', () => db.query.users.findMany({ where: sql`nope = 1` }));
  await step('transaction', () => db.transaction(async (tx) => {
    await tx.insert(notes).values({ id: 't1' });
    return tx.query.notes.findFirst({ where: eq(notes.id, 't1') });
  }));
  await step('tx.rollback()', () => db.transaction(async (tx) => {
    await tx.insert(notes).values({ id: 't2' });
    tx.rollback();
  }));
  await step('an error in a transaction', () => db.transaction((tx) => tx.insert(notes).values({ id: 'a' })));

  // Nobody listens to these two: Node must still say so.
  const unhandled = [];
  const listen = (error) => unhandled.push(error.message);
  process.on('unhandledRejection', listen);
  void db.insert(notes).values({ id: 'a' }).execute();
  void db.query.users.findMany({ where: sql`nope = 1` }).execute();
  while (unhandled.length < 2) await new Promise((resolve) => { setTimeout(resolve, 5); });
  process.off('unhandledRejection', listen);
  seen.unhandled = unhandled.sort();
  return seen;
}

http.createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://localhost');
  try {
    response.end(JSON.stringify(await routes[decodeURIComponent(pathname.slice(1))](searchParams.get('id')) ?? null));
  } catch (error) {
    response.writeHead(500).end(JSON.stringify(describe(error)));
  }
}).listen(Number(process.env.PORT), '127.0.0.1');
