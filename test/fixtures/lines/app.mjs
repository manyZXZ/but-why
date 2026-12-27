// An app whose queries go through helpers. The mark at the end of a line names the place where its query belongs.
import http from 'node:http';
import { one, own, query, sql, timed } from './lib/db.mjs';
import { change, load } from './lib/players.mjs';

const routes = {
  async query(id) {
    await query('update players set coins = coins - 30 where id = $1', [id]); // query pays
    await query('insert into orders (player_id, price) values ($1, 30)', [id]); // query orders
    await query('select id, coins from players where id = $1', [id]); // query reads
  },
  async timed(id) {
    await timed('update players set coins = coins - 30 where id = $1', [id]); // timed pays
    await timed('insert into orders (player_id, price) values ($1, 30)', [id]); // timed orders
    await timed('select id, coins from players where id = $1', [id]); // timed reads
  },
  async own(id) {
    await own('update players set coins = coins - 30 where id = $1', [id]); // own pays
    await own('insert into orders (player_id, price) values ($1, 30)', [id]); // own orders
    await own('select id, coins from players where id = $1', [id]); // own reads
  },
  async sql(id) {
    await sql`update players set coins = coins - 30 where id = ${id}`; // sql pays
    await sql`insert into orders (player_id, price) values (${id}, 30)`; // sql orders
    await sql`select id, coins from players where id = ${id}`; // sql reads
  },
  async one(id) {
    await one('update players set coins = coins - 30 where id = $1', [id]); // one pays
    await one('insert into orders (player_id, price) values ($1, 30)', [id]); // one orders
    await one('select id, coins from players where id = $1', [id]); // one reads
  },
  rename: (id) => change(id, { name: 'New' }),
  refill: (id) => change(id, { name: 'Full', coins: 100 }),
  withOrders: () => load(true),
  withoutOrders: () => load(false),
  async header(id) {
    return (await query('select id, coins from players where id = $1', [id])).rows; // header
  },
  async buy(id) {
    await query('update players set coins = 70 where id = $1', [id]); // buy
  },
  async wallet(id) {
    return (await query('select id, coins from players where id = $1', [id])).rows; // wallet
  },
};

http.createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://localhost');
  try {
    response.end(JSON.stringify(await routes[pathname.slice(1)](searchParams.get('id')) ?? null));
  } catch (error) {
    response.writeHead(500).end(error.stack);
  }
}).listen(Number(process.env.PORT), '127.0.0.1');
