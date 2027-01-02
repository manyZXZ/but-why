// A real server and a real short command on one file of SQLite, as `manage.py setprice` beside `manage.py runserver`.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { startCollector } from '../dist/collector/server.js';
import { stopTree, until, watchedEnv } from './support/app.mjs';
import { noOldPython, noPython, python, pythonSide } from './support/python.mjs';

const lineOf = async (file, mark) => (await readFile(file, 'utf8')).split('\n').findIndex((text) => text.trimEnd().endsWith(`# ${mark}`)) + 1;
const app = path.resolve('test/fixtures/python/command_app.py'), flask = path.resolve('test/fixtures/python/command_flask.py');

for (const [what, set, old, skip] of [['a script of the same Python', 'none', false, noPython], ['a script of another Python', 'none', true, noPython || noOldPython],
  ['flask seed', 'flask', false, noPython]]) {
  test(`${what} writes beside the server and ends: the card names its line`, { skip }, async (t) => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'but-why-command-'));
    const program = await python('none'), other = await python(set, { old }), collector = await startCollector();
    const env = () => ({ ...process.env, ...watchedEnv(collector, process.cwd()), PYTHONPATH: pythonSide, FOLDER: folder, PYTHONUTF8: '1' });
    const server = spawn(program, [app], { env: env(), stdio: 'pipe' });
    let out = '', err = '';
    server.stdout.setEncoding('utf8').on('data', (part) => { out += part; });
    server.stderr.setEncoding('utf8').on('data', (part) => { err += part; });
    t.after(async () => {
      await stopTree(server);
      await collector.close();
      await rm(folder, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
    });
    const request = async (id) => {
      const lines = out.split('\n').length;
      server.stdin.write(`${id}\n`);
      await until(() => out.split('\n').length > lines, `the answer to ${id}: ${err}`);
    };
    const card = async (id, shown) => (await fetch(`${collector.url}/api/card`, { method: 'POST', headers: { authorization: `Bearer ${collector.token}` },
      body: JSON.stringify({ requestIds: [id], shown: { text: shown }, lang: 'en' }) })).json();

    await request('r1');
    await until(async () => (await card('r1', '100')).read, 'the card of the server');
    const isFlask = set === 'flask';
    await promisify(execFile)(other, isFlask ? ['-m', 'flask', '--app', flask, 'seed'] : [app, 'price'], { env: env() });
    await request('r2');
    const found = await until(async () => {
      const it = await card('r2', '410');
      return it.writes?.length && it;
    }, 'the write of the command on the card');
    assert.equal(found.writes[0].site.line, await lineOf(isFlask ? flask : app, isFlask ? 'seed' : 'price'));
  });
}
