import { Prisma, PrismaClient } from './generated/prisma/index.js';
import runtime from './generated/prisma/runtime/library.js';

export { Prisma };
/** What `prisma generate --sql` writes for a file with SQL. */
export const { makeTypedQueryFactory: typed } = runtime;
export const open = (options = {}) => new PrismaClient(options);
export const openAt = (url, { Client = PrismaClient } = {}) => new Client({ datasourceUrl: url });
/** Clients that look up their address when they need it. `point` changes it for all of them. */
export const ways = { variable: { point: (url) => { process.env.DATABASE_URL = url; }, make: () => new PrismaClient() } };
