// Prints everything an app can see of Prisma. The test runs it with and without the tool.
import { inspect } from 'node:util';
import { open, Prisma } from './client.mjs';

const seen = [];
const unhandled = [];
process.on('unhandledRejection', (error) => unhandled.push(error.code ?? error.name));
// The position inside Prisma's own files moves with the text the tool adds there.
const say = (name, value) => seen.push([name, inspect(value, { depth: 6 }).replaceAll(/((?:library|client)\.js:\d+):\d+/g, '$1')]);
/** Gives up after 10 seconds: then what is printed differs. */
async function until(condition) {
  for (const end = Date.now() + 10_000; !condition() && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 10));
}

for (const errorFormat of ['colorless', 'minimal']) {
  const prisma = open({ errorFormat, log: [{ emit: 'event', level: 'query' }] });
  let queries = 0;
  let computed = 0;
  let marks = 0;
  let mark;
  prisma.$on('query', ({ query }) => {
    if (query.includes('AS mark')) mark = query;
    else queries++;
  });
  /** Query events come later than results, but in order. */
  const allQueries = async () => {
    const text = `SELECT ${++marks} AS mark`;
    await prisma.$queryRawUnsafe(text);
    await until(() => mark?.startsWith(text));
    return queries;
  };
  const count = async (name, run) => {
    const before = await allQueries();
    say(name, await run());
    say(`${name}: queries`, await allQueries() - before);
  };
  const fails = async (name, run) => {
    try {
      say(name, await run());
    } catch (error) {
      say(name, { name: error.constructor.name, known: error instanceof Prisma.PrismaClientKnownRequestError, code: error.code, meta: error.meta,
        keys: Object.keys(error), message: error.message, stack: error.stack });
    }
  };

  await prisma.user.findFirst();
  await count('20 at once', () => Promise.all(Array.from({ length: 20 }, (_, n) =>
    prisma.user.findUnique({ where: { id: `u${n}` }, select: { id: true } }))));
  await count('Decimal, BigInt, Date', () => prisma.user.findUnique({ where: { id: 'u8' }, select: { price: true, big: true, createdAt: true } }));
  await count('raw', () => prisma.$queryRaw`SELECT big, price, created_at FROM users WHERE id = ${'u8'}`);
  await count('never awaited', async () => void prisma.user.update({ where: { id: 'u8' }, data: { name: 'never' } }));
  await count('awaited twice', async () => {
    const query = prisma.user.findUnique({ where: { id: 'u8' }, select: { name: true } });
    return [await query, await query, Object.prototype.toString.call(query), Object.keys(query)];
  });
  await count('$transaction([..])', () => prisma.$transaction([
    prisma.user.update({ where: { id: 'u8' }, data: { coins: { increment: 1 } }, select: { id: true } }),
    prisma.$executeRaw`UPDATE users SET name = 'x' WHERE id = 'u9'`,
    prisma.order.count(),
  ]));

  await fails('P2002', () => prisma.user.create({ data: { id: 'u8', email: 'x' } }));
  await fails('P2025', async () => { await prisma.user.update({ where: { id: 'nobody' }, data: { coins: 1 } }); });
  await fails('findUniqueOrThrow', () => prisma.user.findUniqueOrThrow({ where: { id: 'nobody' } }));
  await fails('a wrong field', () => prisma.user.findMany({ where: { nofield: 1 } }));
  await fails('raw SQL that fails', () => prisma.$queryRaw`SELECT * FROM nothing`);
  await fails('$transaction([..]) that fails', () => prisma.$transaction([
    prisma.user.update({ where: { id: 'u8' }, data: { name: 'lost' } }), prisma.user.create({ data: { id: 'u8', email: 'x' } })]));
  await fails('$transaction that throws', () => prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: 'u8' }, data: { name: 'lost' } });
    throw new TypeError('mine');
  }));
  await fails('after these', () => prisma.user.findUnique({ where: { id: 'u8' }, select: { name: true } }));

  const extended = prisma.$extends({
    result: { user: { label: { needs: { id: true }, compute: (user) => `<${user.id} ${++computed}>` } } },
    query: { user: { findMany: async ({ args, query }) => (await query({ ...args, take: 2 })).map((user) => ({ ...user, more: true })) } },
  });
  await count('$extends', () => extended.user.findMany({ select: { id: true, label: true }, orderBy: { id: 'asc' } }));
  await count('$extends in $transaction', () => extended.$transaction((tx) => tx.user.findMany({ select: { label: true }, orderBy: { id: 'asc' } })));

  const create = () => prisma.user.create({ data: { id: 'u8', email: 'x' } });
  create();
  create().then(() => {});
  create().catch(() => {});
  (async () => { await create(); })();
  prisma.$transaction([create(), prisma.user.count()]).catch(() => {});
  await until(() => unhandled.length === 2);
  await allQueries();
  say('unhandled', unhandled.splice(0));
  await prisma.$disconnect();
}
console.log(JSON.stringify(seen));
