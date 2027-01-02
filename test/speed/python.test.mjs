import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { noPython, python, runPython } from '../support/python.mjs';
import { allowed } from '../support/speed.mjs';
import { temporary } from '../support/temporary.mjs';

const median = (numbers) => numbers.sort((a, b) => a - b)[Math.floor(numbers.length / 2)];

test('1,000 queries with sqlite3 in Python: less than 1 ms extra each', { skip: noPython }, async (t) => {
  await python('none');                                      // making the environment is not what is measured
  const folder = await mkdtemp(path.join(temporary, 'bw-py-speed-'));
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 }));
  const plain = [], watched = [], events = [];
  const env = { DATABASE_FILE: path.join(folder, 'shop.db') }, queries = () => events.filter((event) => event.t === 'sql').length;
  for (let round = 0; round < 5; round++) {
    plain.push(await runPython('python/many_queries.py', { env }));
    watched.push(await runPython('python/many_queries.py', { env, watch: true, events, enough: () => queries() >= (round + 1) * 1_200 }));
  }
  const [plainMs, watchedMs] = [median(plain), median(watched)];
  t.diagnostic(`${Math.round(plainMs)} ms without the tool, ${Math.round(watchedMs)} ms with it`);
  assert.equal(queries(), 5 * 1_200);
  assert.ok(watchedMs - plainMs < allowed(1000), `${watchedMs - plainMs} ms extra`);
});
