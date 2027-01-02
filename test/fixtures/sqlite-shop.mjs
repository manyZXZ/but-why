// A shop with the mistakes that the tool explains. LIBRARY: 'plain' for better-sqlite3 alone, or 'drizzle'. "// <library> <name>" marks a line.
import http from 'node:http';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

const { DATABASE_FILE, LIBRARY, PORT } = process.env, client = new Database(DATABASE_FILE);
client.exec(`create table users (id text primary key, email text unique, coins integer not null check (coins >= 0), vip integer not null default 0, joined integer not null);
  insert into users values ('u1', 'ada@x.y', 50, 0, 1798362000), ('u2', 'bob@x.y', 70, 1, 1798362000)`);
const users = sqliteTable('users', { id: text().primaryKey(), email: text(), coins: integer().notNull(), vip: integer({ mode: 'boolean' }).notNull(), joined: integer({ mode: 'timestamp' }).notNull() });
const db = drizzle(client);

const plain = {
  me: () => client.prepare('select id, email, coins, vip, joined from users where id = ?').get('u1'), // plain me
  coins: () => client.prepare('select coins from users where id = ?').pluck().get('u1'), // plain coins
  set: (coins) => client.prepare('update users set coins = ? where id = ?').run(coins, 'u1'), // plain set
  add: (n) => client.prepare('update users set coins = coins + ? where id = ?').run(n, 'u1'), // plain add
  setNobody: () => client.prepare('update users set coins = ? where id = ?').run(5, 'nobody'), // plain setNobody
  email: () => client.prepare('update users set email = ? where id = ?').run('bob@x.y', 'u1'), // plain email
  vip: (vip) => client.prepare('update users set vip = ? where id = ?').run(Number(vip), 'u1'), // plain vip
  joined: () => client.prepare('update users set joined = ? where id = ?').run(1_798_448_400, 'u1'), // plain joined
  back: () => client.transaction(() => { plain.set(1); throw new Error('no money'); })(), // plain back
  trial: () => { let seen; try { client.transaction(() => { plain.set(20); seen = plain.me(); throw new Error('only a trial'); })(); } catch {} return seen; },
};
const withDrizzle = {
  me: async () => (await db.select().from(users).where(eq(users.id, 'u1')))[0], // drizzle me
  coins: async () => (await db.select({ coins: users.coins }).from(users).where(eq(users.id, 'u1')))[0].coins, // drizzle coins
  set: (coins) => db.update(users).set({ coins }).where(eq(users.id, 'u1')).run(), // drizzle set
  add: (n) => client.prepare('update users set coins = coins + ? where id = ?').run(n, 'u1'), // drizzle add
  setNobody: async () => { await db.update(users).set({ coins: 5 }).where(eq(users.id, 'nobody')); }, // drizzle setNobody
  email: async () => { await db.update(users).set({ email: 'bob@x.y' }).where(eq(users.id, 'u1')); }, // drizzle email
  vip: (vip) => db.update(users).set({ vip }).where(eq(users.id, 'u1')).run(), // drizzle vip
  joined: () => db.update(users).set({ joined: new Date(1_798_448_400_000) }).where(eq(users.id, 'u1')).run(), // drizzle joined
  back: () => db.transaction((tx) => { tx.update(users).set({ coins: 1 }).where(eq(users.id, 'u1')).run(); throw new Error('no money'); }), // drizzle back
  trial: () => { let seen; try { db.transaction((tx) => { tx.update(users).set({ coins: 20 }).where(eq(users.id, 'u1')).run(); seen = tx.select().from(users).where(eq(users.id, 'u1')).get(); throw new Error('only a trial'); }); } catch {} return seen; },
};
const use = LIBRARY === 'drizzle' ? withDrizzle : plain;

/** Tries a change of the others, takes it back, and gives what it has read of Ada meanwhile. */
function tryOthers() {
  client.exec('begin');
  client.prepare('update users set coins = ? where vip = ?').run(0, 1);
  const { coins } = plain.me();
  client.exec('rollback');
  return coins;
}

const read = Promise.withResolvers(), paid = Promise.withResolvers();
/** What happens between reading and writing: the others get their turn. */
const pause = () => { read.resolve(); return paid.promise; };
const routes = {
  'GET /me': () => use.me(),
  'POST /daily': async () => { await use.add(100); },
  'POST /buy': async () => {
    const coins = await use.coins();
    await pause();
    await use.set(coins - 30);
  },
  // It has seen what somebody else wrote, in a transaction that was taken back.
  'POST /saw': async () => { plain.coins(); await pause(); plain.set(tryOthers() + 1); },
  // It has read only in such a transaction, and what somebody else wrote then is lost.
  'POST /tried': async () => { const coins = tryOthers(); await pause(); plain.set(coins + 1); },
  /** Reads, changes and reads again, as a form that is saved, and takes it back. */
  'POST /edit': () => { let seen; try { client.transaction(() => { plain.me(); plain.set(20); seen = plain.me(); throw new Error('no money'); })(); } catch {} return seen; },
  'POST /other': () => plain.set(170),
  'GET /has-read': () => read.promise,
  'POST /paid': () => paid.resolve(),
  'POST /nobody': () => use.setNobody(),
  'POST /email': () => use.email(),
  'POST /back': () => { try { use.back(); } catch {} },
  'POST /trial': () => use.trial(),
  'POST /vip': () => use.vip(true),
  'POST /joined': () => use.joined(),
  // Another program, or somebody at a console: the tool sees nothing of it.
  'POST /elsewhere': () => { const own = new Database(DATABASE_FILE); own.prepare("update users set coins = 7 where id = 'u1'").run(); own.close(); },
};

http.createServer(async (request, response) => {
  try {
    response.end(JSON.stringify(await routes[`${request.method} ${request.url}`]() ?? null));
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
}).listen(Number(PORT), 'localhost');
