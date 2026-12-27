// The text of a query stands in other places than the call that sends it.
import { many, pool, run } from './lib/two.mjs';

const PLAYERS = 'select id, coins from players';
const texts = {
  rich: `${PLAYERS} where coins > $1`,
  rename: `
    update players
    set name = $2
    where id = $1`,
};

/** A repository with a helper of its own, in the same class. */
class Players {
  static BY_ID = 'select id, name, coins from players where id = $1';

  async query(text, params) {
    const { rows } = await pool.query(text, params); // not 'select id from players where id > $1'
    return rows;
  }

  async find(id) {
    return await this.query(Players.BY_ID, [id]); // 3
  }

  async after(id) {
    return await this.query('select id from players where id > $1', [id]); // 4
  }
}

/** Everything in one function, as in a plugin of Fastify. */
function routes() {
  const send = async (text, params) => (await pool.query(text, params)).rows;
  return {
    top: async () => await send('select max(coins) from players'), // 6
    async change(changes) {
      const columns = Object.keys(changes).map((name, i) => `${name} = $${i + 2}`);
      const text = `update players set ${columns} where id = $1`;
      return await send(text, [1, ...Object.values(changes)]); // 5
    },
  };
}

const rich = async () => await many(texts.rich, [10]); // 1
const rename = async () => await run(texts.rename, [1, 'Ada']); // 2

const players = new Players();
await rich();
await rename();
await players.find(1);
await players.after(1);
await routes().change({ name: 'Eve', coins: 7 });
await routes().top();
await pool.end();
process.stdout.write('null');
