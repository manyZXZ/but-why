import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from './generated/prisma/index.js';
import runtime from './generated/prisma/runtime/client.js';

export { Prisma };
export const { makeTypedQueryFactory: typed } = runtime;

const { DATABASE_URL: connectionString, ADAPTER_SCHEMA: schema, ADAPTER_NAME: name } = process.env;
const pg = new PrismaPg({ connectionString }, schema ? { schema } : undefined);
// With a name: an adapter that only offers what Prisma asks for.
const adapter = name ? { provider: 'postgres', adapterName: name, connect: () => pg.connect() } : pg;
export const open = (options = {}) => new PrismaClient({ adapter, ...options });
export const openAt = (connectionString, { Client = PrismaClient, ...settings } = {}) => new Client({ adapter: new PrismaPg({ connectionString, ...settings }) });
