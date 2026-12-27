// An app that reaches its databases through sockets of its own, as with the connector of Google Cloud SQL. Its pools have
// the same settings, and those name the usual place. `INSTANCES`: the ports where the databases really are.
// `WAY`: what it gives `pg` as `stream`: a function that opens a socket, a function that has one for all, or a socket.
import http from 'node:http';
import net from 'node:net';
import pg from 'pg';

const { INSTANCES, PORT, WAY } = process.env;
const [first, second] = INSTANCES.split(' ').map(Number);
const calls = [];

function open(port) {
  const socket = net.connect(port, '127.0.0.1');
  // `pg` calls it and waits for the event, but the socket is on its way already or even there.
  socket.connect = () => {
    if (!socket.connecting) setImmediate(() => socket.emit('connect'));
    return socket;
  };
  return socket;
}
const ways = {
  connector: (port) => function (...args) {
    calls.push([this.constructor.name, args.map((arg) => Object.keys(arg))]);
    return open(port);
  },
  shared(port) {
    let socket;
    return () => {
      calls.push('shared');
      return socket ??= open(port);
    };
  },
  socket: open,
};
const poolOf = (port) => new pg.Pool({ stream: ways[WAY](port), max: 1 });
const pools = { first: poolOf(first), second: second && poolOf(second), usual: new pg.Pool({ max: 1 }) };
const read = async (pool) => (await pool.query('select id, coins from users where id = $1', ['u1'])).rows[0];

const routes = {
  '/write-first': () => pools.first.query('update users set coins = 11 where id = $1', ['u1']), // WRITE:first
  '/write-second': () => pools.second.query('update users set coins = 22 where id = $1', ['u1']), // WRITE:second
  '/write-usual': () => pools.usual.query('update users set coins = 33 where id = $1', ['u1']), // WRITE:usual
  '/read-first': () => read(pools.first),
  '/read-second': () => read(pools.second),
  '/read-usual': () => read(pools.usual),
  // What a development server does after an edit: the module that makes the pool runs again.
  '/edit': () => { pools.first = poolOf(first); },
  '/calls': () => calls,
};

http.createServer(async (request, response) => {
  try {
    const answer = await routes[request.url]();
    response.setHeader('content-type', 'application/json').end(JSON.stringify(answer ?? null));
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
}).listen(PORT, '127.0.0.1');
