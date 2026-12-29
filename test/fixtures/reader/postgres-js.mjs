// An app on postgres.js. `WAY`: how it gets to its database. "// <name>" marks the line of a query.
import http from 'node:http';
import net from 'node:net';
import pg from 'pg';
import { cert } from '../../support/certificate.mjs';
import postgres from '../postgres-js.mjs';

const { DATABASE_URL, WAY = 'url', WRONG_PORT } = process.env;
const { hostname, port, username, password, pathname } = new URL(DATABASE_URL);
const settings = { host: hostname, port: Number(port), username, password, database: pathname.slice(1), max: 2, onnotice() {} };
const elsewhere = { ...settings, port: Number(WRONG_PORT) };
const calls = [];
let shared;
const ways = {
  url: () => [DATABASE_URL, { max: 2, onnotice() {} }],
  localhost: () => [{ ...settings, host: 'localhost' }],
  'password function': () => [{ ...settings, password: async () => password }],
  'second host': () => [{ ...settings, host: [hostname, hostname], port: [Number(WRONG_PORT), Number(port)] }],
  tls: () => [{ ...settings, host: 'localhost', ssl: { ca: cert } }],
  'socket function': () => [{ ...elsewhere, socket: () => (calls.push('called'), net.connect(port, hostname)) }],
  'socket promise': () => [{ ...elsewhere, socket: async () => net.connect(port, hostname) }],
  'one socket': () => [{ ...elsewhere, max: 1, socket: () => (calls.push('called'), shared ??= net.connect(port, hostname)) }],
  'own types': () => [{ ...settings, prepare: false, transform: { ...postgres.camel, value: (value) => (typeof value === 'string' ? value.toUpperCase() : value) },
    types: { number: { to: 23, from: [23, 25], serialize: String, parse: (text) => `<${text}>` } }, connection: { application_name: 'the app', search_path: 'public' } }],
};
const sql = postgres(...ways[WAY]());
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
const coins = async (from = sql) => (await from`select id, coins from users where id = ${'u1'}`)[0]; // read

const readers = [];                                          // of `add`, until both have read

const routes = {
  read: () => coins(),
  // Two of these at once: the second one never sees what the first one wrote.
  add: async (n) => {
    const before = await coins();
    await new Promise((resolve) => { if (readers.push(resolve) === 2) for (const goOn of readers.splice(0)) goOn(); });
    await sql`update users set coins = ${before.coins + n} where id = ${'u1'}`; // add
    return coins();
  },
  set: async (n) => (await sql.begin((tx) => tx`update users set coins = ${n} where id = ${'u1'} returning id, coins`))[0], // set
  'set-by-pg': async (n) => (await pool.query('update users set coins = $1 where id = $2 returning id, coins', [n, 'u1'])).rows[0], // set by pg
  // Answers with a value that is taken back.
  fail: async (n) => {
    let row;
    await sql.begin(async (tx) => {
      [row] = await tx`update users set coins = ${n} where id = ${'u1'} returning id, coins`; // fail
      throw new Error('taken back');
    }).catch(() => {});
    return row;
  },
  hold: async () => {
    await sql.begin(async (tx) => {
      await tx`update users set coins = 999 where id = ${'u1'}`;
      await new Promise((resolve) => { routes.release = async () => resolve(); });
    });
  },
  calls: () => calls,
};

http.createServer(async (request, response) => {
  const { pathname: path, searchParams } = new URL(request.url, 'http://localhost');
  try {
    const answer = await routes[path.slice(1)](Number(searchParams.get('n')));
    response.setHeader('content-type', 'application/json').end(JSON.stringify(answer ?? null));
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
}).listen(process.env.PORT, '127.0.0.1');
