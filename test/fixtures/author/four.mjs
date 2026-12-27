// Four usual helpers, and each of them sends one single query.
import { own, pool, query, sql, timed } from '../lines/lib/db.mjs';

async function buy() {
  await query('update players set coins = coins - 30 where id = $1', [1]); // 1
}

async function reward() {
  await timed('update players set coins = coins + 10 where id = $1', [1]); // 2
}

async function gift() {
  await own('update players set coins = coins + 5 where id = $1', [1]); // 3
}

async function read() {
  return await sql`select coins from players where id = ${1}`; // 4
}

await buy();
await reward();
await gift();
await read();
await pool.end();
process.stdout.write('null');
