// An app with one class for all models, and one function for all of its raw SQL. The mark at the end of a line names the place where its query belongs.
import http from 'node:http';
import { open } from './client.mjs';

const prisma = open();

class Repository {
  constructor(model) {
    this.model = model;
  }
  find(id) {
    return this.model.findUnique({ where: { id } });
  }
  async change(id, data) {
    return await this.model.update({ where: { id }, data });
  }
}
const users = new Repository(prisma.user), orders = new Repository(prisma.order);
const raw = (text, ...values) => prisma.$queryRawUnsafe(text, ...values);

const routes = {
  async find() {
    await users.find('u1'); // find user
    await orders.find(1); // find order
  },
  async change() {
    await users.change('u1', { coins: 20 }); // change user
    await orders.change(1, { total: 5 }); // change order
  },
  async raw() {
    await raw('SELECT id, coin_balance FROM users WHERE id = $1', 'u1'); // raw user
    await raw('SELECT id, total FROM orders WHERE id = $1', 1); // raw order
  },
  async batch() {
    await prisma.$transaction([prisma.user.findUnique({ where: { id: 'u1' } }), prisma.order.update({ where: { id: 1 }, data: { total: 6 } })]); // batch
  },
};

http.createServer(async (request, response) => {
  try {
    await routes[request.url.slice(1)]();
    response.end();
  } catch (error) {
    response.writeHead(500).end(String(error.stack));
  }
}).listen(process.env.PORT, '127.0.0.1');
