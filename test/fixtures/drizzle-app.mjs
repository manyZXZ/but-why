// A small API on Drizzle. The mark at the end of a line names the route whose query the call stack places there.
import http from 'node:http';
import { eq, inArray, relations, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { integer, interval, jsonb, numeric, pgEnum, pgSchema, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { drizzle as drizzleProxy } from 'drizzle-orm/pg-proxy';
import pg from 'pg';

const role = pgEnum('role', ['member', 'admin']);
const users = pgTable('users', {
  id: text('user_id').primaryKey(),
  name: text(),
  coins: integer('coin_balance').notNull(),
  role: role().notNull().default('member'),
  joinedAt: timestamp({ withTimezone: true }),
  settings: jsonb(),
  bio: text(),
  pause: interval(),
});
const orders = pgSchema('shop').table('orders', {
  id: integer().primaryKey(),
  userId: text().notNull(),
  total: numeric({ precision: 10, scale: 2 }).notNull(),
  placedAt: timestamp(),
});
const notes = pgTable('notes', { id: text().primaryKey(), body: text() });
const usersRelations = relations(users, ({ many }) => ({ orders: many(orders) }));
const ordersRelations = relations(orders, ({ one }) => ({ customer: one(users, { fields: [orders.userId], references: [users.id] }) }));

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const schema = { users, orders, notes, usersRelations, ordersRelations };
let logged;
const db = drizzle(pool, { schema, casing: 'snake_case', logger: { logQuery: () => { logged = new Error('logged'); } } });
const other = drizzle(pool, { schema: { people: pgTable('users', { key: text('user_id').primaryKey() }) } });
// An app can bring its own kind of client. This one counts what it makes and signs what it sends.
class OwnClient extends pg.Client {
  static made = 0;
  constructor(...args) {
    super(...args);
    OwnClient.made++;
  }
  query(config, ...rest) {
    return super.query(typeof config === 'string' ? `${config} /* own */` : { ...config, text: `${config.text} /* own */` }, ...rest);
  }
}
const own = drizzle(new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, Client: OwnClient }), { schema, casing: 'snake_case' });
const around = drizzle({ client: { query: (...args) => pool.query(...args) }, schema, casing: 'snake_case' });
const proxy = drizzleProxy(async (text, values, method) => pool.query({ text, values, rowMode: method === 'all' ? 'array' : undefined }));

const everyone = db.select({ id: users.id }).from(users).limit(3); // shared
const byId = db.select({ who: users.id, balance: users.coins }).from(users).where(eq(users.id, sql.placeholder('id'))).prepare('by_id'); // prepared

// Runs what the requests leave here. It started before the first request, so it is in none of them.
const jobs = [];
let wake;
(async () => {
  for (;;) {
    await new Promise((resolve) => { wake = resolve; });
    while (jobs.length) {
      const { query, done } = jobs.shift();
      done(await query);
    }
  }
})();

let left;

// One class for all tables, as many apps have it.
class Repository {
  constructor(name) {
    this.name = name;
    this.table = schema[name];
  }
  async find(id) {
    const [row] = await db.select().from(this.table).where(eq(this.table.id, id));
    return row;
  }
  first(id) {
    return db.query[this.name].findFirst({ where: eq(this.table.id, id) });
  }
}
const repositories = { users: new Repository('users'), notes: new Repository('notes') };

const routes = {
  async findUser(id) {
    return await repositories.users.find(id); // findUser
  },
  async findNote() {
    return await repositories.notes.find('n1'); // findNote
  },
  async firstUser(id) {
    return await repositories.users.first(id); // firstUser
  },
  async firstNote() {
    return await repositories.notes.first('n1'); // firstNote
  },
  async awaited(id) {
    await db.update(users).set({ coins: 1 }).where(eq(users.id, id)); // awaited
  },
  returned(id) {
    return db.update(users)
      .set({ bio: id }) // returned
      .where(eq(users.id, id));
  },
  executed(id) {
    return db.select({ customer: users.name })
      .from(users) // executed
      .where(eq(users.id, id))
      .execute();
  },
  async selected(id) {
    const [user] = await db.select().from(users).where(eq(users.id, id)); // selected
    return user;
  },
  async shared() {
    return await everyone;
  },
  prepared(id) {
    return byId.execute({ id });
  },
  async raw(id) {
    const { rows } = await db.execute(sql`select user_id from users where user_id = ${id}`); // raw
    return rows;
  },
  async recovered(id) {
    try {
      await db.select({ id: users.id }).from(notes);         // Drizzle refuses to build this
    } catch {}
    const { rows } = await db.execute(sql`select user_id from users where user_id = ${id}`); // recovered
    return rows;
  },
  async proxied(id) {
    return await proxy.select({ customer: users.name }).from(users).where(eq(users.id, id)); // proxied
  },
  later(id) {
    const query = db.select({ customer: users.name }).from(users).where(eq(users.id, id)); // later
    return new Promise((done) => {
      jobs.push({ query, done });
      wake();
    });
  },
  leave(id) {
    left = db.update(users).set({ bio: 'from a job' }).where(eq(users.id, id)); // left
    return 'nothing has run yet';
  },
  work: () => new Promise((done) => {
    jobs.push({ query: left, done });
    wake();
  }),
  async owned(id) {
    const user = await own.query.users.findFirst({ where: eq(users.id, id) });
    return { id: user.id, made: OwnClient.made };
  },
  signed: (id) => own.select({ who: users.id, balance: users.coins }).from(users).where(eq(users.id, id)), // signed
  nested: (id) => db.select({ customer: users.name, order: { number: orders.id, total: orders.total }, twice: sql`${orders.total} * 2` })
    .from(orders).innerJoin(users, eq(orders.userId, users.id)).where(eq(users.id, id)),
  joined: (id) => db.select().from(orders).innerJoin(users, eq(orders.userId, users.id)).where(eq(users.id, id)),
  returning: (id) => db.update(users).set({ coins: sql`${users.coins} + 1` }).where(eq(users.id, id)).returning({ now: users.coins, who: users.id }),
  async relational(id) {
    return await db.query.users.findMany({ // relational
      where: eq(users.id, id),
      with: { orders: { with: { customer: { columns: { coins: true } } } } },
    });
  },
  first: (id) => db.query.users.findFirst({
    columns: { coins: true },
    extras: { twice: sql`2 * ${users.coins}`.as('twice') },
    where: eq(users.id, id),
  }).execute(),
  nobody: () => db.query.users.findFirst({ where: eq(users.id, 'nobody') }),
  tenant: () => db.transaction(async (tx) => {
    await tx.execute(sql`set local search_path to tenant_b`);
    return tx.query.notes.findMany();
  }),
  // One prepared query runs on two connections at once, and only one of them has another path.
  tenants: async () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    try {
      const clients = await Promise.all([pool.connect(), pool.connect()]);
      await clients[0].query('set search_path to tenant_b');
      for (const client of clients) client.release();
      const prepared = drizzle(pool, { schema, casing: 'snake_case' }).query.notes.findMany().prepare('notes');
      return await Promise.all([prepared.execute(), prepared.execute()]);
    } finally {
      await pool.end();
    }
  },
  // Two inner transactions side by side: Drizzle gives both savepoints the same name. The first one fails when the second is done.
  sideBySide: () => db.transaction(async (tx) => {
    const [written, done] = [Promise.withResolvers(), Promise.withResolvers()];
    const first = tx.transaction(async (inner) => {
      await inner.insert(notes).values({ id: 'side-1' });
      written.resolve();
      await done.promise;
      throw new Error('the first one fails');
    });
    await written.promise;
    await tx.transaction((inner) => inner.insert(notes).values({ id: 'side-2' }));
    done.resolve();
    await first.catch(() => {});
    await tx.insert(notes).values({ id: 'side-3' });
    return tx.select({ id: notes.id }).from(notes).where(inArray(notes.id, ['side-1', 'side-2', 'side-3']));
  }),
  inTransaction: (id) => db.transaction((tx) => tx.query.orders.findFirst({ where: eq(orders.userId, id) })),
  everything: () => db.query.users.findMany({ with: { orders: true } }),
  other: () => other.query.people.findFirst(),
  wrapped: (id) => around.query.users.findFirst({ where: eq(users.id, id) }), // wrapped
  broken: () => db.query.users.findMany({ where: sql`nope = 1` }),
  behaviour,
};

const describe = (error) => error && { type: error.constructor.name, name: error.name, message: error.message, code: error.code,
  stack: error.stack, cause: describe(error.cause) };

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
    const { rows: [{ count }] } = await pool.query('select count(*)::int from notes');
    seen[name] = { ...answer, notes: count };
  };
  await pool.query('truncate notes');

  await step('insert', async () => (await db.insert(notes).values({ id: 'a', body: 'one' })).rowCount);
  await step('insert, returning', () => db.insert(notes).values({ id: 'b', body: 'two' }).returning());
  await step('insert, execute()', async () => (await db.insert(notes).values({ id: 'c' }).execute()).rowCount);
  const insert = db.insert(notes).values({ id: sql.placeholder('id'), body: 'prepared' }).returning({ key: notes.id }).prepare('insert_note');
  await step('prepared', async () => [await insert.execute({ id: 'd' }), await insert.execute({ id: 'e' }), Object.keys(insert), insert.getQuery().sql]);
  await step('select', () => db.select().from(notes).orderBy(notes.id));
  await step('then', () => db.select({ key: notes.id }).from(notes).where(eq(notes.id, 'a')).then(([note]) => note.key));
  await step('finally', () => db.select({ key: notes.id }).from(notes).where(eq(notes.id, 'a')).finally(() => {}));
  await step('all at once', () => Promise.all(['a', 'b', 'c'].map((id) => db.select().from(notes).where(eq(notes.id, id)))));
  await step('raw', async () => (await db.execute(sql`select body from notes where id = ${'a'}`)).rows);
  await step('what a logger sees', async () => {
    await db.select().from(notes);
    throw logged;
  });
  await step('what a logger sees of raw SQL', async () => {
    await db.execute(sql`select 1`);
    throw logged;
  });
  await step('raw SQL without a value', () => db.execute(sql`select ${sql.placeholder('id')}::text`));
  await step('raw SQL that fails', () => db.execute(sql`select nope`));
  await step('count', () => db.$count(notes));
  await step('toSQL', async () => [db.select().from(notes).toSQL(), db.query.notes.findMany().toSQL()]);
  await step('a method of its own', () => {
    const query = db.select({ key: notes.id }).from(notes).where(eq(notes.id, 'a'));
    const prepare = query._prepare;
    query._prepare = function (...args) { return prepare.apply(this, args); };
    return query;
  });
  await step('update', () => db.update(notes).set({ body: 'new' }).where(eq(notes.id, 'a')).returning());
  await step('delete', () => db.delete(notes).where(eq(notes.id, 'e')).returning({ key: notes.id }));
  await step('findMany', () => db.query.users.findMany({ where: inArray(users.id, ['u0', 'u1']), with: { orders: true }, orderBy: users.id }));
  await step('findFirst', () => db.query.users.findFirst({ where: eq(users.id, 'u1') }).execute());
  await step('findFirst without a row', () => db.query.users.findFirst({ where: eq(users.id, 'nobody') }));

  await step('duplicate key', () => db.insert(notes).values({ id: 'a' }));
  await step('duplicate key, execute()', () => db.insert(notes).values({ id: 'a' }).execute());
  await step('duplicate key, prepared', () => insert.execute({ id: 'a' }));
  await step('duplicate key, catch', () => db.insert(notes).values({ id: 'a' }).catch(({ cause }) => cause.code));
  await step('a relational query fails', () => db.query.users.findMany({ where: sql`nope = 1` }));
  await step('a query that cannot be built', () => db.select({ id: users.id }).from(notes));
  await step('a query of another driver that cannot be built', () => proxy.select({ id: users.id }).from(notes));

  await step('transaction', () => db.transaction(async (tx) => {
    await tx.insert(notes).values({ id: 't1' });
    return tx.query.notes.findFirst({ where: eq(notes.id, 't1') });
  }));
  await step('tx.rollback()', () => db.transaction(async (tx) => {
    await tx.insert(notes).values({ id: 't2' });
    tx.rollback();
  }));
  await step('the inner transaction rolls back', () => db.transaction(async (tx) => {
    await tx.insert(notes).values({ id: 't3' });
    await tx.transaction(async (inner) => {
      await inner.insert(notes).values({ id: 't4' });
      inner.rollback();
    }).catch(() => {});
    return tx.select({ key: notes.id }).from(notes).where(inArray(notes.id, ['t3', 't4']));
  }));
  await step('an error in a transaction', () => db.transaction((tx) => tx.insert(notes).values({ id: 'a' })));

  // Nobody listens to these two: Node must still say so.
  const unhandled = [];
  const listen = (error) => unhandled.push(error.message);
  process.on('unhandledRejection', listen);
  void db.insert(notes).values({ id: 'a' }).execute();
  void db.query.users.findMany({ where: sql`nope = 1` }).execute();
  while (unhandled.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  process.off('unhandledRejection', listen);
  seen.unhandled = unhandled.sort();
  return seen;
}

http.createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://localhost');
  try {
    const result = await routes[pathname.slice(1)](searchParams.get('id'));
    response.end(JSON.stringify(result ?? null));
  } catch (error) {
    response.writeHead(500).end(JSON.stringify(describe(error)));
  }
}).listen(Number(process.env.PORT), '127.0.0.1');
