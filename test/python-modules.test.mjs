// An app may name a file of its own like a module of Python. What the tool loads while Python starts already stands in `sys.modules` when the app asks for
// its file of that name, so the app gets Python's module instead of its own. Here is every such name, each with the reason why it is loaded so early.
// What the tool loads later would run the file of the app. Those names stand in guard.py, and the tool goes off where the app has such a file.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { texts } from '../dist/shared/text.js';
import { startCollector } from './support/collector.mjs';
import { temporary } from './support/temporary.mjs';

const side = fileURLToPath(new URL('../src/python', import.meta.url)), cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const whole = existsSync(path.join(side, 'sitecustomize.py'));

/** Do not add a name without asking whether it can be loaded later: when the app loads its library, or when the tool first needs it. */
const EARLY = {
  collections: 'the steps that wait for a library of the app (hooks.py), and the queue of the link',
  contextvars: 'the request that is running (context.py)',
  copyreg: 'comes with re',
  enum: 'comes with re and socket',
  functools: 'comes with re, and the link uses it',
  importlib: 'the parts of the tool are loaded by name (guard.py)',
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
  warnings: 'comes with importlib in Python 3.11',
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

// Built into every Python, so no file can stand in their place. Others, such as `math`, are built in on Windows only.
const BUILT_IN = ['atexit', 'errno', 'gc', 'itertools', 'marshal', 'msvcrt', 'nt', 'posix', 'pwd', 'sys', 'time', 'winreg'];
const ELSEWHERE = ['fcntl', 'grp', 'platform'];              // only loaded on Linux and on a Mac

/** What one part loads, also later in its functions. `connection` is that of the link: it has sent something and got the answer. */
const NEEDED = `
import json, sys
from importlib import import_module
names = lambda: {name.partition('.')[0] for name in list(sys.modules)}
part, before = sys.argv[1], names()
from _but_why import guard
assert guard.load(part) == ''
if part == 'connection':
    from _but_why import link
    link.announce('sqlite3')
    assert link.delivered(5)
else:
    import_module('_but_why.' + part)
    if part == 'sqlite': import urllib.parse
    if '_but_why.frameworks' in sys.modules: sys.modules['_but_why.frameworks'].say_loaded('a package')
assert guard.is_on()
frozen = {name for name in names() if getattr(getattr(sys.modules.get(name), '__spec__', None), 'origin', None) == 'frozen'}
print(json.dumps({'loaded': sorted(name for name in names() - before - frozen if name[0] != '_'), 'listed': {part: sorted(all) for part, all in guard.NEEDS.items()}}))
`;

let folder;
before(async () => {
  folder = await mkdtemp(path.join(temporary, 'but-why-modules-'));
  await writeFile(path.join(folder, 'needed.py'), NEEDED);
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

/** What the whole command does with a small app, and without the tool: what it says, its exit code, and what the files of the app have noted. */
async function start(program, files, { watched, script = 'app.py' }) {
  const place = await mkdtemp(path.join(folder, 'app-')), ran = path.join(place, 'ran.txt'), argv = [program, path.join(place, script)];
  for (const [name, text] of Object.entries({ 'ran.txt': '', ...files })) {
    await mkdir(path.dirname(path.join(place, name)), { recursive: true });
    await writeFile(path.join(place, name), text);
  }
  const env = { ...process.env, NODE_ENV: '', PYTHONPATH: '', PYTHONDONTWRITEBYTECODE: '1', RAN: ran, LC_ALL: 'en_US.UTF-8', TEMP: folder, TMP: folder, TMPDIR: folder };
  const { stdout, stderr, code = 0 } = await promisify(execFile)(...(watched ? [process.execPath, [cli, ...argv]] : [program, argv.slice(1)]), { cwd: place, env, timeout: 60_000 })
    .catch((error) => error);
  const lines = stderr.split(/\r?\n/).filter(Boolean), own = (line) => line.startsWith('but-why: ');
  return { told: lines.filter(own).map((line) => line.slice(9)), app: { out: stdout, err: lines.filter((line) => !own(line)), code, ran: await readFile(ran, 'utf8') } };
}

const NOTES = "import os\nwith open(os.environ['RAN'], 'a') as notes: notes.write(__name__ + ' runs, ')\nMINE = 'of the app'\n";
const QUERY = `import os, sys, sqlite3
db = sqlite3.connect('shop.db')
db.execute('create table orders (id)')
db.execute('insert into orders values (?)', (1,))
print(db.execute('select id from orders').fetchall())
`;
const asks = (name) => `with open(os.environ['RAN'], 'a') as notes: notes.write('the app asks, ')
import ${name}
print(${name}.MINE)
sys.exit(3)
`;
const offFor = (file) => texts.en.tool.off(texts.en.tool.ownFile(file));

const PYTHONS = [['3.15', 'BUT_WHY_PYTHON'], ['3.11', 'BUT_WHY_PYTHON_OLD']];
for (const [version, variable] of PYTHONS) {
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

    // The first four are what the part for the library needs, the others what the connection to the collector needs.
    for (const file of ['decimal.py', 'hashlib.py', 'uuid.py', 'zoneinfo.py', 'email.py', 'string.py', 'random.py', 'calendar/__init__.py']) {
      test(`an own ${file} runs when the app asks for it and at no other time, and the tool says why it is off`, async () => {
        const name = /^\w+/.exec(file)[0];
        for (const [app, ran] of [[QUERY, ''], [QUERY + asks(name), `the app asks, ${name} runs, `]]) {
          const files = { 'app.py': app, [file]: NOTES }, plain = await start(program, files, { watched: false }), it = await start(program, files, { watched: true });
          assert.equal(plain.app.ran, ran);
          assert.deepEqual(it.app, plain.app);
          const off = it.told.filter((line) => line.startsWith('switched off'));
          // The link looks on a thread of its own. If the app was faster with one of these, the tool can do with it.
          if (off.length || !ran || !['random', 'calendar'].includes(name)) assert.deepEqual(off, [offFor(file)]);
        }
      });
    }

    for (const [name, off] of [['decimal', true], ['email', true], ['random', false]]) {
      test(`an own ${name}.py that the app has loaded before: the tool is ${off ? 'off and says why' : 'on, because it can do with it'}`, async () => {
        const last = off ? '' : "from _but_why import guard, link\nassert '_but_why.sqlite' in sys.modules and link.delivered(5) and guard.is_on()\n";
        const files = { 'app.py': `import ${name}\n${QUERY}print(${name}.MINE)\n`, [`${name}.py`]: NOTES }, plain = await start(program, files, { watched: false });
        const it = await start(program, { ...files, 'app.py': files['app.py'] + last }, { watched: true });
        assert.equal(plain.app.ran, `${name} runs, `);
        assert.deepEqual(it.app, plain.app);
        assert.deepEqual(it.told.filter((line) => line.startsWith('switched off')), off ? [offFor(`${name}.py`)] : []);
      });
    }

    test('a file in the current folder counts too: `flask run` puts that one into the path only when Flask is loaded', async () => {
      const files = { 'bin/run.py': `${QUERY}sys.path.insert(0, os.getcwd())\n${asks('decimal')}`, 'decimal.py': NOTES }, script = 'bin/run.py';
      const plain = await start(program, files, { watched: false, script }), it = await start(program, files, { watched: true, script });
      assert.equal(plain.app.ran, 'the app asks, decimal runs, ');
      assert.deepEqual(it.app, plain.app);
      assert.ok(it.told.includes(offFor('decimal.py')), it.told);
    });

    test('without such a file the tool is on: others only look like one, and Python takes its own module before one that stands later in the path', async () => {
      const like = Object.fromEntries(['later/decimal.py', 'uuid.txt', 'hashlib.test.py', 'email/notes.py', 'string/readme.md', 'Calendar.py.bak'].map((name) => [name, NOTES]));
      for (const library of ['folder', "os.path.join(folder, '.')"]) {                       // also if the path names the folder of Python in another way
        const app = `import os, sys
sys.path[:] = [*(${library} if folder == os.path.dirname(os.__file__) else folder for folder in sys.path), 'later']
${QUERY}
from _but_why import guard, link
assert '_but_why.sqlite' in sys.modules and link.delivered(5) and guard.is_on()
`;
        const { told, app: { code, err, ran } } = await start(program, { ...like, 'app.py': app }, { watched: true });
        assert.deepEqual([code, err, ran, told.filter((line) => line.startsWith('switched off'))], [0, [], '', []]);
      }
    });
  });
}

const programs = PYTHONS.map(([, variable]) => process.env[variable]);
test('guard.py names all that a part still has to load, and nothing that none of these Pythons loads', { skip: !(programs.every(Boolean) && whole) && 'needs both Pythons' }, async (t) => {
  const { url, token } = await startCollector(t);
  const needed = async (program, part) => JSON.parse((await promisify(execFile)(program, [path.join(folder, 'needed.py'), part],
    { env: { ...process.env, NODE_ENV: '', PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: side, BUT_WHY_URL: url, BUT_WHY_TOKEN: token, BUT_WHY_RUN: 'run-1' } })).stdout);
  const { listed } = await needed(programs[0], 'connection');
  const parts = [...(await readFile(path.join(side, '_but_why/start.py'), 'utf8')).matchAll(/^    \('(\w+)', '\w+', '/gm)].map(([, part]) => part);
  assert.deepEqual(Object.keys(listed).sort(), [...new Set(['connection', ...parts])].sort());
  for (const [part, names] of Object.entries(listed)) {
    const loaded = new Set();
    for (const program of programs) for (const name of (await needed(program, part)).loaded) loaded.add(name);
    assert.deepEqual([...loaded].filter((name) => ![...BUILT_IN, ...names].includes(name)), [], `${part}: not on the list`);
    assert.deepEqual(names.filter((name) => !loaded.has(name) && !ELSEWHERE.includes(name)), [], `${part}: on the list for nothing`);
  }
});
