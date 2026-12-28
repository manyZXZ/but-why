// An app that makes many clients, as one for each request or for each tenant. `client`: its name, it is made when it is new. `to`: which
// of the ADDRESSES it gets. `other`: with other models. `port`: its sockets come from a function that leads there. `parts`: a number. A
// function gives the password, as with the tokens of a cloud, and the client has a pool and a name of its own. `really`, `numbered`: see
// client.mjs. `raw`: it asks with SQL in a batch. `end`: it is used once. `later`, `waited`: what waits for two
// minutes and which long waits are over, in a test that has put them there.
import http from 'node:http';
import net from 'node:net';
import { openAt, ways } from './client.mjs';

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

async function settingsOf(address, { other, port, parts, really, numbered }) {
  return {
    ...(other ? { Client: (await import('./generated/other/index.js')).PrismaClient } : {}),
    ...(port ? { stream: () => connected(Number(port)) } : {}),
    ...(parts ? partsOf(address, Number(parts)) : {}),
    ...(really ? { really: addresses[really] } : {}),
    ...(numbered ? { numbered } : {}),
  };
}

async function ask(client, raw) {
  if (!raw) return client.user.findUnique({ where: { id: 'u1' } });
  const [, [row]] = await client.$transaction([client.$queryRawUnsafe('SELECT 1 AS one'), client.$queryRawUnsafe('SELECT id, coin_balance AS coins FROM users WHERE id = $1', 'u1')]);
  return row;
}

const routes = {
  async coins({ client: name, to, end, raw, ...asked }) {
    if (!clients.has(name)) clients.set(name, openAt(addresses[to], await settingsOf(addresses[to], asked)));
    const client = clients.get(name);
    try {
      return (await ask(client, raw)).coins;
    } finally {
      if (end) await routes.end({ client: name });
    }
  },
  end: ({ client: name }) => clients.get(name).$disconnect(),
  connect: ({ client: name }) => clients.get(name).$connect(),
  resting: () => later.length,
  waited: () => waited,
  later() { for (const run of later.splice(0)) run(); },
  point({ way, to }) { ways[way].point(addresses[to]); },
  async make({ client: name, way, connect }) {
    clients.set(name, ways[way].make());
    if (connect) await clients.get(name).$connect();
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
