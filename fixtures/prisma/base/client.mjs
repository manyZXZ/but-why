import { Prisma, PrismaClient } from './generated/prisma/index.js';

export { Prisma };
export const open = (options = {}) => new PrismaClient(options);
