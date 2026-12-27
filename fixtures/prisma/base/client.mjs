import { Prisma, PrismaClient } from './generated/prisma/index.js';
import runtime from './generated/prisma/runtime/library.js';

export { Prisma };
/** What `prisma generate --sql` writes for a file with SQL. */
export const { makeTypedQueryFactory: typed } = runtime;
export const open = (options = {}) => new PrismaClient(options);
export const openAt = (url, { Client = PrismaClient } = {}) => new Client({ datasourceUrl: url });
