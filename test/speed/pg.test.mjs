import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { runScript } from '../support/app.mjs';
import { startPostgres } from '../support/postgres.mjs';
import { allowed } from '../support/speed.mjs';

let db;
before(async () => { db = await startPostgres(); });
after(() => db?.stop());

const median = (numbers) => numbers.sort((a, b) => a - b)[Math.floor(numbers.length / 2)];

test('1,000 queries: less than 1 ms extra each', async (t) => {
  const plain = [];
  const watched = [];
  const events = [];
  const env = { DATABASE_URL: db.url }, queries = () => events.filter((event) => event.t === 'sql').length;
  for (let round = 0; round < 5; round++) {
    plain.push(await runScript('many-queries.mjs', { env }));
    watched.push(await runScript('many-queries.mjs', { env, watch: true, events, enough: () => queries() >= (round + 1) * 1_200 }));
  }
  const [plainMs, watchedMs] = [median(plain), median(watched)];
  t.diagnostic(`${Math.round(plainMs)} ms without the tool, ${Math.round(watchedMs)} ms with it`);
  assert.equal(queries(), 5 * 1_200);
  assert.ok(watchedMs - plainMs < allowed(1000), `${watchedMs - plainMs} ms extra`);
});
