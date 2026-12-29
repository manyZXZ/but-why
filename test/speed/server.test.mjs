import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startCollector } from '../../dist/collector/server.js';
import { allowed } from '../support/speed.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));

test('a script that reports to the collector and can be asked ends within a second', async (t) => {
  const collector = await startCollector();
  t.after(() => collector.close());
  const start = performance.now();
  const script = spawn(process.execPath, ['--input-type=module', '-e', `
    import { listen, send } from './dist/preload/link.js';
    send({ t: 'request', id: 'r1', method: 'POST', path: '/buy', at: 1 });
    send({ t: 'response', id: 'r1', status: 200, at: 2 });
    listen({ knows: () => true, read: async () => '20', catalog: async () => {} });`],
  { cwd: root, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token, BUT_WHY_RUN: 'run-1', BUT_WHY_ROOT: root, BUT_WHY_FILE: '' } });
  const status = await new Promise((resolve) => script.once('exit', resolve));
  const time = performance.now() - start;
  assert.deepEqual([status, collector.store.request('r1')?.status], [0, 200]);
  assert.ok(time < allowed(1_000), `${Math.round(time)} ms`);
});
