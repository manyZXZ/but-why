// A small app as an AI writes it: one helper that reads, one that writes, and one table that is written.
import { many, pool, run } from './lib/two.mjs';

async function buy() {
  const [player] = await many('select coins from players where id = $1', [1]); // 2
  await run('update players set coins = $2 where id = $1', [1, player.coins - 30]); // 3
}

async function reward() {
  await run('update players set coins = coins + 100 where id = $1', [1]); // 4
}

async function me() {
  return await many('select id, coins from players where id = $1', [1]); // 1
}

await me();
await buy();
await reward();
await pool.end();
process.stdout.write('null');
