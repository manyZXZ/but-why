// One operation, for tests that only look at what the tool says about the client.
import { open } from './client.mjs';

const prisma = open();
await prisma.order.findFirst().catch(() => {});
await prisma.$disconnect();
