// Calls that fail, each with a value that the tool must not repeat. In CommonJS, Prisma also prints the code before the call.
const name = 'hunter22';

module.exports = {
  'a unique constraint': (db) => db.user.create({ data: { id: 'u39', email: 'taken', name } }),
  'a missing value': (db) => db.user.create({ data: { id: 'n1', name } }),
  'a foreign key': (db) => db.order.create({ data: { id: 950, total: 1, userId: name } }),
  'a wrong type': (db) => db.user.update({ where: { id: 'u1' }, data: { coins: 'many', name } }),
  'a create with many fields': (db) => db.user.create({
    data: { id: 'n1', email: 'n1', name, coins: 5, price: 1.5, big: 5n, role: 'ADMIN', createdAt: new Date(0), bio: 'I like tea.\n\n'.repeat(250),
      meta: { theme: 'dark' }, photo: Buffer.from([1]), tags: ['a', 'b'], orders: { create: [{ id: 951, total: 1 }] }, nofield: 1 },
  }),
  'a plain field in include': (db) => db.user.findMany({ where: { name }, include: { name: true } }),
  'a CHECK of the table': (db) => db.user.update({ where: { id: 'u2' }, data: { coins: -5000, name } }),
  'raw SQL, a wrong table': (db) => db.$queryRaw`SELECT * FROM nothing WHERE name = ${name}`,
  'raw SQL, a CHECK of the table': (db) => db.$executeRaw`UPDATE users SET coin_balance = -5000, name = ${name} WHERE id = 'u2'`,
  'raw SQL, a missing value': (db) => db.$executeRaw`INSERT INTO users (id, name) VALUES ('n1', ${name})`,
  'raw SQL, a unique constraint': (db) => db.$executeRaw`INSERT INTO users (id, email) VALUES ('n1', ${name}), ('n2', ${name})`,
};
