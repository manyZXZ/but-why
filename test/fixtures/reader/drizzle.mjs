// Drizzle on a single client of `pg`, whose socket comes from a function. It stays until it is stopped.
import net from 'node:net';
import { drizzle } from 'drizzle-orm/node-postgres';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import pg from 'pg';

const users = pgTable('users', { id: text().primaryKey(), coins: integer().notNull() });
const client = new pg.Client({ connectionString: process.env.DATABASE_URL, stream: () => new net.Socket() });
await client.connect();
const found = await drizzle(client, { schema: { users } }).query.users.findMany();
await client.end();
console.log(JSON.stringify(found));
setInterval(() => {}, 1_000);
