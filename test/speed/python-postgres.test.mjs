import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sets } from '../../scripts/python.mjs';
import { startPostgres } from '../support/postgres.mjs';
import { noPython, python, runPython } from '../support/python.mjs';
import { allowed } from '../support/speed.mjs';

let db;
before(async () => { db = noPython ? null : await startPostgres(); });
after(() => db?.stop());

const median = (numbers) => numbers.sort((a, b) => a - b)[Math.floor(numbers.length / 2)];

for (const driver of ['psycopg', 'psycopg2']) test(`100 rows of 12 columns with ${driver}: less than 1 ms extra`, { skip: noPython }, async (t) => {
  sets.postgres = { 'psycopg[binary]': '3.3.11', 'psycopg-pool': '3.3.4', 'psycopg2-binary': '2.9.13' };                 // as in python-postgres.test.mjs
  await python('postgres');                                  // making the environment is not what is measured
  const plain = [], watched = [], events = [], env = { DATABASE_URL: db.url, DRIVER: driver };
  const ended = () => events.filter((event) => event.t === 'sql' && /as last/.test(event.text)).length;
  for (let round = 0; round < 5; round++) {
    plain.push(await runPython('python/many_rows.py', { set: 'postgres', env }));
    watched.push(await runPython('python/many_rows.py', { set: 'postgres', env, watch: true, events, enough: () => ended() > round }));
  }
  const [plainMs, watchedMs] = [median(plain), median(watched)];
  t.diagnostic(`${plainMs.toFixed(2)} ms without the tool, ${watchedMs.toFixed(2)} ms with it`);
  const { rows } = events.find((event) => event.t === 'sql' && /generate_series/.test(event.text));
  assert.deepEqual([rows.length, rows[0].length], [100, 12]);
  assert.ok(watchedMs - plainMs < allowed(1), `${watchedMs - plainMs} ms extra`);
});
