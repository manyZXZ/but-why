// An app whose pool has one connection. `/hold` leaves it inside an open transaction, `/renew` lets go of it.
import http from 'node:http';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
let held = null;

const routes = {
  async hold() {
    held = await pool.connect();
    await held.query('begin');
    await held.query('update users set coins = 999 where id = $1', ['u1']);
  },
  async release() {
    await held.query('rollback');
    held.release();
    held = null;
  },
  renew: async () => (await pool.connect()).release(true),
  coins: async () => (await (held ?? pool).query('select coins from users where id = $1', ['u1'])).rows[0].coins,
};

http.createServer(async (request, response) => {
  try {
    response.end(JSON.stringify(await routes[request.url.slice(1)]() ?? null));
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
}).listen(process.env.PORT, '127.0.0.1');
