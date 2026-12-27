import { PrismaClient } from '../generated/prisma';

const globals = globalThis as unknown as { prisma?: PrismaClient };

export const prisma = globals.prisma ?? new PrismaClient();

if (process.env.NODE_ENV !== 'production') globals.prisma = prisma;
