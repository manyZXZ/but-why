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
const AT_ONCE = ['glob', 'fnmatch'];                         // comes with pathlib in Python 3.13 and 3.14. 3.15 waits until somebody uses it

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

/**
 * What the whole command does with a small app, and without the tool: what it says, its exit code, and what the files of the app have noted. `zips`: files of
 * the app that only stand in an archive of this name. `library`: what PYTHONPATH says.
 */
async function start(program, files, { watched, script = 'app.py', options = [], zips = {}, library = '' }) {
  const place = await mkdtemp(path.join(folder, 'app-')), ran = path.join(place, 'ran.txt'), argv = [program, ...options, path.resolve(place, script)];
  for (const [name, text] of Object.entries({ 'ran.txt': '', ...files })) {
    await mkdir(path.dirname(path.join(place, name)), { recursive: true });
    await writeFile(path.join(place, name), text);
  }
  for (const [zip, names] of Object.entries(zips)) {
    await promisify(execFile)(program, ['-m', 'zipfile', '-c', path.join(place, zip), ...names.map((name) => path.join(place, name))]);
    for (const name of names) await rm(path.join(place, name));
  }
  const env = { ...process.env, NODE_ENV: '', PYTHONPATH: library && path.join(place, library), PYTHONDONTWRITEBYTECODE: '1', RAN: ran, LC_ALL: 'en_US.UTF-8', TEMP: folder, TMP: folder, TMPDIR: folder };
  const { stdout, stderr, code = 0 } = await promisify(execFile)(...(watched ? [process.execPath, [cli, ...argv]] : [program, argv.slice(1)]), { cwd: place, env, timeout: 60_000 })
    .catch((error) => error);
  const lines = stderr.split(/\r?\n/).filter(Boolean), own = (line) => line.startsWith('but-why: ');
  const told = lines.filter(own).map((line) => line.slice(9).replace(`${place.replaceAll('\\', '/')}/`, '<app>/'));
  return { told, off: told.filter((line) => line.startsWith('switched off')), app: { out: stdout.replaceAll('\r\n', '\n'), err: lines.filter((line) => !own(line)), code, ran: await readFile(ran, 'utf8') } };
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
const HOOK = (says) => `import os, sys, time
from importlib import machinery, util
class Hook:
    def find_spec(self, name, path, target):
        ${says}
sys.meta_path.insert(0, Hook())
`;
const ON = "from _but_why import guard, link\nassert '_but_why.sqlite' in sys.modules and link.delivered(5) and guard.is_on()\n";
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
          // The link looks on a thread of its own. If the app was faster with one of these, the tool can do with it.
          if (it.off.length || !ran || !['random', 'calendar'].includes(name)) assert.deepEqual(it.off, [offFor(file)]);
        }
      });
    }

    for (const [name, off] of [['decimal', true], ['email', true], ['random', false]]) {
      test(`an own ${name}.py that the app has loaded before: the tool is ${off ? 'off and says why' : 'on, because it can do with it'}`, async () => {
        const files = { 'app.py': `import ${name}\n${QUERY}print(${name}.MINE)\n`, [`${name}.py`]: NOTES }, plain = await start(program, files, { watched: false });
        const it = await start(program, { ...files, 'app.py': files['app.py'] + (off ? '' : ON) }, { watched: true });
        assert.equal(plain.app.ran, `${name} runs, `);
        assert.deepEqual(it.app, plain.app);
        assert.deepEqual(it.off, off ? [offFor(`${name}.py`)] : []);
      });
    }

    // The line names the folder as well where that is not the one of the program.
    const decimal = { 'decimal.py': NOTES }, hidden = { 'hidden/decimal.py': NOTES };
    for (const [where, app, files, how, file] of [
      ['in the zip that was started', '', decimal, { script: 'app.pyz', zips: { 'app.pyz': ['__main__.py', 'decimal.py'] } }, 'decimal.py'],
      ['in a zip in the path', '', decimal, { library: 'libs.zip', zips: { 'libs.zip': ['decimal.py'] } }, '<app>/libs.zip/decimal.py'],
      ['in another folder in the path', '', { 'lib/decimal.py': NOTES }, { library: 'lib' }, '<app>/lib/decimal.py'],
      ['behind an import hook of the app', HOOK("if name == 'decimal': return util.spec_from_file_location(name, os.path.join(os.path.dirname(__file__), 'hidden', 'decimal.py'))"), hidden, {}, '<app>/hidden/decimal.py'],
    ]) {
      test(`an own decimal.py ${where} runs when the app asks for it and at no other time`, async () => {
        for (const [last, ran] of [['', ''], [asks('decimal'), 'the app asks, decimal runs, ']]) {
          const all = { ...files, [how.script ? '__main__.py' : 'app.py']: app + QUERY + last };
          const plain = await start(program, all, { ...how, watched: false }), it = await start(program, all, { ...how, watched: true });
          assert.equal(plain.app.ran, ran);
          assert.deepEqual(it.app, plain.app);
          assert.deepEqual(it.off, [offFor(file)]);
        }
      });
    }

    test('the folder in which an installed program is started counts too: `flask run` puts it into the path only when Flask is loaded', async () => {
      const environment = path.join(folder, `env-${version}`), scripts = path.join(environment, process.platform === 'win32' ? 'Scripts' : 'bin');
      await promisify(execFile)(program, ['-m', 'venv', '--without-pip', environment]);
      const inside = path.join(scripts, path.basename(program)), script = path.join(scripts, 'run.py'), text = `${QUERY}sys.path.insert(0, os.getcwd())\n${asks('decimal')}`;
      await writeFile(script, text);
      // On Windows pip makes a zip with the ending `.exe`, which is not always in the folder of this Python.
      for (const [python, files, how] of [[inside, decimal, { script }], [program, { ...decimal, '__main__.py': text }, { script: 'flask.exe', zips: { 'flask.exe': ['__main__.py'] } }]]) {
        const plain = await start(python, files, { ...how, watched: false }), it = await start(python, files, { ...how, watched: true });
        assert.equal(plain.app.ran, 'the app asks, decimal runs, ');
        assert.deepEqual(it.app, plain.app);
        assert.deepEqual(it.off, [offFor('<app>/decimal.py')]);
      }
    });

    test('a program of the app that lies deeper: the files beside it count, those in the current folder do not', async () => {
      const script = 'services/api/app.py', root = Object.fromEntries(['platform/__init__.py', 'calendar/__init__.py', 'email.py', 'decimal.py'].map((name) => [name, NOTES]));
      for (const [options, beside] of [[[], {}], [['-P'], { 'services/api/decimal.py': NOTES }]]) {     // with `-P` Python does not look beside the program either
        const { off, app } = await start(program, { ...root, ...beside, [script]: QUERY + ON }, { watched: true, script, options });
        assert.deepEqual([off, app], [[], { out: '[(1,)]\n', err: [], code: 0, ran: '' }], String(options));
      }
      // Python puts the folder of the program into the path only behind `sitecustomize`, and that of the app may load a library.
      const files = { ...root, [script]: QUERY + asks('decimal'), 'services/api/decimal.py': NOTES, 'early/sitecustomize.py': 'import sqlite3\n' }, how = { script, library: 'early' };
      const plain = await start(program, files, { ...how, watched: false }), it = await start(program, files, { ...how, watched: true });
      assert.equal(plain.app.ran, 'the app asks, decimal runs, ');
      assert.deepEqual([it.off, it.app], [[offFor('decimal.py')], plain.app]);
    });

    test('a child of `multiprocessing` starts as `python -c` in the current folder, but takes its files from where its parent does', async () => {
      // On Windows there is no fork server. The last child starts as what such a server does: nothing in its arguments says what it is.
      const app = (asks) => `import multiprocessing, os, pickle, subprocess, sys
from multiprocessing import spawn
def work():
    import sqlite3
    sqlite3.connect(':memory:').execute('select 1').fetchall()
${asks.trim().replace(/^/gm, '    ')}
if __name__ == '__main__':
    for method in multiprocessing.get_all_start_methods():
        if method != 'fork':
            child = multiprocessing.get_context(method).Process(target=work)
            child.start()
            child.join()
            print(child.exitcode)
    data = spawn.get_preparation_data('child')
    del data['authkey']
    code = f'import pickle, sys; from multiprocessing import spawn; spawn.prepare(pickle.loads({pickle.dumps(data)!r})); sys.modules["__main__"].work()'
    print(subprocess.run([sys.executable, '-c', code]).returncode)
`;
      const script = 'services/api/app.py', root = Object.fromEntries(['platform/__init__.py', 'calendar/__init__.py', 'email.py', 'decimal.py'].map((name) => [name, NOTES]));
      const deep = await start(program, { ...root, [script]: app(ON) }, { watched: true, script });
      assert.deepEqual([deep.off, deep.app.err, deep.app.ran, new Set(deep.app.out.trim().split('\n'))], [[], [], '', new Set(['0'])]);
      // A file beside the program counts in the children too, also if a library is loaded before they have the path of their parent.
      for (const library of ['', 'early']) {
        const files = { 'app.py': app(asks('decimal')), 'decimal.py': NOTES, 'platform/__init__.py': NOTES, 'early/sitecustomize.py': 'import sqlite3\n' };
        const plain = await start(program, files, { watched: false, library }), it = await start(program, files, { watched: true, library });
        assert.match(plain.app.ran, /^(?:the app asks, decimal runs, ){2,}$/);
        assert.deepEqual(it.app, plain.app);
        assert.deepEqual(new Set(it.off), new Set([offFor('decimal.py')]));
      }
    });

    test('the line leaves the exit code of the app alone if nobody can read it', async () => {
      for (const closed of ['os.close(2)', 'r, w = os.pipe(); os.dup2(w, 2); os.close(w); os.close(r)']) {
        const files = { 'app.py': `import os, time\n${closed}\n${QUERY}time.sleep(1)\n`, 'random.py': NOTES };
        const plain = await start(program, files, { watched: false }), it = await start(program, files, { watched: true });
        assert.deepEqual(it.app, { ...plain.app, code: 0 }, closed);
      }
    });

    test('an import hook of the app that fails or is slow when the tool asks it: the app notices nothing', async () => {
      const SLOW = "if name in ('decimal', 'numbers', 'platform', 'sysconfig', 'uuid', 'weakref', 'zoneinfo'): time.sleep(0.5)";     // none that the connection needs
      for (const [hook, reason] of [["if name == 'numbers': raise ValueError(name)", /\(ValueError in /], [SLOW, /\(TimeoutError in guard\.py/]]) {
        const app = `${HOOK(hook)}began = time.monotonic()\n${QUERY}print('fast' if time.monotonic() - began < 2.5 else 'slow')\n`;
        const plain = await start(program, { 'app.py': app }, { watched: false }), it = await start(program, { 'app.py': app }, { watched: true });
        assert.match(plain.app.out, /fast/);
        assert.deepEqual(it.app, plain.app);
        assert.equal(it.off.length, 1, String(it.told));
        assert.match(it.off[0], reason);
      }
      // One that gives what Python itself would take, as the tools do that watch other libraries. It fails for a name that only Linux and a Mac need.
      const all = await start(program, { 'app.py': HOOK("if name == 'platform' and os.name == 'nt': raise ValueError(name)\n        if name != 'sqlite3': return machinery.PathFinder.find_spec(name, path)") + QUERY + ON }, { watched: true });
      assert.deepEqual([all.off, all.app], [[], { out: '[(1,)]\n', err: [], code: 0, ran: '' }]);
    });

    test('without such a file the tool is on: others only look like one, and Python takes its own module before one that stands later in the path', async () => {
      const like = Object.fromEntries(['later/decimal.py', 'uuid.txt', 'hashlib.test.py', 'email/notes.py', 'string/readme.md', 'Calendar.py.bak'].map((name) => [name, NOTES]));
      for (const library of ['folder', "os.path.join(folder, '.')"]) {                       // also if the path names the folder of Python in another way
        const app = `import os, sys
sys.path[:] = [*(${library} if folder == os.path.dirname(os.__file__) else folder for folder in sys.path), 'later']
${QUERY}${ON}`;
        const { off, app: { code, err, ran } } = await start(program, { ...like, 'app.py': app }, { watched: true });
        assert.deepEqual([code, err, ran, off], [0, [], '', []]);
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
    assert.deepEqual(names.filter((name) => !loaded.has(name) && ![...ELSEWHERE, ...AT_ONCE].includes(name)), [], `${part}: on the list for nothing`);
  }
});
