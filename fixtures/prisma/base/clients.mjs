// An app that makes many clients, as one for each request or for each tenant. `client`: its name, it is made when it is new. `to`: which
// of the ADDRESSES it gets. `other`: with other models. `port`: its sockets come from a function that leads there. `parts`: a number. A
// function gives the password, as with the tokens of a cloud, and the client has a pool and a name of its own. `end`: it is used once.
import http from 'node:http';
import net from 'node:net';
import { open, openAt } from './client.mjs';

const addresses = process.env.ADDRESSES.split(' ');
const clients = new Map();

function connected(port) {
  const socket = net.connect(port, '127.0.0.1');
  socket.connect = () => socket;
  return socket;
}

function partsOf(address, n) {
  const { hostname: host, port, username: user, password, pathname } = new URL(address);
  return { connectionString: undefined, host, port: Number(port), user, database: pathname.slice(1), password: async () => password,
    max: n, application_name: `request ${n}`, onConnect() {} };
}

async function settingsOf(address, { other, port, parts }) {
  return {
    ...(other ? { Client: (await import('./generated/other/index.js')).PrismaClient } : {}),
    ...(port ? { stream: () => connected(Number(port)) } : {}),
    ...(parts ? partsOf(address, Number(parts)) : {}),
  };
}

const routes = {
  async coins({ client: name, to, end, ...asked }) {
    if (!clients.has(name)) clients.set(name, openAt(addresses[to], await settingsOf(addresses[to], asked)));
    const client = clients.get(name);
    try {
      return (await client.user.findUnique({ where: { id: 'u1' } })).coins;
    } finally {
      if (end) await routes.end({ client: name });
    }
  },
  end: ({ client: name }) => clients.get(name).$disconnect(),
  /** The address stands in the variable only while the client is made. */
  async make({ client: name, to }) {
    process.env.DATABASE_URL = addresses[to];
    clients.set(name, open());
    await clients.get(name).$connect();
  },
  forget() {
    clients.clear();
    setInterval(gc, 100);
  },
};

http.createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://a');
  try {
    response.end(JSON.stringify(await routes[pathname.slice(1)](Object.fromEntries(searchParams)) ?? null));
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
}).listen(process.env.PORT, '127.0.0.1');
