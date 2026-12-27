// These lines are no helpers, although the text of their queries changes.
import { pool } from './db.mjs';

export async function change(id, changes) {
  const sets = Object.keys(changes).map((name, i) => `${name} = $${i + 2}`);
  return pool.query(`update players set ${sets} where id = $1`, [id, ...Object.values(changes)]); // change
}

export async function load(withOrders) {
  return Promise.all([pool.query('select coins from players'), withOrders ? pool.query('select price from orders') : null]); // load
}
