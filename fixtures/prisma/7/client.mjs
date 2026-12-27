import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from './generated/prisma/index.js';

export { Prisma };

const pg = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const name = process.env.ADAPTER_NAME;      // an adapter that only offers what Prisma asks for
const adapter = name ? { provider: 'postgres', adapterName: name, connect: () => pg.connect() } : pg;
export const open = (options = {}) => new PrismaClient({ adapter, ...options });
