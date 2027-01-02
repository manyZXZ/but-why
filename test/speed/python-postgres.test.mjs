import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startPostgres } from '../support/postgres.mjs';
import { noPython, python, runPython } from '../support/python.mjs';
import { allowed } from '../support/speed.mjs';

let db;
before(async () => { db = noPython ? null : await startPostgres(); });
after(() => db?.stop());

const median = (numbers) => numbers.sort((a, b) => a - b)[Math.floor(numbers.length / 2)];

/** What a fixture prints, five times without the tool and five times with it. */
async function measured(fixture, driver) {
  await python('postgres');                                  // making the environment is not what is measured
  const plain = [], watched = [], events = [], env = { DATABASE_URL: db.url, DRIVER: driver };
  const ended = () => events.filter((event) => event.t === 'sql' && /as last/.test(event.text)).length;
  for (let round = 0; round < 5; round++) {
    plain.push(await runPython(fixture, { set: 'postgres', env }));
    watched.push(await runPython(fixture, { set: 'postgres', env, watch: true, events, enough: () => ended() > round }));
  }
  return { plain, watched, events };
}

for (const driver of ['psycopg', 'psycopg2']) test(`100 rows of 12 columns with ${driver}: less than 1 ms extra`, { skip: noPython }, async (t) => {
  const { plain, watched, events } = await measured('python/many_rows.py', driver);
  const [plainMs, watchedMs] = [median(plain), median(watched)];
  t.diagnostic(`${plainMs.toFixed(2)} ms without the tool, ${watchedMs.toFixed(2)} ms with it`);
  const { rows } = events.find((event) => event.t === 'sql' && /generate_series/.test(event.text));
  assert.deepEqual([rows.length, rows[0].length], [100, 12]);
  assert.ok(watchedMs - plainMs < allowed(1), `${watchedMs - plainMs} ms extra`);
});

for (const driver of ['psycopg', 'psycopg2']) test(`30,000 characters from an adapter of the app with ${driver}: less than 0.5 ms extra, 1 for prose`, { skip: noPython }, async (t) => {
  const { plain, watched } = await measured('python/large_values.py', driver);
  const extra = Object.fromEntries(Object.keys(plain[0]).map((name) => [name, median(watched.map((took) => took[name])) - median(plain.map((took) => took[name]))]));
  t.diagnostic(Object.entries(extra).map(([name, ms]) => `${name} ${ms.toFixed(2)} ms`).join(', '));
  assert.deepEqual(Object.entries(extra).filter(([name, ms]) => ms >= allowed(name === 'prose' ? 1 : 0.5)), []);
});
