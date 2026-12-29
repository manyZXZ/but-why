import { readFileSync } from 'node:fs';
import type { ButWhyGlobal } from '../shared/protocol.js';
import { isProduction } from '../shared/rules.js';
import { born, run } from './drizzle.js';
import { quietly } from './guard.js';
import { watchHttp } from './http.js';
import { send } from './link.js';
import { installLoader, type Loaded } from './loader.js';
import { callMade, leaveCall, madeNow, runsNow } from './mongo-call.js';
import { cursorGoesOn, cursorMade, cursorOpens, messageGot, messageSent, watchOperation } from './mongo.js';
import { documentRefused, goesOn, queryRefused, waitsNow } from './mongoose.js';
import { watchMysql } from './mysql.js';
import { watchClient, watchPool } from './pg.js';
import { postgresJs } from './postgres-js.js';
import { prismaBorn, prismaMade, watchPrisma } from './prisma.js';
import { watchConnection } from './reader.js';
import { hot, keepSource } from './site.js';
import { watchSqlite, type Database } from './sqlite.js';
import { DRIVERS } from './transform.js';

declare global {
  var __BUT_WHY__: ButWhyGlobal | undefined;
}

const told = new Map<string, boolean>();

/** Once per library. That a part of it cannot be watched is the last word, also after a part that can. */
function tell(library: string, known: boolean, file: string): void {
  if (told.get(library) === false || told.get(library) === known) return;
  told.set(library, known);
  send({ t: 'watching', name: known || library === 'postgres.js' ? withVersion(library, file) : library, known });
}

const parts = new Set<string>();                             // of Drizzle, that this process has loaded

function loaded({ file, libraries, unwatched }: Loaded): void {
  if (unwatched) tell(unwatched, false, file);
  for (const driver of DRIVERS.keys()) if (libraries.includes(driver)) tell(driver, true, file);
  // Prisma says so itself, once it knows the database.
  const drizzle = libraries.filter((library) => library === 'Drizzle' || library === 'Drizzle on a driver');
  for (const part of drizzle) parts.add(part);
  if (drizzle.length && parts.size === 2) tell('Drizzle', true, file);
  if (libraries.includes('Drizzle on another driver')) tell('Drizzle on another driver', false, file);
}

/** "pg 8.23.1". A library inside a compiled file has no version that could be read. */
function withVersion(library: string, file: string): string {
  // `pg-pool` has a version of its own; the one that counts is that of `pg` beside it.
  const [folder] = /^.*[\\/]node_modules[\\/](?:pg(?=(?:-pool)?[\\/])|(?:drizzle-orm|postgres|mysql2|better-sqlite3|mongodb|mongoose)(?=[\\/]))/.exec(file) ?? [];
  try {
    return folder ? `${library} ${JSON.parse(readFileSync(`${folder}/package.json`, 'utf8')).version}` : library;
  } catch {
    return library;
  }
}

if (process.env.BUT_WHY_URL && !isProduction(process.env.NODE_ENV)) quietly(() => {
  globalThis.__BUT_WHY__ = {
    pgClient: (Client, defaults, Connection) => {
      quietly(() => watchClient(Client, defaults));
      if (Connection) quietly(() => watchConnection(Connection));
    },
    pgPool: (Pool) => { quietly(() => watchPool(Pool)); },
    mysql: (kind, Class) => { quietly(() => watchMysql(kind, Class)); },
    sqlite: (db, native, options) => { quietly(() => watchSqlite(db as Database, native as { inTransaction: boolean }, options)); },
    born, run, postgresJs, prismaBorn, prismaMade, prisma: watchPrisma,
    mongo: (client, operation, require) => quietly(() => watchOperation(client, operation, require)),
    mongoSent: (id, buffers) => { quietly(() => messageSent(id, buffers)); },
    mongoGot: (id, bytes) => { quietly(() => messageGot(id, bytes)); },
    mongoCursor: (cursor) => { quietly(() => cursorMade(cursor)); },
    mongoOpens: (cursor) => { quietly(() => cursorOpens(cursor)); },
    mongoMore: (cursor, operation) => { quietly(() => cursorGoesOn(cursor, operation)); },
    mongoMade: (object) => { quietly(() => madeNow(object)); },
    mongoCall: () => quietly(callMade),
    mongoIn: (object) => { quietly(() => runsNow(object)); },
    mongoOut: () => { quietly(leaveCall); },
    mongooseWaits: (args) => { quietly(() => waitsNow(args)); },
    mongooseGoesOn: (args) => { quietly(() => goesOn(args)); },
    mongooseRefused: (document, error) => { quietly(() => documentRefused(document as Parameters<typeof documentRefused>[0], error)); },
    mongooseQueryRefused: (query, error) => { quietly(() => queryRefused(query as Parameters<typeof queryRefused>[0], error)); },
    hot: (code) => quietly(() => hot(code)) ?? code,
  };
  watchHttp();
  installLoader({
    loaded: (info) => { quietly(() => loaded(info)); },
    source: (file, source, text) => { quietly(() => keepSource(file, source, text)); },
  });
  // Next.js sets `TURBOPACK` for its server process, unless it runs with webpack. Then the tool does not see the libraries in its code.
  const [, main = ''] = process.argv;
  if (/[\\/]next[\\/]dist[\\/]server[\\/]lib[\\/]start-server\.js$/.test(main) && !process.env.TURBOPACK) tell('Next.js (webpack)', false, main);
});
