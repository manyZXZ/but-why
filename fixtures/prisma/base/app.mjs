// A server whose routes are the cases of test/integration/prisma.test.mjs. A mark at the end of a line names it for the test.
import { AsyncResource } from 'node:async_hooks';
import http from 'node:http';
import { createRequire } from 'node:module';
import { open, Prisma, typed } from './client.mjs';
import mistakes from './mistakes.cjs';

const seven = Prisma.prismaVersion.client.startsWith('7');
const prisma = open();
const minimal = open({ errorFormat: 'minimal' });
const pretty = open({ errorFormat: 'pretty' });

const setName = (client, id, name) => client.user.update({ where: { id }, data: { name } });
const setNameRaw = (client, id, name) => client.$executeRaw`UPDATE users SET name = ${name} WHERE id = ${id}`;
const taken = (client) => client.user.create({ data: { id: 'u39', email: 'taken' } });
const swallow = (promise) => promise.catch(() => {});
const stop = () => { throw new Error('stop'); };

/** Each writes `name` as the name of some users. The test compares what the database kept with what the events say. */
const cases = {
  'commit': (name) => prisma.$transaction(async (tx) => { await setName(tx, 'u1', name); }),
  'the app throws': (name) => prisma.$transaction(async (tx) => {
    await setName(tx, 'u1', name);
    stop();
  }),
  'P2002 swallowed': (name) => prisma.$transaction(async (tx) => {
    await setName(tx, 'u1', name);
    await swallow(taken(tx));
  }),
  'a CHECK of the table fails, swallowed': (name) => prisma.$transaction(async (tx) => {
    await setName(tx, 'u1', name);
    await swallow(tx.user.update({ where: { id: 'u2' }, data: { coins: -5000 } }));
  }),
  'raw SQL that fails, swallowed': (name) => prisma.$transaction(async (tx) => {
    await setName(tx, 'u1', name);
    await swallow(tx.$executeRawUnsafe('UPDAT users'));
  }),
  'P2025 swallowed': (name) => prisma.$transaction(async (tx) => {
    await setName(tx, 'u1', name);
    await swallow(setName(tx, 'nobody', name));
  }),
  'P2018 swallowed': (name) => prisma.$transaction(async (tx) => {
    await setName(tx, 'u1', name);
    await swallow(tx.user.update({ where: { id: 'u1' }, data: { orders: { connect: [{ id: -1 }] } } }));
  }),
  'a wrong field, swallowed': (name) => prisma.$transaction(async (tx) => {
    await setName(tx, 'u1', name);
    await swallow(tx.user.update({ where: { id: 'u1' }, data: { nofield: 1 } }));
  }),
  'too slow, then more work': (name) => prisma.$transaction(async (tx) => {
    await setName(tx, 'u1', name);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await Promise.all([setName(tx, 'u2', name), setName(tx, 'u3', name)]);
  }, { timeout: 100 }),
  'too slow': (name) => prisma.$transaction(async (tx) => {
    await setName(tx, 'u1', name);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }, { timeout: 100 }),
  'a write after the end': async (name) => {
    const ended = await prisma.$transaction(async (tx) => {
      await setName(tx, 'u1', name);
      return { tx };
    });
    await swallow(setName(ended.tx, 'u2', name));
  },
  'savepoint by hand': (name) => prisma.$transaction(async (tx) => {
    await setName(tx, 'u1', name);
    await tx.$executeRawUnsafe('SAVEPOINT "My ""point"');
    await setName(tx, 'u2', name);
    await swallow(taken(tx));
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT "My ""point"');
    await setName(tx, 'u3', name);
  }),
  'savepoint by hand, never used': (name) => prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('savepoint Later;');
    await setName(tx, 'u1', name);
    await swallow(taken(tx));
  }),
  'array': (name) => prisma.$transaction([setName(prisma, 'u1', name), setName(prisma, 'u2', name)]),
  'array, last one fails': (name) => prisma.$transaction([setName(prisma, 'u1', name), setName(prisma, 'u2', name), taken(prisma)]),
  'array, one in the middle fails': (name) => prisma.$transaction([setName(prisma, 'u1', name), taken(prisma), setName(prisma, 'u2', name)]),
  'array, a missing row': (name) => prisma.$transaction([setName(prisma, 'u1', name), setName(prisma, 'nobody', name)]),
  'array, a wrong field': (name) => prisma.$transaction([
    setName(prisma, 'u1', name), prisma.user.update({ where: { id: 'u2' }, data: { nofield: 1 } })]),
  'array behind a slow extension': (name) => {
    const slow = prisma.$extends({ query: { user: { async update({ args, query }) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return query(args);
    } } } });
    return slow.$transaction([setName(slow, 'u1', name), slow.user.findFirst(), setName(slow, 'u2', name)]);
  },
  'two at once, one fails': (name) => Promise.all([
    prisma.$transaction(async (tx) => { await setName(tx, 'u1', name); }),
    swallow(prisma.$transaction(async (tx) => {
      await setName(tx, 'u2', name);
      stop();
    })),
  ]),
};
if (seven) Object.assign(cases, {
  'inner one ends, outer one throws': (name) => prisma.$transaction(async (outer) => {
    await outer.$transaction(async (inner) => { await setName(inner, 'u1', name); });
    stop();
  }),
  'inner one throws, outer one goes on': (name) => prisma.$transaction(async (outer) => {
    await setName(outer, 'u1', name);
    await swallow(outer.$transaction(async (inner) => {
      await setName(inner, 'u2', name);
      await swallow(taken(inner));
      stop();
    }));
    await setName(outer, 'u3', name);
  }),
  'inner one swallows P2002, outer one goes on': (name) => prisma.$transaction(async (outer) => {
    await setName(outer, 'u1', name);
    await swallow(outer.$transaction(async (inner) => {
      await setName(inner, 'u2', name);
      await swallow(taken(inner));
    }));
    await setName(outer, 'u3', name);
  }),
  'innermost one swallows P2002, the others go on': (name) => prisma.$transaction(async (outer) => {
    await setName(outer, 'u1', name);
    await swallow(outer.$transaction(async (middle) => {
      await setName(middle, 'u2', name);
      await swallow(middle.$transaction(async (inner) => {
        await setName(inner, 'u3', name);
        await swallow(taken(inner));
      }));
      await setName(middle, 'u4', name);
    }));
    await setName(outer, 'u5', name);
  }),
  'inner one too slow': (name) => prisma.$transaction(async (outer) => {
    await setName(outer, 'u1', name);
    await outer.$transaction(async (inner) => {
      await setName(inner, 'u2', name);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
  }, { timeout: 100 }),
  'three levels, the middle one throws': (name) => prisma.$transaction(async (outer) => {
    await swallow(outer.$transaction(async (middle) => {
      await setName(middle, 'u1', name);
      await middle.$transaction(async (inner) => { await setName(inner, 'u2', name); });
      stop();
    }));
    await setName(outer, 'u3', name);
  }),
  'inner one next to other work': (name) => prisma.$transaction(async (outer) => {
    await Promise.all([outer.$transaction(async (inner) => { await setName(inner, 'u1', name); }), setName(outer, 'u2', name)]);
    await setName(outer, 'u3', name);
  }),
  'raw, commit': (name) => prisma.$transaction(async (tx) => { await setNameRaw(tx, 'u1', name); }),
  'raw, the app throws': (name) => prisma.$transaction(async (tx) => {
    await setNameRaw(tx, 'u1', name);
    stop();
  }),
  'raw in an array': (name) => prisma.$transaction([setNameRaw(prisma, 'u1', name), setName(prisma, 'u2', name)]),
  'raw in an array that fails later': (name) => prisma.$transaction([setNameRaw(prisma, 'u1', name), setName(prisma, 'u2', name), taken(prisma)]),
  'raw, inner one throws, outer one goes on': (name) => prisma.$transaction(async (outer) => {
    await swallow(outer.$transaction(async (inner) => {
      await setNameRaw(inner, 'u1', name);
      stop();
    }));
    await setNameRaw(outer, 'u2', name);
  }),
  'raw, savepoint by hand': (name) => prisma.$transaction(async (tx) => {
    await setNameRaw(tx, 'u1', name);
    await tx.$executeRawUnsafe('SAVEPOINT a');
    await setNameRaw(tx, 'u2', name);
    await tx.$executeRawUnsafe('ROLLBACK TO a');
  }),
});

class Users {
  constructor(client) { this.client = client; }

  first(id) {
    return this.client.user.findFirst({ where: { id } }); // method
  }
}

const units = prisma.$extends({ result: { user: { coins: { needs: { coins: true }, compute: (user) => user.coins / 100 } } } });
const softDelete = prisma.$extends({ query: { user: { delete: ({ args }) => prisma.user.update({ ...args, data: { name: 'deleted' } }) } } });
const inCents = prisma.$extends({ query: { user: { update: ({ args, query }) => query({ ...args, data: { coins: args.data.coins * 100 } }) } } });
let middleware;
if (prisma.$use) {
  middleware = open();
  middleware.$use(({ action, args, ...rest }, next) =>
    next({ ...rest, ...(action === 'delete' ? { action: 'update', args: { ...args, data: { name: 'deleted' } } } : { action, args }) }));
}

const nameById = typed('SELECT name FROM users WHERE id = $1');
const beforeAnyRequest = prisma.user.findUnique({ where: { id: 'u1' } }); // early
const worker = new AsyncResource('worker');

let group = null;
/** Lets requests go on at the same moment, once `count` of them are here. */
function together(count) {
  group ??= { missing: count, ...Promise.withResolvers() };
  const { promise, resolve } = group;
  if (--group.missing === 0) {
    group = null;
    resolve();
  }
  return promise;
}

const routes = {
  find: ({ id }) => prisma.user.findUnique({ where: { id } }),
  early: () => beforeAnyRequest,
  queued: ({ id }) => {
    const query = prisma.user.findFirst({ where: { id } }); // queued
    return worker.runInAsyncScope(() => query.then((user) => user));
  },
  case: ({ name, tag }) => cases[name](tag).then(() => 'fine', (error) => error.code ?? error.message),

  returned: ({ id }) => returned(id),
  rawReturned: ({ id }) => rawReturned(id),
  rawBatch: ({ id }) => prisma.$transaction([
    prisma.user.findUnique({ where: { id } }),
    prisma.$executeRaw`UPDATE users SET name = 'raw' WHERE id = ${id}`, // rawBatch
  ]),
  typed: ({ id }) => prisma.$queryRawTyped(nameById(id)), // typed
  unsafe: ({ id }) => prisma.$queryRawUnsafe('SELECT name FROM users WHERE id = $1', id), // unsafe
  minimal: ({ id }) => viaMinimal(id),
  method: ({ id }) => new Users(prisma).first(id),
  stored: async () => {
    const query = prisma.user.count(); // stored
    await new Promise((resolve) => setTimeout(resolve, 5));
    return query;
  },
  extended: async ({ id }) => {
    const client = prisma.$extends({ query: { user: { findFirst: ({ args, query }) => query(args) } } });
    return client.user.findFirst({ where: { id } }); // extended
  },
  inTransaction: ({ id }) => prisma.$transaction(async (tx) => {
    await tx.user.findFirst({ where: { id } }); // inTransaction
  }),

  softDelete: ({ id }) => softDelete.user.delete({ where: { id } }),
  middleware: ({ id }) => middleware.user.delete({ where: { id } }),
  units: ({ id }) => units.user.findUnique({ where: { id }, select: { id: true, coins: true } }),
  cents: ({ id }) => inCents.user.update({ where: { id }, data: { coins: 2 }, select: { id: true, coins: true } }),
  chained: () => prisma.order.findUnique({ where: { id: 1 } }).user(),
  chainedList: ({ id }) => prisma.user.findUnique({ where: { id } }).orders({ where: { id: { lt: 4 } }, select: { id: true } }),
  many: () => prisma.order.findMany({ orderBy: { id: 'asc' } }),
  noArguments: () => prisma.user.findMany(),
  nested: () => prisma.user.findMany({ where: { id: { in: ['u0', 'u1'] } }, include: { orders: true }, orderBy: { id: 'asc' } }),
  manyIds: () => prisma.order.findMany({ where: { id: { in: Array.from({ length: 1000 }, (_, i) => i + 1) } }, take: 1 }),
  write: ({ id }) => prisma.user.update({ where: { id }, select: { id: true },
    data: { price: new Prisma.Decimal('19.90'), big: 5n, createdAt: new Date('2026-01-02T03:04:05.006Z'), role: 'ADMIN',
      meta: { set: { increment: 1 } }, tags: ['z'], photo: Buffer.from([1]), bio: 'y'.repeat(3000), coins: { decrement: 30 } } }),
  fieldNamedData: async ({ id }) => {
    const orders = { createMany: { data: [{ id: 901, total: 1, data: { b: 1 } }] },
      update: { where: { id: 901 }, data: { data: { c: 1 }, total: 2 } } };
    await prisma.order.update({ where: { id: 300 }, data: { data: { a: 1 }, total: 3 } });
    return prisma.user.update({ where: { id }, data: { orders }, select: { orders: { where: { id: 901 }, select: { data: true, total: true } } } });
  },
  rawObject: ({ id }) => prisma.$queryRaw`SELECT ${{ __proto__: null, id, big: 5n }}::jsonb AS "value"`,
  mistake: ({ name, format }) => swallow(mistakes[name](format === 'pretty' ? pretty : minimal)),
  invalidDate: () => swallow(prisma.user.findFirst({ where: { createdAt: new Date('nonsense') } })).then(() => 'fine'),
  raw: ({ id }) => prisma.$queryRaw`SELECT id, coin_balance FROM users WHERE id = ${id}`,
};

function returned(id) {
  return prisma.user.update({ where: { id }, data: { name: 'returned' } }); // returned
}

function rawReturned(id) {
  return prisma.$queryRaw`SELECT id FROM users WHERE id = ${id}`; // rawReturned
}

function viaMinimal(id) {
  return minimal.user.update({ where: { id }, data: { name: 'minimal' } }); // minimal
}

if (seven) {
  const { Pool } = createRequire(import.meta.url)('pg');
  const own = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  const audited = prisma.$extends({ query: { user: { async update({ args, query }) {
    await own.query('SELECT $1::text AS audited', [args.where.id]); // own
    return query(args);
  } } } });
  const sameText = (client, id) => client.$queryRaw`SELECT id, name FROM users WHERE id = ${id}`;
  const sameDate = (client, id) => client.$queryRaw`SELECT ${new Date(Date.UTC(2026, 0, 1 + Number(id), 4, 5, 6, 789))}::timestamp AS "when"`;

  Object.assign(routes, {
    audited: ({ id }) => audited.user.update({ where: { id }, data: { name: 'audited' } }),
    oneTick: async ({ id }) => {
      await together(2);
      return id === 'u1' ? setNameRaw(prisma, id, 'one tick') : setName(prisma, id, 'one tick');
    },
    same: async ({ id, how }) => {
      await together(6);
      if (how === 'outside') return sameText(prisma, id);
      if (how === 'array') return prisma.$transaction([sameText(prisma, id), prisma.user.count()]);   // for one query alone, Prisma sends no BEGIN
      return prisma.$transaction(async (tx) => {
        await sameText(tx, id);
        await sameText(tx, id);
      });
    },
    batches: async ({ id, what }) => {
      await together(12);
      const query = what === 'date' ? sameDate(prisma, id) : sameText(prisma, id);
      const model = () => prisma.user.findFirst();
      return prisma.$transaction(Number(id.replace('u', '')) % 2 ? [model(), model(), model(), query] : [query]);
    },
  });
}

http.createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://a');
  try {
    const result = await routes[pathname.slice(1)](Object.fromEntries(searchParams));
    response.end(JSON.stringify(result, (_key, value) => (typeof value === 'bigint' ? String(value) : value)) ?? 'null');
  } catch (error) {
    response.writeHead(500).end(String(error?.stack ?? error));
  }
}).listen(process.env.PORT, '127.0.0.1');
