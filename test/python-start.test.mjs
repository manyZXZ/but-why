import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { cp, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { folderOf } from '../scripts/python.mjs';
import { noOldPython, noPython, python, pythonSide } from './support/python.mjs';
import { temporary } from './support/temporary.mjs';

const home = mkdtempSync(path.join(temporary, 'bw-python-'));
after(() => rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

test('two Pythons of one version do not build their environments in the same folder', () => {
  const [one, other] = [process.execPath, import.meta.filename].map((program) => folderOf('flask', '3.15.3', program));         // two files that are there
  assert.notEqual(one, other);
  assert.equal(folderOf('flask', '3.15.3', process.execPath), one);
  assert.match(path.basename(one), /^python-3\.15\.3-.+-flask$/);
});

/** Writes these files into a new folder and gives its path. */
function folder(files) {
  const place = mkdtempSync(path.join(home, 'f-'));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(place, file)), { recursive: true });
    writeFileSync(path.join(place, file), content);
  }
  return place;
}

/** The Python side with one more part, as another file of the tool would be. */
async function withPart(name, text) {
  const place = folder({});
  await cp(pythonSide, place, { recursive: true, filter: (file) => path.basename(file) !== '__pycache__' });
  writeFileSync(path.join(place, '_but_why', `${name}.py`), text);
  return place;
}

const pathOf = (...parts) => parts.filter((part) => part !== null).join(path.delimiter);
const OLD = 'but-why: Python {} is too old';

/** What the script writes. With the tool by default, whose collector is not there. `program`: another interpreter than the one of an empty environment. */
async function run(script, { old = false, program, tool = pythonSide, paths = [], options = ['-W', 'error'], args = [], env = {}, timeout } = {}) {
  const PYTHONPATH = pathOf(tool, ...paths), watched = tool ? { BUT_WHY_URL: 'http://127.0.0.1:9', BUT_WHY_TOKEN: 'secret', BUT_WHY_RUN: 'c0ffee00-1111-4222-8333-444455556666', BUT_WHY_OLD_PYTHON: OLD } : {};
  const { stdout, stderr } = await promisify(execFile)(program ?? await python('none', { old }), [...options, script, ...args],
    { env: { ...process.env, NODE_ENV: '', ...watched, ...(PYTHONPATH && { PYTHONPATH }), ...env }, maxBuffer: 1 << 26, timeout });
  return { out: stdout.replaceAll('\r\n', '\n'), err: stderr.replaceAll('\r\n', '\n') };
}
const json = async (...args) => {
  const { out, err } = await run(...args);
  assert.equal(err, '');
  return JSON.parse(out);
};

const LOADED = "import sys\nprint('_but_why' in sys.modules, 'sitecustomize' in sys.modules)";

for (const [old, name, skip] of [[false, 'the newest Python', noPython], [true, 'the oldest Python', noOldPython]]) describe(name, { skip, concurrency: 2 }, () => {
  test('the tool is loaded and the app sees no trace of it', async () => {
    const place = folder({ 'lib/own.py': '', 'app.py': `import json, os, sys
import own
print(json.dumps({ 'path': sys.path, 'argv': sys.argv, 'flags': str(sys.flags), 'on': '_but_why.start' in sys.modules,
  'modules': sorted(name for name in sys.modules if name.partition('.')[0] not in sys.stdlib_module_names and name.partition('.')[0] != '_but_why') }))` });
    const how = { old, paths: [path.join(place, 'lib')], args: ['one', 'two words'] };
    const { on, ...seen } = await json(path.join(place, 'app.py'), how), { on: never, ...plain } = await json(path.join(place, 'app.py'), { ...how, tool: null });
    assert.deepEqual([on, never], [true, false]);
    assert.deepEqual(seen, plain);
    assert.ok(seen.modules.includes('own'));
  });

  test("the app's own sitecustomize still runs, once, and its error looks as without the tool", async () => {
    const own = folder({ 'sitecustomize.py': "print('my own')" }), broken = folder({ 'sitecustomize.py': "raise ValueError('broken')" });
    const script = path.join(folder({ 'app.py': "import sys\nprint(sys.modules['sitecustomize'].__file__, '_but_why' in sys.modules)" }), 'app.py');
    assert.equal((await run(script, { old, paths: [own] })).out, `my own\n${path.join(own, 'sitecustomize.py')} True\n`);
    const still = path.join(folder({ 'app.py': LOADED }), 'app.py'), plain = await run(still, { old, tool: null, paths: [broken] });
    assert.match(plain.err, /ValueError: broken/);
    assert.deepEqual(await run(still, { old, paths: [broken] }), { ...plain, out: 'True False\n' });
  });

  test("the user's usercustomize still runs, once", async () => {
    const own = folder({ 'usercustomize.py': "print('my own')" }), script = path.join(folder({ 'app.py': LOADED }), 'app.py');
    // Python does not ask for it in a virtual environment.
    const how = { old, program: old ? process.env.BUT_WHY_PYTHON_OLD : process.env.BUT_WHY_PYTHON, paths: [own], env: { PYTHONNOUSERSITE: '' } };
    assert.deepEqual([(await run(script, how)).out, (await run(script, { ...how, tool: null })).out], ['my own\nTrue False\n', 'my own\nFalse False\n']);
  });

  test('an old Python says so once', async () => {
    // Every process in here takes itself for a Python 3.10 before the tool looks.
    const pretends = folder({ 'sitecustomize.py': `import os, sys
sys.version_info = (3, 10, 4, 'final', 0)
sys.path.remove(os.path.dirname(__file__))
del sys.modules['sitecustomize']
import sitecustomize` });
    const script = path.join(folder({ 'app.py': `${LOADED}\nimport subprocess\nif len(sys.argv) < 2: subprocess.run([sys.executable, __file__, 'child'], check=True)` }), 'app.py');
    const { out, err } = await run(script, { old, tool: pretends, paths: [pythonSide], options: ['-u'] });
    assert.deepEqual([out, err], ['False False\nFalse False\n', 'but-why: Python 3.10.4 is too old\n']);
    assert.equal((await run(script, { old, tool: pretends, paths: [pythonSide], env: { BUT_WHY_URL: '' } })).err, '');
  });

  test('a Python as old as 3.7 can read the file that every process of the app loads', async () => {
    const script = path.join(folder({ 'read.py': 'import ast, pathlib, sys\nast.parse(pathlib.Path(sys.argv[1]).read_text("ascii"), feature_version=(3, 7))' }), 'read.py');
    assert.deepEqual(await run(script, { old, tool: null, args: [path.join(pythonSide, 'sitecustomize.py')] }), { out: '', err: '' });
  });

  test('without BUT_WHY_URL, with NODE_ENV=production and with -I nothing is loaded', async () => {
    const script = path.join(folder({ 'app.py': `${LOADED}\nprint([name for name in sys.path if name == ${JSON.stringify(pythonSide)}])` }), 'app.py');
    assert.equal((await run(script, { old })).out, 'True False\n[]\n');
    for (const how of [{ env: { BUT_WHY_URL: '' } }, { env: { NODE_ENV: ' Production ' } }, { options: ['-I'] }, { options: ['-E'] }])
      assert.deepEqual(await run(script, { old, ...how }), { out: 'False False\n[]\n', err: '' }, JSON.stringify(how));
  });

  test('every process that the app starts loads the tool, once', async () => {
    const tool = await withPart('link', "import os\ndef start(): print('loaded in', os.getpid(), flush=True)");
    const script = path.join(folder({ 'app.py': `import multiprocessing, os, subprocess, sys
def work(): print('ran in', os.getpid(), flush=True)
if __name__ == '__main__':
    work()
    if len(sys.argv) < 2:
        subprocess.run([sys.executable, __file__, 'child'], check=True)
        one = multiprocessing.get_context('spawn').Process(target=work)
        one.start()
        one.join()` }), 'app.py');
    const lines = (await run(script, { old, tool })).out.trim().split('\n'), pids = (word) => lines.filter((line) => line.startsWith(word)).map((line) => line.split(' ')[2]);
    assert.equal(new Set(pids('ran')).size, 3);
    // On other systems a spawned process may come with a helper, which is a Python too.
    for (const pid of pids('ran')) assert.equal(pids('loaded').filter((one) => one === pid).length, 1, lines.join('\n'));
  });

  test('`site` and `asking` are loaded before the link starts', async () => {
    const tool = await withPart('link', "import sys\ndef start(): print([name in sys.modules for name in ('_but_why.site', '_but_why.asking')])");
    assert.deepEqual(await run(path.join(folder({ 'app.py': '' }), 'app.py'), { old, tool }), { out: '[True, True]\n', err: '' });
  });

  test('the link is loaded first, so that it can tell of a part that fails while it is loaded', async () => {
    const tool = await withPart('link', 'from . import guard\nguard.when_off(print)\ndef start(): pass');
    writeFileSync(path.join(tool, '_but_why', 'site.py'), "raise ValueError('hunter2')");
    assert.deepEqual(await run(path.join(folder({ 'app.py': '' }), 'app.py'), { old, tool }), { out: 'ValueError in site.py:1\n', err: '' });
  });

  test('a part of the tool that is not there turns it off', async () => {
    const tool = await withPart('link', '');
    await rm(path.join(tool, '_but_why', 'link.py'));
    const script = path.join(folder({ 'app.py': "import sys\nprint(sys.modules['_but_why.guard'].is_on())" }), 'app.py');
    assert.deepEqual(await run(script, { old, tool }), { out: 'False\n', err: '' });
  });

  test('a part of the tool that fails turns it off, and the app runs as without it', async () => {
    const script = path.join(folder({ 'app.py': "import sys\nprint(sys.modules['_but_why.guard'].is_on())" }), 'app.py');
    for (const [text, on] of [['def start(): pass', 'True'], ["def start(): raise ValueError('x')", 'False'], ['import not_there', 'False'], ['def start(:', 'False']])
      assert.deepEqual(await run(script, { old, tool: await withPart('link', text) }), { out: `${on}\n`, err: '' }, text);
    const broken = await withPart('guard', 'raise ValueError');
    assert.deepEqual(await run(path.join(folder({ 'app.py': "print('runs')" }), 'app.py'), { old, tool: broken }), { out: 'runs\n', err: '' });
  });

  test('two threads may load two libraries of the same part: the second waits until the part is loaded', async () => {
    const tool = await withPart('mysql', 'import time\ntime.sleep(0.5)\ndef watch(library): library.seen = True\nload = watch');
    const place = folder({ 'pymysql/__init__.py': '', 'pymysql/connections.py': '', 'MySQLdb/__init__.py': '', 'app.py': `import json, sys, threading, time
from importlib import import_module
from _but_why import guard
why, names = [], ['pymysql.connections', 'MySQLdb']
guard.when_off(why.append)
threads = [threading.Thread(target=import_module, args=(name,)) for name in names]
for thread in threads:
    thread.start()
    time.sleep(0.1)
for thread in threads: thread.join()
print(json.dumps([guard.is_on(), why, [getattr(sys.modules[name], 'seen', False) for name in names]]))` });
    assert.deepEqual(await json(path.join(place, 'app.py'), { old, tool }), [true, [], [true, true]]);
  });

  test('a library is wrapped when the app loads it, not before', async () => {
    const script = path.join(folder({
      'shop/__init__.py': '', 'shop/db.py': 'def connect(): return 1\nready = True', 'broken.py': "raise OSError('no driver')",
      'app.py': `import importlib, importlib.util, json, sys
from _but_why import guard, hooks
seen = []
def step(module): seen.append([module.__name__, getattr(module, 'ready', None)])
for name in ('shop.db', 'broken', 'not_there', 'json'): hooks.when_loaded(name, step)
def error(name):
    try: importlib.import_module(name)
    except Exception as error: return [type(error).__name__, str(error)]
def after(): return [list(seen), seen.clear()][0]
report = { 'already': after(), 'asked': [importlib.util.find_spec('shop.db').origin.endswith('db.py'), after()], 'before': 'shop.db' in sys.modules }
import shop.db
report['loaded'] = after()
import shop.db as again
report['again'] = after()
report['loader'] = [type(shop.db.__loader__).__name__, shop.db.__spec__.loader is shop.db.__loader__]
importlib.reload(shop.db)
report['anew'] = after()
report['errors'] = [error('broken'), error('not_there'), after()]
def bad(module): raise ValueError
hooks.when_loaded('colorsys', bad)
hooks.when_loaded('this', step)
import colorsys
report['off'] = [colorsys.rgb_to_hsv(0, 0, 0), guard.is_on(), type(importlib.util.find_spec('this').loader).__name__]
print(json.dumps(report))`,
    }), 'app.py');
    assert.deepEqual(await json(script, { old }), {
      already: [['json', null]], asked: [true, []], before: false, loaded: [['shop.db', true]], again: [], loader: ['SourceFileLoader', true], anew: [['shop.db', true]],
      errors: [['OSError', 'no driver'], ['ModuleNotFoundError', "No module named 'not_there'"], []], off: [[0, 0, 0], false, 'SourceFileLoader'],
    });
  });

  test('another finder that asks all the others does not make a step run twice', async () => {
    const script = path.join(folder({ 'shop.py': '', 'app.py': `import importlib.util, json, sys
from _but_why import hooks
class Other:
    busy = False
    def find_spec(self, name, path=None, target=None):
        if self.busy or name != 'shop': return None
        self.busy = True
        try: return importlib.util.find_spec(name)
        finally: self.busy = False
seen = []
hooks.when_loaded('shop', lambda module: seen.append(1))
sys.meta_path.insert(1 if 'after' in sys.argv else 0, Other())
import shop
print(json.dumps(seen))` }), 'app.py');
    for (const args of [[], ['after']]) assert.deepEqual(await json(script, { old, args }), [1]);
  });

  test('what a library says while it loads looks as without the tool: a warning for the line that imports it, and the traceback of an error', async () => {
    const place = folder({
      'going.py': "import warnings\nwarnings.warn('going away', DeprecationWarning, stacklevel=2)", 'broken_imp.py': "raise ImportError('no pq wrapper')", 'broken_dep.py': 'import not_here',
      'broken_os.py': "raise OSError('no driver')", 'broken_syn.py': 'def (:',
      'app.py': `import importlib.machinery, os, sys, traceback
with open(os.path.join(os.path.dirname(__file__), 'broken_ext' + importlib.machinery.EXTENSION_SUFFIXES[0]), 'w') as file: file.write('no library')
names = ['broken_imp', 'broken_dep', 'broken_os', 'broken_syn', 'broken_ext']
if '_but_why' in sys.modules:
    from _but_why import hooks
    for name in [*names, 'going']: hooks.when_loaded(name, print)
import going as the_library
for name in names:
    try: __import__(name)
    except Exception: print(traceback.format_exc())
import broken_os`,
    });
    const said = async (tool) => {
      try {
        return await run(path.join(place, 'app.py'), { old, tool, options: [] });
      } catch ({ stdout, stderr }) {
        return { out: stdout.replace(/^<module 'going'.*\r?\n/, ''), err: stderr };
      }
    };
    const plain = await said(null);
    assert.match(plain.err, /app\.py:7: DeprecationWarning: going away/);
    assert.match(plain.err, /OSError: no driver\s*$/);
    for (const word of ['no pq wrapper', "No module named 'not_here'", 'no driver', 'SyntaxError', 'broken_ext']) assert.ok(plain.out.includes(word), word);
    assert.deepEqual(await said(pythonSide), plain);
  });

  test('a module of any kind gets to its step once, as it is when it has loaded', async () => {
    const script = path.join(folder({ 'slow.py': 'import time\ntime.sleep(0.2)\nconnect = 1', 'swaps.py': "import sys, types\nnew = sys.modules[__name__] = types.ModuleType('new')\nnew.connect = 1",
      'kept.py': 'connect = 1', 'late.py': 'import time\ntime.sleep(0.4)\nconnect = 1', 'later.py': "import time\ntime.sleep(0.4)\nraise OSError('no driver')", 'copied.py': '', 'bare.py': 'connect = 1',
      'app.py': `import copy, importlib.machinery, importlib.util, json, os, sys, threading, time, types, warnings, zipfile
from _but_why import guard, hooks
warnings.simplefilter('ignore')
seen, report = [], {}
def step(module): seen.append([module.__name__, module.connect])
def take(): return [list(seen), seen.clear()][0]
for name in ('slow', 'swaps', 'zipped', 'kept'): hooks.when_loaded(name, step)

both, failed = threading.Barrier(6), []
def load():
    both.wait()
    try:
        import slow
        slow.connect
    except Exception as error: failed.append(repr(error))
threads = [threading.Thread(target=load) for _ in range(6)]
for one in threads: one.start()
for one in threads: one.join()
report['threads'] = [take(), failed]

import swaps
report['swaps'] = [take(), swaps.connect]

packed = os.path.join(os.path.dirname(__file__), 'packed.zip')
with zipfile.ZipFile(packed, 'w') as file: file.writestr('zipped.py', 'connect = 1')
sys.path.append(packed)
import zipped
report['zip'] = [take(), type(zipped.__loader__).__name__, zipped.__spec__.loader is zipped.__loader__]

class Keeps:
    spec = importlib.machinery.PathFinder.find_spec('kept')
    def find_spec(self, name, path=None, target=None): return self.spec if name == 'kept' else None
sys.meta_path.insert(1, Keeps())
importlib.util.find_spec('kept')
import kept
report['kept'] = take()

def quiet(name):
    try: __import__(name)
    except OSError: pass
threads = [threading.Thread(target=quiet, args=(name,)) for name in ('late', 'later')]
for one in threads: one.start()
while 'late' not in sys.modules or 'later' not in sys.modules: time.sleep(0.01)
for name in ('late', 'later'): hooks.when_loaded(name, step)
hooks.when_loaded('late', lambda module: seen.append('second'))
half = take()
for one in threads: one.join()
report['late'] = [half, take(), type(sys.modules['late'].__spec__) is importlib.machinery.ModuleSpec]

hooks.when_loaded('copied', step)
report['copy'] = copy.deepcopy(importlib.util.find_spec('copied')).name

hooks.when_loaded('bare', step)
importlib.util.find_spec('bare').loader.exec_module(types.ModuleType('bare'))
report['bare'] = take()

asked = []
class Notes:
    def find_spec(self, name, path=None, target=None): asked.append(name)
sys.meta_path.insert(0, Notes())
hooks.when_loaded('not_there', step)
report['asked'] = [importlib.util.find_spec('not_there'), asked]
report['on'] = guard.is_on()
print(json.dumps(report))` }), 'app.py');
    const one = (name) => [name, 1];
    assert.deepEqual(await json(script, { old }), { threads: [[one('slow')], []], swaps: [[one('new')], 1], zip: [[one('zipped')], 'zipimporter', true], kept: [one('kept')],
      late: [[], [one('late'), 'second'], true], copy: 'copied', bare: [one('bare')], asked: [null, ['not_there']], on: true });
  });

  test('a finder that puts its own loader around that of the others: a step runs once, wherever that finder stands, and the loader stays', async () => {
    const script = path.join(folder({ 'shop.py': '', 'app.py': `import importlib.util, json, sys
ran = []
if '_but_why' in sys.modules:
    from _but_why import hooks
    hooks.when_loaded('shop', lambda module: ran.append('step'))
class Around:
    def __init__(self, loader): self.loader = loader
    def create_module(self, spec): return self.loader.create_module(spec)
    def exec_module(self, module):
        self.loader.exec_module(module)
        ran.append('around')
        if 'late' in sys.argv: hooks.when_loaded('shop', lambda module: ran.append('late step'))
class Wraps:
    busy = False
    def find_spec(self, name, path=None, target=None):
        if self.busy or name != 'shop': return None
        self.busy = True
        try: spec = importlib.util.find_spec(name)
        finally: self.busy = False
        spec.loader = Around(spec.loader)
        return spec
sys.meta_path.insert(1 if 'behind' in sys.argv else 0, Wraps())
import shop
print(json.dumps([sorted(ran), type(shop.__loader__).__name__, shop.__spec__.loader is shop.__loader__]))` }), 'app.py');
    assert.deepEqual(await json(script, { old, tool: null }), [['around'], 'Around', true]);
    const seen = {};
    for (const how of ['in front', 'behind', 'in front, late', 'behind, late']) seen[how] = await json(script, { old, args: how.split(', ') });
    const once = [['around', 'step'], 'Around', true], late = [['around', 'late step', 'step'], 'Around', true];
    assert.deepEqual(seen, { 'in front': once, behind: once, 'in front, late': late, 'behind, late': late });
  });

  test('a finder that finds no modules, only packages that are installed', async () => {
    const script = path.join(folder({ 'shop.py': '', 'app.py': `import json, sys
seen = []
if '_but_why' in sys.modules:
    from _but_why import hooks
    hooks.when_loaded('shop', lambda module: seen.append(1))
class Installed:
    def find_distributions(self, context=None): return []
sys.meta_path.insert(1 if '_but_why' in sys.modules else 0, Installed())
try: import shop
except AttributeError as error: seen.append(str(error))
print(json.dumps(seen))` }), 'app.py');
    const how = { old, options: ['-W', 'ignore'] }, plain = await json(script, { ...how, tool: null });
    assert.equal(plain.length, old ? 1 : 0);                 // Python 3.11 itself stumbles over it
    assert.deepEqual(await json(script, how), old ? plain : [1]);
  });

  test('a library that another thread is loading is not seen before its step has run', async () => {
    const script = path.join(folder({ 'shop.py': 'import time\nconnect = 1\ntime.sleep(0.3)', 'app.py': `import json, sys, threading, time
from _but_why import hooks
inside, seen = threading.Event(), []
def step(module):
    inside.set()
    time.sleep(0.3)
    module.connect = 'wrapped'
def load(): import shop
def use():
    inside.wait()
    import shop
    seen.append(shop.connect)
threads = [threading.Thread(target=work) for work in (load, use)]
for one in threads: one.start()
while 'shop' not in sys.modules: time.sleep(0.01)
hooks.when_loaded('shop', step)
for one in threads: one.join()
print(json.dumps(seen))` }), 'app.py');
    assert.deepEqual(await json(script, { old }), ['wrapped']);
  });

  test('a library that the app loads lazily stays so, and gets to each step once', async () => {
    const script = path.join(folder({ 'shop.py': "print('loads')\nconnect = 1", 'app.py': `import importlib.util, sys
from _but_why import hooks
hooks.when_loaded('shop', lambda module: print('first', module.connect))
spec = importlib.util.find_spec('shop')
spec.loader = importlib.util.LazyLoader(spec.loader)
shop = sys.modules['shop'] = importlib.util.module_from_spec(spec)
spec.loader.exec_module(shop)
hooks.when_loaded('shop', lambda module: print('second', module.connect))
print('not yet')
print(shop.connect)` }), 'app.py');
    assert.deepEqual(await run(script, { old }), { out: 'not yet\nloads\nfirst 1\nsecond 1\n1\n', err: '' });
  });

  test('a finder from before `find_spec` is asked as without the tool', async () => {
    const script = path.join(folder({ 'ancient.py': "came = 'from the path'", 'app.py': `import sys, types
if '_but_why' in sys.modules:
    from _but_why import hooks
    hooks.when_loaded('ancient', lambda module: None)
class Old:
    def find_module(self, name, path=None): return self if name == 'ancient' else None
    def load_module(self, name):
        module = sys.modules[name] = types.ModuleType(name)
        module.came, module.__loader__ = 'from the old finder', self
        return module
sys.meta_path.insert(1 if '_but_why' in sys.modules else 0, Old())
import ancient
print(ancient.came)` }), 'app.py');
    const plain = await run(script, { old, tool: null, options: ['-W', 'ignore'] });
    assert.equal(plain.out, old ? 'from the old finder\n' : 'from the path\n');
    assert.deepEqual(await run(script, { old, options: ['-W', 'ignore'] }), plain);
  });

  test('a request stays with its threads and tasks, and with no others', async () => {
    const script = path.join(folder({ 'app.py': `import asyncio, contextvars, json, sys, threading
from _but_why import context
report = {}
def now(): return [context.current(), context.carried.get()]
def inside(name, wait, into):
    token = context.enter(name)
    place = context.carried.set((name,))
    try:
        wait()
        into[name] = now()
    finally:
        context.carried.reset(place)
        context.leave(token)
    into[name].append(now())
threads, both = {}, threading.Barrier(2)
running = [threading.Thread(target=inside, args=(name, both.wait, threads)) for name in 'ab']
for one in running: one.start()
for one in running: one.join()
async def task(name, into):
    token = context.enter(name)
    context.carried.set((name,))
    await asyncio.sleep(0.01)
    into[name] = [now(), await asyncio.to_thread(now), await asyncio.create_task(later())]
    context.leave(token)
    into[name].append(context.current())
async def later(): return now()
async def all_of(into): await asyncio.gather(task('c', into), task('d', into))
tasks = {}
asyncio.run(all_of(tasks))
token = context.enter('e')
alone = []
one = threading.Thread(target=lambda: alone.append(now()), **({ 'context': contextvars.Context() } if sys.version_info >= (3, 14) else {}))
one.start(); one.join()
contextvars.copy_context().run(context.leave, token)
elsewhere = context.current()
context.leave(token); context.leave(token)
print(json.dumps({ 'threads': threads, 'tasks': tasks, 'alone': alone, 'end': [elsewhere, context.current()] }))` }), 'app.py');
    const none = [null, null];
    assert.deepEqual(await json(script, { old }), {
      threads: { a: ['a', ['a'], none], b: ['b', ['b'], none] },
      tasks: Object.fromEntries(['c', 'd'].map((name) => [name, [[name, [name]], [name, [name]], [name, [name]], null]])), alone: [none], end: ['e', null],
    });
  });

  test('the time always goes on, and an id of a request begins with the mark of the run', async () => {
    const script = path.join(folder({ 'app.py': `import json, threading, time
from _but_why import context
ticks = []
def ask():
    mine = [context.tick() for _ in range(5000)]
    assert all(a < b for a, b in zip(mine, mine[1:]))
    ticks.extend(mine)
running = [threading.Thread(target=ask) for _ in range(4)]
for one in running: one.start()
for one in running: one.join()
ids = [context.new_id(), context.new_id()]
context.renew_mark()
print(json.dumps({ 'different': len(set(ticks)), 'near': abs(ticks[-1] - time.time() * 1000) < 1000, 'ids': ids, 'mark': context.mark(), 'next': context.new_id() }))` }), 'app.py');
    const { different, near, ids, mark, next } = await json(script, { old });
    assert.deepEqual([different, near], [20_000, true]);
    for (const id of [...ids, next]) assert.match(id, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    assert.deepEqual([ids.every((id) => id.startsWith('c0ffee00-')), ids[0] === ids[1], mark === 'c0ffee00', next.startsWith(`${mark}-`)], [true, false, false, true]);
  });

  // Python changes threads in the middle of `tick` only when somebody traces it, as a debugger or a tool for coverage does. Such a thread then stops there for good.
  test('the time also goes on at the very end of Python, where a thread can have been stopped as it asked for it', async () => {
    const script = path.join(folder({ 'worker.py': `import threading
from _but_why import context
def traced(frame, event, arg): return traced
def work(tick=context.tick):
    while True: tick()
threading.settrace(traced)
for _ in range(3): threading.Thread(target=work, daemon=True).start()`, 'app.py': `import json, os, sys, time
from _but_why import context
class Last:
    def __del__(self, tick=context.tick, write=os.write, text=json.dumps, is_ending=sys.is_finalizing):
        write(1, text([is_ending(), tick() < tick() < tick()]).encode())
last = Last()
import worker
time.sleep(0.05)` }), 'app.py');
    for (let round = 0; round < 4; round++) assert.deepEqual(await json(script, { old, timeout: 10_000 }), [true, true]);
  });

  test('the first error of the tool turns it off, once, and no error of the app is taken for one', async () => {
    const script = path.join(folder({ 'app.py': `import json, os
from _but_why import guard
ends, ran = [], []
class Textless(Exception):
    def __str__(self): raise OSError('no text')
def bad(word): raise Textless(word)
def broken_end(reason): raise OSError
def ctrl_c(): raise KeyboardInterrupt
guard.when_off(broken_end)
guard.when_off(ends.append)
good = guard.quietly(lambda a, b: a + b, 1, 2)
try: guard.quietly(ctrl_c)
except KeyboardInterrupt: good = [good, guard.is_on()]
report = [good, guard.quietly(bad, 'first', default=7), guard.is_on(), guard.quietly(ran.append, 1, default=8), ran]
guard.turn_off('second')
print(json.dumps([*report, ends]))` }), 'app.py');
    const { 5: ends, ...report } = await json(script, { old });
    assert.deepEqual(Object.values(report), [[3, true], 7, false, 8, []]);
    assert.equal(ends.length, 1);
    assert.match(ends[0], /^Textless in guard\.py:\d+$/);
    const later = path.join(folder({ 'app.py': "import json, os\nfrom _but_why import guard\nends = []\nguard.when_off(ends.append)\nos.environ['NODE_ENV'] = 'production'\nprint(json.dumps([guard.is_on(), ends]))" }), 'app.py');
    assert.deepEqual(await json(later, { old }), [false, ['production']]);
  });

  test('the reason says what failed and where in the tool, and never holds a value of the app', async () => {
    const tool = await withPart('link', "from . import guard\ndef start():\n    guard.when_off(print)\n    return int('hunter2 4111 1111')");
    const nothing = path.join(folder({ 'app.py': '' }), 'app.py');
    assert.deepEqual(await run(nothing, { old, tool }), { out: 'ValueError in link.py:4\n', err: '' });
    const script = path.join(folder({ 'app.py': `import json
from _but_why import guard
class Odd(type):
    @property
    def __name__(self): raise OSError
class Strange(Exception, metaclass=Odd): pass
def of(make):
    try: make()
    except Exception as error: return guard.reason_of(error)
def strange(): raise Strange
print(json.dumps([of(lambda: int('hunter2')), of(strange), guard.reason_of(KeyError('hunter2'))]))` }), 'app.py');
    assert.deepEqual(await json(script, { old }), ['ValueError', 'an error', 'KeyError']);
  });
});
