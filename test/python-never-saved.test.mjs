// A page of Flask or Django shows a value that was never saved: the card does not say that the record has changed since.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startCollector } from '../dist/collector/server.js';
import { hasEnded, stopTree, until, watchedEnv } from './support/app.mjs';
import { freePort } from './support/postgres.mjs';
import { noPython, python, pythonSide } from './support/python.mjs';

for (const [name, set, file, address, now] of [['Flask with sqlite3 and no commit()', 'flask', 'never_saved_flask.py', '/save', '3.50'], ['Django with ATOMIC_REQUESTS and a rollback', 'django', 'never_saved_django.py', '/save', '3.50'],
  ['Flask with an executemany() of inserts and no commit()', 'flask', 'never_saved_flask.py', '/many', null]]) {
  test(`${name}: the card does not say that the record has changed`, { skip: noPython }, async (t) => {
    const collector = await startCollector(), port = await freePort(), output = [], folder = await mkdtemp(path.join(os.tmpdir(), 'bw-unsaved-'));
    const app = spawn(await python(set), [path.resolve('test/fixtures/python', file)], { stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...watchedEnv(collector, process.cwd()), PYTHONPATH: pythonSide, PYTHONUTF8: '1', FOLDER: folder, PORT: String(port) } });
    for (const stream of [app.stdout, app.stderr]) stream.setEncoding('utf8').on('data', (part) => output.push(part));
    t.after(async () => {
      await stopTree(app);
      await collector.close();
      await rm(folder, { recursive: true, force: true });
    });
    let body = '';
    await until(async () => {
      if (hasEnded(app)) throw new Error(output.join(''));
      body = await fetch(`http://127.0.0.1:${port}${address}`, { headers: { 'sec-fetch-dest': 'document' } }).then((response) => response.text(), () => '');
      return body !== '';
    }, `the app: ${output.join('')}`);
    const [, id] = /data-request="([0-9a-f-]{36})"/.exec(body) ?? [];
    assert.ok(id && body.includes('<b>17.99</b>'), body);
    await until(() => collector.store.request(id)?.status === 200, 'the end of the request');
    const card = await (await fetch(`${collector.url}/api/card`, { method: 'POST', headers: { authorization: `Bearer ${collector.token}` },
      body: JSON.stringify({ requestIds: [id], shown: { text: '17.99' }, lang: 'en' }) })).json();
    assert.deepEqual([card.read?.cell.table, card.read?.stored, card.now?.stored ?? null], ['products', '17.99', now], JSON.stringify(card));
    assert.deepEqual(card.diagnoses, []);
    assert.ok(!/stale|changed to|was deleted|I did not see this change/.test(card.prompt), card.prompt);
    assert.ok(card.prompt.split('\n').includes(now === null ? 'This row no longer exists.' : 'Current value: 3.50.'), card.prompt);
  });
}
