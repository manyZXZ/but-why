// WAY `script`: one query, then the end. `paused`: stops in a debugger while the answer to the tool's question is on its way.
// `serve`: reads the coins, and `/hold` leaves its only connection inside an open transaction.
import http from 'node:http';
import mysql from 'mysql2';

const { WAY, MYSQL_URL: uri, PORT } = process.env;
if (WAY === 'script') {
  const pool = mysql.createPool({ uri }).promise();
  await pool.query('update users set coins = coins where id = ?', ['u1']);
  await pool.end();
  const end = performance.now();
  process.on('exit', () => console.log(performance.now() - end));
}
if (WAY === 'paused') {
  const { askMysql } = await import('../../../dist/preload/mysql-reader.js');
  const app = mysql.createConnection({ uri }), { prototype } = Object.getPrototypeOf(app.constructor), { query } = prototype;
  prototype.query = function (...args) {
    const answer = query.apply(this, args);
    if (String(args[0]).includes('coins from users')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
    return answer;
  };
  await app.promise().query('select 1');
  await askMysql(app, app.config.database, false)('select coins from users', []).catch(() => {});
  app.destroy();
}
if (WAY === 'serve') {
  const pool = mysql.createPool({ uri, connectionLimit: 1 }).promise();
  let held = null;
  const routes = {
    async hold() {
      held = await pool.getConnection();
      await held.query('begin');
      await held.query('update users set coins = 999 where id = ?', ['u1']);
    },
    async release() {
      await held.query('rollback');
      held.release();
      held = null;
    },
    coins: async () => (await (held ?? pool).query('select id, coins from users where id = ?', ['u1']))[0][0].coins,
  };
  http.createServer(async (request, response) => {
    try {
      response.end(JSON.stringify(await routes[request.url.slice(1)]() ?? null));
    } catch (error) {
      response.writeHead(500).end(String(error));
    }
  }).listen(PORT, 'localhost');
}
