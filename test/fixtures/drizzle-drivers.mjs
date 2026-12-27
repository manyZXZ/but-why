// One query through Drizzle with the driver DRIVER. No database: each driver gets a client that answers by itself.
import { integer as pgInteger, PgDatabase, PgDialect, pgTable } from 'drizzle-orm/pg-core';

const { DRIVER } = process.env, rows = [[1]];
const things = pgTable('things', { id: pgInteger('id') });
const drivers = {
  async 'node-postgres'() {
    const { drizzle } = await import('drizzle-orm/node-postgres');
    return drizzle({ query: async () => ({ rows }) }).select().from(things);
  },
  // Its driver needs the package `postgres`, its session does not.
  async 'postgres-js'() {
    const { PostgresJsSession } = await import('drizzle-orm/postgres-js/session');
    const dialect = new PgDialect(), session = new PostgresJsSession({ unsafe: () => ({ values: async () => rows }) }, dialect, undefined, {});
    return new PgDatabase(dialect, session, undefined).select().from(things);
  },
  async 'pg-proxy'() {
    const { drizzle } = await import('drizzle-orm/pg-proxy');
    return drizzle(async () => ({ rows })).select().from(things);
  },
  async 'sqlite-proxy'() {
    const { integer, sqliteTable } = await import('drizzle-orm/sqlite-core'), { drizzle } = await import('drizzle-orm/sqlite-proxy');
    return drizzle(async () => ({ rows })).select().from(sqliteTable('things', { id: integer('id') }));
  },
  async 'mysql-proxy'() {
    const { int, mysqlTable } = await import('drizzle-orm/mysql-core'), { drizzle } = await import('drizzle-orm/mysql-proxy');
    return drizzle(async () => ({ rows })).select().from(mysqlTable('things', { id: int('id') }));
  },
};
process.stdout.write(JSON.stringify(await drivers[DRIVER]()));
