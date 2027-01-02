// An app may name a file of its own like a module of Python. What the tool loads while Python starts already stands in `sys.modules` when the app asks for
// its file of that name, so the app gets Python's module instead of its own. Here is every such name, each with the reason why it is loaded so early.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const side = fileURLToPath(new URL('../src/python', import.meta.url));
const whole = existsSync(path.join(side, 'sitecustomize.py'));

/** Do not add a name without asking whether it can be loaded later: when the app loads its library, or when the tool first needs it. */
const EARLY = {
  collections: 'the steps that wait for a library of the app (hooks.py), and the queue of the link',
  contextvars: 'the request that is running (context.py)',
  copyreg: 'comes with re',
  enum: 'comes with re and socket',
  functools: 'comes with re, and the link uses it',
  hashlib: 'the line behind a query (site.py)',
  importlib: 'the parts of the tool are loaded by name (start.py)',
  json: 'every event goes out as JSON (waiting.py)',
  keyword: 'comes with collections',
  math: 'comes with selectors in Python 3.11',
  opcode: 'the line behind a query (site.py)',
  operator: 'comes with collections',
  re: 'many parts of the tool',
  reprlib: 'comes with collections',
  select: 'comes with selectors in Python 3.11',
  selectors: 'comes with socket in Python 3.11',
  socket: 'the link takes it before the app can put something else in its place',
  threading: 'the threads of the link',
  types: 'comes with enum, and hooks.py and site.py name types',
  warnings: 'the line behind a query (site.py)',
};

// A file of the app cannot take the place of what is built into Python or frozen in it, so those are left out, as are the names that begin with "_".
const LOADED = `
import sys
for name, module in list(sys.modules.items()):
    origin = getattr(getattr(module, '__spec__', None), 'origin', None)
    if name == '_but_why' or name.startswith('_but_why.'):
        print(name)
    elif not name.startswith('_') and '.' not in name and origin not in ('built-in', 'frozen', None):
        print(name)
`;

let folder;
before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'but-why-modules-'));
  await writeFile(path.join(folder, 'loaded.py'), LOADED);
  await writeFile(path.join(folder, 'queue.py'), "jobs = ['the job of the app']\n");
  await writeFile(path.join(folder, 'app.py'), 'import queue\nprint(queue.jobs[0])\n');
});
after(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));

async function run(program, script, watched) {
  const env = { ...process.env, NODE_ENV: '', PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: watched ? side : '',
    ...(watched && { BUT_WHY_URL: 'http://127.0.0.1:9', BUT_WHY_TOKEN: 'secret', BUT_WHY_RUN: 'c0ffee00-1111-4222-8333-444455556666' }) };
  const { stdout, stderr } = await promisify(execFile)(program, [path.join(folder, script)], { env, timeout: 30_000 });
  assert.equal(stderr, '');
  return stdout.split(/\r?\n/).filter(Boolean);
}

for (const [version, variable] of [['3.15', 'BUT_WHY_PYTHON'], ['3.11', 'BUT_WHY_PYTHON_OLD']]) {
  const program = process.env[variable];
  const skip = (!program && `no Python: set ${variable} to its program`) || (!whole && 'sitecustomize.py is not there yet');
  describe(`Python ${version}`, { skip }, () => {
    test('what the tool loads while Python starts is on the list of names, each with its reason', async () => {
      const without = new Set(await run(program, 'loaded.py', false)), all = await run(program, 'loaded.py', true);
      assert.ok(all.includes('_but_why.link') && all.includes('_but_why.asking'), `the tool did not start: ${all}`);
      assert.deepEqual(all.filter((name) => !name.startsWith('_but_why') && !without.has(name) && !Object.hasOwn(EARLY, name)), []);
    });

    test('an app may have a queue.py of its own', async () => {
      assert.deepEqual(await run(program, 'app.py', true), ['the job of the app']);
    });
  });
}
