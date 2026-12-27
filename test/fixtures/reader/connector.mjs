// An app behind a connector, as the one of Google Cloud SQL: `pg` is handed a connected socket, and its own settings still name the usual place.
import net from 'node:net';
import pg from 'pg';

const { INSTANCE_PORT } = process.env;
const pool = new pg.Pool({ stream: () => {
  const socket = net.connect(Number(INSTANCE_PORT), '127.0.0.1');
  socket.connect = () => socket;                             // `pg` may call it, but the socket is on its way already
  return socket;
} });
const { rows: [{ coins }] } = await pool.query('select coins from users');
await new Promise((resolve) => setTimeout(resolve, 1_000));
await pool.end();
console.log(coins);
