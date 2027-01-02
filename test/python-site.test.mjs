import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import { environment } from '../scripts/python.mjs';
import { allowed } from './support/speed.mjs';

const source = fileURLToPath(new URL('../src/python/_but_why', import.meta.url));
const { BUT_WHY_PYTHON: python, BUT_WHY_PYTHON_OLD: oldPython } = process.env;
const programs = [['Python 3.15', python, 'BUT_WHY_PYTHON'], ['Python 3.11', oldPython, 'BUT_WHY_PYTHON_OLD']]
  .map(([name, program, variable]) => ({ name, program, skip: program ? false : `no ${name}: set ${variable} to its program` }));

/** A test for each of the two versions. */
function each(name, body) {
  for (const { name: version, program, skip } of programs) test(`${name} (${version})`, { skip }, (t) => body(program, t));
}

let folder, tool, tick, count = 0;
before(async () => {
  folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bw-python-site-')));
  // Without `sitecustomize.py`, which would take the folder out of the path again: here the app itself asks for a part of the tool.
  tool = path.join(folder, 'the tool');
  await cp(source, path.join(tool, '_but_why'), { recursive: true, filter: (file) => !file.endsWith('__pycache__') });
  // The milliseconds before its start that the tool wants a file to be saved, to take it for the text that the app loaded.
  tick = Number(/^A_TICK = ([\d_]+)/m.exec(await readFile(path.join(tool, '_but_why/site.py'), 'utf8'))[1].replaceAll('_', '')) / 1e6;
});
after(() => rm(folder, { recursive: true, force: true }));

const PACKAGES = 'lib/site-packages';
/** What stands for a driver, and for a library between two calls of the app. At the end the driver tells each query with its place. */
const DRIVER = `
import atexit, json
from _but_why.site import place_now
told = []
def execute(query):
    site, stack = place_now(query)
    told.append({'query': query, 'site': site, 'stack': stack})
atexit.register(lambda: print(json.dumps(told)))
`;
const LIBRARY = `
def call(step, *args):
    return step(*args)
def deep(left, step):
    return deep(left - 1, step) if left else step()
`;

/** Runs app.py of these files in a project of its own, and gives what it printed last. */
async function run(program, files, { name = `app-${++count}`, args = [], more = {} } = {}) {
  const root = path.join(folder, name);
  for (const [file, text] of Object.entries({ [`${PACKAGES}/driver.py`]: DRIVER, [`${PACKAGES}/library.py`]: LIBRARY, ...files })) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  // A person saves the files and then types the command. A test is faster than that: on some computers Python has started before the tick is over,
  // and the tool would take the files for ones that were saved while the app ran.
  await wait(2 * tick);
  const PYTHONPATH = [tool, path.join(root, PACKAGES)].join(path.delimiter);
  const env = { ...process.env, PYTHONPATH, BUT_WHY_ROOT: root, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', ...more };
  const { stdout, stderr } = await promisify(execFile)(program, [...args, 'app.py'], { cwd: root, env, timeout: 60_000 });
  assert.equal(stderr, '');
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

/** One after the other. */
async function runAll(program, apps) {
  const told = [];
  for (const files of apps) told.push(await run(program, files));
  return told;
}

/** The number of the line that ends with this mark. */
function lineOf(code, mark = 'mark') {
  const line = code.split('\n').findIndex((text) => text.endsWith(`# ${mark}`)) + 1;
  assert.ok(line, `no line with # ${mark}`);
  return line;
}
const linesOf = ({ stack }) => stack?.map(({ line, wrote }) => (wrote ? `${line} wrote it` : line)) ?? null;

each('the line of the call itself, not the first one of its statement', async (program) => {
  const code = `from driver import execute
def both(*values): return values
class Db:
    def cursor(self): return self
    def execute(self, query): execute(query)  # method
def buy():
    return both(
        1,
        execute(  # mark
            'select coins from players',
        ),
    )
def chain(db):
    return (db
        .cursor()
        .execute('select 1'))  # chain
buy()
chain(Db())
`;
  const [one, two] = await run(program, { 'app.py': code });
  assert.deepEqual(one.site, { file: 'app.py', line: lineOf(code) });
  assert.deepEqual(two.stack.slice(0, 2).map(({ line }) => line), [lineOf(code, 'method'), lineOf(code, 'chain')]);
  assert.match(one.stack[0].block, /^[0-9a-f]{8}:0$/);
  assert.match(one.stack[0].spot, /^3:8-5:9/, 'from the call to its end');
  assert.deepEqual(one.stack.map((place) => Object.keys(place).join()), ['file,line,block,spot,wrote', 'file,line,block,spot']);
});

each('a project folder and a file with a space and Turkish letters', async (program) => {
  const code = "from driver import execute\ndef göster():\n    execute('select ad from ürünler')  # mark\n";
  const app = "import sys\nimport görünüm\nsys.path.append('iç klasör')\nimport İşler\ngörünüm.göster()\nİşler.göster()\n";
  const told = await run(program, { 'görünüm.py': code, 'iç klasör/İşler.py': code, 'app.py': app }, { name: `Dükkân projem ${++count}` });
  assert.deepEqual(told.map(({ site }) => site), [{ file: 'görünüm.py', line: 3 }, { file: 'iç klasör/İşler.py', line: 3 }]);
});

each('packages, the environment of the app, the tool and code without a file are skipped, a call through the standard library is found', async (program) => {
  const name = `skipped-${++count}`, root = path.join(folder, name), own = 'node_modules/@dotgist/but-why/dist/python';
  await promisify(execFile)(program, ['-m', 'venv', '--without-pip', path.join(root, '.venv')]);
  await cp(path.join(tool, '_but_why'), path.join(root, own, '_but_why'), { recursive: true });
  const code = `import contextlib, functools, importlib.util, sys
from driver import execute
from _but_why import wrapper
from library import call
spec = importlib.util.spec_from_file_location('in_environment', sys.path[0] + '/.venv/in_environment.py')
inside = importlib.util.module_from_spec(spec)
spec.loader.exec_module(inside)

def in_package():
    call(execute, 'select 1')  # package
def in_environment():
    inside.call(execute, 'select 1')  # environment
def in_tool():
    wrapper.call(execute, 'select 1')  # tool

@contextlib.contextmanager
def transaction():
    execute('begin')  # begin
    yield
def in_standard_library():
    with transaction():  # with
        pass

def once(query):
    execute(query)  # once
def in_decorator():
    functools.singledispatch(once)('select 1')  # decorator

def in_made_code():
    made = {}
    exec('def send(step): step("select 1")', made)
    made['send'](execute)  # made
def in_template():
    made = {}
    exec(compile('def root(step): step("select 1")', sys.path[0] + '/list.html', 'exec'), made)
    made['root'](execute)  # template
for step in in_package, in_environment, in_tool, in_standard_library, in_decorator, in_made_code, in_template:
    step()
`;
  const files = { 'app.py': code, '.venv/in_environment.py': LIBRARY, [`${own}/_but_why/wrapper.py`]: LIBRARY, 'list.html': 'a list\n' };
  const PYTHONPATH = [path.join(root, own), path.join(root, PACKAGES)].join(path.delimiter);
  const inEnvironment = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const told = await run(inEnvironment, files, { name, more: { PYTHONPATH } });
  const marks = ['package', 'environment', 'tool', 'begin', 'once', 'made', 'template'];
  assert.deepEqual(told.map(({ site }) => site), marks.map((mark) => ({ file: 'app.py', line: lineOf(code, mark) })));
  assert.deepEqual([told[3], told[4]].map(({ stack }) => stack[1].line), [lineOf(code, 'with'), lineOf(code, 'decorator')]);
});

each('without any code of the app there is no line', async (program) => {
  const code = "import threading\nfrom driver import execute\nthread = threading.Thread(target=execute, args=('select 1',))\nthread.start()\nthread.join()\n";
  assert.deepEqual(await run(program, { 'app.py': code }), [{ query: 'select 1', site: null, stack: null }]);
});

each('the calls that led to a line: three at most, and behind a library only one that holds the text', async (program) => {
  const db = 'from driver import execute\ndef send(query):\n    execute(query)  # mark\n';
  const code = `from db import send
from library import call
TEXT = 'select id from players'
def one(): send('select coins from players')  # one
def two(): one()  # two
def three(): two()
def holds(): call(send, 'select coins from players')  # holds
def names(): call(send, TEXT)
three()
holds()
names()
`;
  const told = await run(program, { 'db.py': db, 'app.py': code });
  const [send, one, two, holds] = [lineOf(db), ...['one', 'two', 'holds'].map((mark) => lineOf(code, mark))];
  assert.deepEqual(told.map(linesOf), [[send, `${one} wrote it`, two], [send, `${holds} wrote it`], [send]]);
  assert.deepEqual(told[0].stack.map(({ file }) => file), ['db.py', 'app.py', 'app.py']);
});

each('a call keeps its name when something else in the file changes, not when the code around it does', async (program) => {
  const code = `from driver import execute
def other():
    return 1
class Shop:
    def first(self):
        return 1
    def buy(self):
        execute('select 1'), execute('select 1')  # mark
        return self
Shop().buy().buy()
`;
  const moved = code.replace('def other', 'def another():\n    return [\n\n    ]\ndef other'), changed = code.replace('return 1\n    def buy', 'return 2\n    def buy');
  const [first, second, third] = await runAll(program, [code, moved, changed].map((text) => ({ 'app.py': text })));
  const namesOf = (told) => told.map(({ stack: [{ block, spot }] }) => `${block} ${spot}`);
  assert.deepEqual([first, second].map((told) => told[0].site.line), [code, moved].map((text) => lineOf(text)));
  assert.deepEqual(namesOf(second), namesOf(first));
  assert.notEqual(namesOf(third)[0], namesOf(first)[0]);
  assert.equal(new Set(namesOf(first)).size, 2, 'two calls in one line are two');
  assert.equal(new Set(first.map(({ stack }) => stack[1].spot)).size, 2, 'so are two in one chain');
  assert.match(first[0].stack[0].block, /:3$/, 'the function in the class');
  assert.match(first[0].stack[1].block, /:-1$/, 'no function around it');
});

each('a text that is nothing but braces does not cost the line', async (program) => {
  const code = `from driver import execute
def send(query): execute(query)
def ship():
    send('update orders set shipped = 1')  # mark
    return '{"event": "update orders"}'
ship()
`;
  assert.deepEqual((await run(program, { 'app.py': code })).map(linesOf), [[2, `${lineOf(code)} wrote it`, 6]]);
});

each('outside of a function the strings of the app are not kept', async (program) => {
  const code = `import json, sys
from _but_why import site
def send(query): return site.place_now(query)
n = 0
while n < 40:
    large, small, text = 'from parts ' * 2000 + str(n), f'a name {n}', 'insert into parts (a) values (%s)'
    _, stack = send(text)
    n += 1
kept = [value for key in site.writers for value in key if type(value) is str]
print(json.dumps([len(site.writers), sum(map(sys.getsizeof, kept)), [place.get('wrote') for place in stack]]))
`;
  const [keys, bytes, wrote] = await run(program, { 'app.py': code });
  assert.deepEqual([keys, wrote], [1, [null, true]], 'the same query in the same loop is the same key');
  assert.ok(bytes < 1000, `${bytes} bytes`);
});

each('two calls never have the same name, however close they stand', async (program) => {
  const code = `import driver
def run(label): driver.execute(label); return Lazy(label)
def both(*values): pass
class Lazy:
    def __init__(self, label): self.label = label
    def tell(self, what): driver.execute(f'{self.label} {what}'); return self
    def __contains__(self, value): return bool(self.tell('contains'))
    def __add__(self, other): return self.tell('add')
    def __iter__(self): return iter(self.tell('iter') and ())
    def __enter__(self): return self.tell('enter')
    def __exit__(self, *_): self.tell('exit')
def contains(): return 1 in run('contains')
def adds(): return Lazy('adds') + run('adds')
def loops():
    for one in run('loops'): pass
def opens():
    with run('opens'): pass
def nested():
    both(run(
        'inner'
    ), run(
        'outer'
    ))
    return both(both(run('deep'),
    ), run('side'),
    )
contains(), adds(), loops(), opens(), nested()
run('same')
run('same')
run('twice'); run('twice')
`;
  for (const args of [[], ['-X', 'no_debug_ranges']]) {
    const told = await run(program, { 'app.py': code }, { args });
    const names = told.map(({ stack }) => stack.find(({ line }) => line > 11)).map(({ block, spot }) => `${block} ${spot}`);
    assert.equal(names.length, 17);
    assert.deepEqual(names.filter((name, i) => names.indexOf(name) !== i), []);
    assert.ok(names.every((name) => /^[0-9a-f]{8}(\.1)?:(0|-1) \d/.test(name)), names.join('\n'));
  }
});

each('behind an await: the line of the call that it waits for', async (program) => {
  const code = `import asyncio
import driver
async def leaf(): driver.execute('select 1')
def call(): return leaf()
class Db:
    def cursor(self): return self
    async def execute(self, query): driver.execute(query)
    async def __aenter__(self): driver.execute('enter')
    async def __aexit__(self, *_): driver.execute('exit')
    def __aiter__(self): return self
    async def __anext__(self): driver.execute('next'); raise StopAsyncIteration
def db(*_): return Db()
async def chain():
    return await (
        db()
        .cursor()
        .execute('select 1')  # chain
    )
async def plain(): await db().execute('select 1')  # plain
async def spread():
    await db().execute(  # spread
        ' '.join(['select',
                  '1']),
    )
async def named():
    waiting = leaf()
    await (
        waiting  # named
    )
async def opens():
    async with db(  # with
        1,
    ):
        pass
async def loops():
    async for row in db(  # for
        1,
    ):
        pass
async def gathers():
    await asyncio.gather(
        leaf(),
        chain(),
    )
def inner():
    yield driver.execute('select 1')
def generates():
    yield from (
        inner()  # from
    )
async def main():
    for step in chain, plain, spread, named, opens, loops: await step()
    list(generates())
    await gathers()
asyncio.run(main())
`;
  const linesWith = async (...args) => (await run(program, { 'app.py': code }, { args })).map(({ stack }) => stack[1]?.line ?? null);
  const lines = await linesWith(), expected = ['chain', 'plain', 'spread', 'named', 'with', 'with', 'for', 'from'].map((mark) => lineOf(code, mark));
  assert.deepEqual(lines.slice(0, 8), expected);
  assert.equal(lines.at(-1), lineOf(code, 'chain'), 'a task has no line of who made it');
  // Without the columns nobody can tell where an await ends. Then only one that stands in a single line has its line.
  const [chain, plain, spread, named, ...others] = await linesWith('-X', 'no_debug_ranges');
  assert.deepEqual([chain, plain, spread, named, ...others.slice(0, 4)], [null, expected[1], null, null, ...expected.slice(4, 7), null]);
});

each('an await of one of two calls has no line, unless both stand in the same one', async (program) => {
  const code = `import asyncio
import driver
async def leaf(): driver.execute('select 1')
async def lines(is_first):
    await (
        leaf()
        if is_first
        else leaf()
    )
async def line(is_first):
    await (leaf() if is_first else leaf())  # line
async def main():
    for is_first in True, False: await lines(is_first); await line(is_first)
asyncio.run(main())
`;
  const told = (await run(program, { 'app.py': code })).map(({ stack }) => stack[1]?.line ?? null);
  assert.deepEqual(told, [null, lineOf(code, 'line'), null, lineOf(code, 'line')]);
});

each('the call that holds the text of the query wrote it, in whatever way the text is put together', async (program) => {
  const code = `from driver import execute
from texts import IMPORTED
TEXT = '''
  select *
  from   orders where id = ?
'''
def run(query):
    return execute(query)
def plain(): run('select id from orders')  # plain
def pieces(table='orders'): run(f'select {table}.id, {1 + 1} from orders where id = {7!r} limit 1')  # pieces
def constant(): run(TEXT)  # constant
def imported(): run(IMPORTED)  # imported
def signs(): run('update orders set a = %s, b = %(b)s where c = :c and d = $1')  # signs
def formatted(): run('select {} from orders where id = {id}'.format('a', id=1))  # formatted
def local():
    query = 'insert into orders (id) '
    query += 'values (1)'
    return run(query)  # local
def listed():
    for query in ('delete from orders', 'select 1 from carts join orders on true'):
        run(query)  # listed
def orm(): run(' '.join(['SELECT', '"orders"."id"', 'FROM', '"orders"']))
def without_table(): run('select 1')
def helper(query):
    'Sends one from orders.'
    return run(query)
def through(): helper('select 2 from orders')  # through
`;
  const names = ['plain', 'pieces', 'constant', 'imported', 'signs', 'formatted', 'local', 'listed', 'orm', 'without_table', 'through'];
  const app = `import shop\n${names.map((name) => `shop.${name}()\n`).join('')}`;
  const told = await run(program, { 'shop.py': code, 'texts.py': "IMPORTED = 'select a from orders'\n", 'app.py': app });
  const at = (mark) => [`shop.py:${lineOf(code, mark)}`];
  assert.deepEqual(told.map(({ stack }) => stack.filter((place) => place.wrote).map(({ file, line }) => `${file}:${line}`)),
    [...['plain', 'pieces', 'constant', 'imported', 'signs', 'formatted', 'local', 'listed', 'listed'].map(at), [], [], at('through')]);
});

each('a helper that only hands a query on did not write it, whatever it knows about queries', async (program) => {
  const helpers = {
    looks: "    if 'from parts' in query: pass\n    return execute(query)",
    compares: "    if query.startswith('select * from parts'): pass\n    return execute(query)",
    compares_local: "    sent = query.strip()\n    if sent.startswith('select * from parts'): pass\n    return execute(sent)",
    sends_shorter: "    execute('select * from parts')\n    return execute(query)",
    sends_shorter_local: "    execute('select * from parts')\n    sent = query.strip()\n    return execute(sent)",
    other_table: "    sent = query or 'select * from part'\n    return execute(sent)",
    explains: "    'select * from parts'\n    sent = query.strip()\n    return execute(sent)",
    remembers: "    global LAST\n    LAST = sent = query.strip()\n    return execute(sent)",
    knows: "    sent = query.strip()\n    if sent == TEXT: pass\n    return execute(sent)",
  };
  const code = ["from driver import execute\nLAST = None\nTEXT = 'select * from parts where id = 7'\nTEXTS = {'one': TEXT}", ...Object.entries(helpers).map(([name, body]) =>
    `def ${name}(query):\n${body}\ndef page_${name}(): ${name}('select * from parts where id = 7')  # ${name}`), ''].join('\n');
  const names = Object.keys(helpers), app = `import shop\n${names.map((name) => `shop.page_${name}()\n`).join('')}`;
  const told = (await run(program, { 'shop.py': code, 'app.py': app })).filter(({ query }) => query.endsWith('7'));
  assert.deepEqual(told.map(({ stack }, i) => [names[i], stack.find((place) => place.wrote)?.line ?? null]), names.map((name) => [name, lineOf(code, name)]));
});

each('a helper is not marked either when nobody knows who wrote the query', async (program) => {
  const code = `from driver import execute
LAST = None
TEXTS = {'one': 'select * from parts where id = 7'}
def compares(query):
    if query.startswith('select * from parts'): pass
    return execute(query)
def finds(query):
    sent = query.strip()
    if 'from parts' in sent: pass
    return execute(sent)
def explains(query):
    'select * from parts'
    sent = query.strip()
    return execute(sent)
def remembers(query):
    global LAST
    LAST = sent = query.strip()
    return execute(sent)
def page(send): send(TEXTS['one'])
for send in compares, finds, explains, remembers: page(send)
`;
  assert.deepEqual((await run(program, { 'app.py': code })).map(({ stack }) => stack.filter((place) => place.wrote)), [[], [], [], []]);
});

each('a helper with the query in a variable of its own is not marked for a text that only begins like it', async (program) => {
  const code = `from driver import execute
TEXTS = {'one': 'select * from parts where id = 7'}
class Texts: ONE = 'select * from parts where id = 7'
def begins(query):
    sent = query.strip()
    if sent.startswith('select * from parts'): pass
    return execute(sent)
def mentions(query):
    sent = query
    if 'from parts' in sent or 'select' in sent: pass
    return execute(sent)
def from_dict(send): send(TEXTS['one'])
def from_class(send): send(Texts.ONE)
def in_braces(send, table='parts'): send(f'select * from {table} where id = 7')
for send in begins, mentions:
    from_dict(send), from_class(send), in_braces(send)
def find(id):
    query = f'select * from parts where id = {id}'
    return execute(query)  # find
def save(rows):
    query = 'insert into parts (id, name) values ' + ', '.join(['(%s, %s)'] * len(rows))
    return execute(query)  # save
find(7), find("'a b'"), save([1, 2])
`;
  const wrote = (await run(program, { 'app.py': code })).map(({ stack }) => stack.find((place) => place.wrote)?.line ?? null);
  assert.deepEqual(wrote, [...Array(6).fill(null), ...['find', 'find', 'save'].map((mark) => lineOf(code, mark))]);
});

/** Ways to build a query in a variable. RUN is the helper that sends it. */
const BUILT = {
  added: "sql = 'select * from parts'\nif a: sql += ' where status = %s'\nreturn RUN(sql)",
  joined: "where = ['a = %s', 'b = %s']\nsql = 'select * from parts where ' + ' and '.join(where)\nreturn RUN(sql)",
  two_values: "sql = f\"select * from parts where name = '{a}' and n = {b}\"\nreturn RUN(sql)",
  columns: "sql = f'select {cols} from parts where id = 7'\nreturn RUN(sql)",
  updated: "sql = 'update parts set ' + ', '.join(f'{name} = %s' for name in ('a', 'b')) + ' where id = %s'\nreturn RUN(sql)",
  whole: "sql = 'select * from parts where a = %s and b in (%s, %s) order by id'\nreturn RUN(sql)",
  one_value: "sql = f\"select * from parts where name = '{a}'\"\nreturn RUN(sql)",
  default_text: "sql = None\nsql = sql or 'select * from parts'\nreturn RUN(sql)",
  // And what people write besides.
  in_steps: "base = 'select * from parts'\nsql = base + f' where id = {b}'\nsql = f'{sql} and a = {a}'\nreturn RUN(sql)",
  in_branches: "sql = ''\nif a: sql = 'select * from parts where a = 1'\nelse: sql = 'select * from parts'\nsql += f' order by {cols}'\nreturn RUN(sql)",
  either: "sql = 'select * from parts where a = 1' if a else 'select * from parts'\nsql += f' order by {cols}'\nreturn RUN(sql)",
  appended: "parts = []\nparts.append('select * from parts')\nif a: parts.append('where a = %s')\nreturn RUN(' '.join(parts))",
  walked: "for sql in ALL: RUN(sql + f' order by {cols}')",
  named_at_once: "if (sql := f'select * from parts order by {cols}'): return RUN(sql)",
  in_a_closure: "sql = 'select * from parts'\nif a: sql += ' where status = %s'\ndef work(): return execute(sql)\nreturn call(work)",
  in_a_list: "sql = 'select * from parts'\nif a: sql += ' where status = %s'\nreturn [RUN(sql) for _ in (1,)]",
};

each('a function that builds its query in a variable wrote it, also as a method', async (program) => {
  const shapes = Object.entries(BUILT), indent = (text, by) => text.replaceAll(/^/gm, by);
  // The mark is in the line of the call, the last one.
  const code = `from driver import execute
from library import call
ALL = ('select * from parts', 'delete from orders')
def run(sql): return execute(sql)
class Db:
    def run(self, sql): return execute(sql)
class Parts(Db):
${shapes.map(([name, body]) => `    def ${name}(self, a, b, cols):\n${indent(body.replaceAll('RUN', 'self.run'), '        ')}  # method ${name}`).join('\n')}
${shapes.map(([name, body]) => `def ${name}(a, b, cols):\n${indent(body.replaceAll('RUN', 'run'), '    ')}  # function ${name}`).join('\n')}
ALL = ALL[:1]
${shapes.map(([name]) => `Parts().${name}('x y', 2, 'a, b'), ${name}('x y', 2, 'a, b')`).join('\n')}
`;
  const wrote = (await run(program, { 'app.py': code })).map(({ stack }) => stack.find((place) => place.wrote)?.line ?? null);
  const names = new Map(shapes.flatMap(([name]) => ['method', 'function'].map((kind) => [lineOf(code, `${kind} ${name}`), `${kind} ${name}`])));
  assert.deepEqual(wrote.map((line) => names.get(line) ?? line), [...names.values()].sort((a, b) => order(a) - order(b)));
  function order(mark) { const [kind, name] = mark.split(' '); return shapes.findIndex(([each]) => each === name) * 2 + (kind === 'function'); }
});

/** Helpers that were given the query and know a text that begins like it. The first ones send that text themselves when they are given none. */
const DEFAULTS = {
  in_the_call: "return execute(q or 'select * from parts')",
  chosen: "return execute(q if q else 'select * from parts')",
  before: "if not q: q = 'select * from parts'\nreturn execute(q)",
  in_its_own: "sent = q\nif not sent: sent = 'select * from parts'\nreturn execute(sent)",
  in_a_variable: "sent = q or 'select * from parts'\nreturn execute(sent)",
};
const HANDED_ON = {
  replaced: "sent = q.replace('select * from parts', 'select id from parts')\nreturn execute(sent)",
  unpacked: "sent, kind = q.strip(), 'select * from parts'\nreturn execute(sent)",
  named_at_once: "if (sent := q.strip()).startswith('select * from parts'): pass\nreturn execute(sent)",
  in_a_with: "with open(__file__) as file:\n    if q.startswith('select * from parts'): pass\n    return more(q, file)",
  in_a_closure: "sent = q.strip()\nif sent.startswith('select * from parts'): pass\ndef work(): return execute(sent)\nreturn call(work)",
  noted: "return execute(q) if q else execute('select * from parts')",
};

each('a helper that knows a text like the one it was given did not write that', async (program) => {
  const helper = (name, body) => `def ${name}(q):\n${body.replaceAll(/^/gm, '    ')}  # ${name}\n`;
  const code = `from driver import execute
from library import call
TEXTS = {'one': 'select * from parts where id = 7', 'same': 'delete from parts'}
PENDING = [TEXTS['one']]
def more(query, *rest): return execute(query)
${Object.entries(DEFAULTS).map(([name, body]) => helper(name, body)).join('')}
${Object.entries(HANDED_ON).map(([name, body]) => helper(`is_${name}`, body)).join('')}
def same(q):
    sent = q.strip()
    if sent == 'delete from parts': pass
    return execute(sent)
def flush():
    sql = PENDING.pop()
    if sql.startswith('select * from parts'): pass
    return execute(sql)
class Repo:
    def __init__(self, sql): self.sql = sql
    def run(self):
        sql = self.sql
        if sql.startswith('select * from parts'): pass
        return execute(sql)
def page(send, name): send(TEXTS[name])
for send in ${[...Object.keys(DEFAULTS), ...Object.keys(HANDED_ON).map((name) => `is_${name}`)].join(', ')}: page(send, 'one')
page(same, 'same'), flush(), Repo(TEXTS['one']).run()
for send in ${Object.keys(DEFAULTS).join(', ')}: send(None)
def found(send): send('select * from parts where id = 7')  # found
for send in ${Object.keys(DEFAULTS).join(', ')}, is_unpacked, same: found(send)
`;
  const told = (await run(program, { 'app.py': code })).map(({ stack }) => stack.find((place) => place.wrote)?.line ?? null);
  const given = Object.keys(DEFAULTS).length + Object.keys(HANDED_ON).length + 3;
  assert.deepEqual(told.slice(0, given), Array(given).fill(null), 'the text is from a dict');
  const marks = [...Object.keys(DEFAULTS), ...Array(Object.keys(DEFAULTS).length + 2).fill('found')];
  assert.deepEqual(told.slice(given), marks.map((mark) => lineOf(code, mark)), 'its own text, and that of the one before it');
});

each('a call that is given no text of its function did not write what another function sends', async (program) => {
  const code = `from driver import execute
QUERIES = {'by_id': 'select * from parts where id = 7', 'all': 'select * from parts'}
KEY = 'by_id'
class Parts:
    SQL = 'select * from parts where id = 8'
    ALL = 'select * from parts'
    @classmethod
    def find(cls): return run(cls.SQL)
    @classmethod
    def all(cls): return run(cls.ALL)
class Lazy:
    def __init__(self, sql): self.sql = sql
    def all(self): return execute(self.sql)
def run(sql): return execute(sql)
def load(name): return run(QUERIES[name])
def of(table): return run(f'select * from {table} where id = 9')
def index():
    run('select * from parts')  # index
    Parts.find()
    load('by_id')
    load(KEY)
    of('parts')
    Parts.all()
    run(QUERIES[KEY])
def view(request):
    run('select * from parts')  # view
    Parts.find()
    load('by_id')
    load(KEY)
    of('parts')
    Parts.all()
    load(request)
    run(QUERIES[request])
def lazy():
    rows = Lazy('select * from parts where id = 6')
    return rows.all()  # lazy
index(), view('by_id'), lazy()
`;
  const wrote = (await run(program, { 'app.py': code })).map(({ stack }) => stack.find((place) => place.wrote)?.line ?? null);
  const expected = [lineOf(code, 'index'), ...Array(6).fill(null), lineOf(code, 'view'), ...Array(7).fill(null), lineOf(code, 'lazy')];
  assert.deepEqual(wrote, expected);
});

each('a helper with a default did not write what it was given, however many variables that went through', async (program) => {
  const code = `from driver import execute
TEXTS = {'one': 'select * from parts where id = 7'}
def steps(q):
    sent = q.strip()
    sql = sent
    if not sql: sql = 'select * from parts'
    return execute(sql)  # steps
def branches(q):
    sent = q.strip()
    if sent: sql = sent
    else: sql = 'select * from parts'
    return execute(sql)  # branches
def around(q):
    first = q
    second = first
    first = second.strip()
    sql = first or 'select * from parts'
    return execute(sql)  # around
def page(send, text): send(text)
def found(send): send('select * from parts where id = 7')  # found
for send in steps, branches, around: page(send, TEXTS['one']), page(send, ''), found(send)
`;
  const wrote = (await run(program, { 'app.py': code })).map(({ stack }) => stack.find((place) => place.wrote)?.line ?? null);
  assert.deepEqual(wrote, ['steps', 'branches', 'around'].flatMap((mark) => [null, lineOf(code, mark), lineOf(code, 'found')]));
});

each('a function with more values than anybody looks at costs no time for them, and nobody is marked', async (program, t) => {
  const code = `import json, time
from _but_why.site import place_now
times, told = [], []
def send(query, rows=()):
    start = time.perf_counter()
    told.append(place_now(query)[1])
    times.append((time.perf_counter() - start) * 1e3)
def small(): send('select 1 from rows')
def seed(a):
    rows = [
${Array.from({ length: 4000 }, (_, i) => `        (${i}, 'name number ${i}', 'a text about thing ${i}'),\n`).join('')}    ]
    sql = 'insert into rows values (?, ?, ?)'
    return send(sql, rows)
def page(): seed(1)
small(), page()
print(json.dumps([times[1], [bool(place.get('wrote')) for place in told[1]]]))
`;
  const [time, wrote] = await run(program, { 'app.py': code });
  t.diagnostic(`${time.toFixed(1)} ms for the first query of a function with 12,000 values in a file of 4,000 lines`);
  assert.deepEqual(wrote, [false, false, false]);
  assert.ok(time < allowed(30), `${time} ms`);
});

each('what started the event loop did not lead to a query in it: a task without code of the app has no line', async (program) => {
  const code = `import asyncio
import alib, driver
async def own(): driver.execute('select 1 from parts')  # own
async def main():
    await asyncio.gather(alib.ask())
    await asyncio.wait_for(alib.ask(), 5)  # waits
    await own()  # main
    await asyncio.gather(own())
asyncio.run(main())
`;
  const alib = "import driver\nasync def ask(): driver.execute('select 1 from parts')\n";
  const told = (await run(program, { 'app.py': code, [`${PACKAGES}/alib.py`]: alib })).map(({ stack }) => stack?.map(({ line }) => line) ?? null);
  // Before 3.12 \`wait_for\` makes a task of its own.
  const [own, main, waits] = ['own', 'main', 'waits'].map((mark) => lineOf(code, mark));
  assert.deepEqual(told, [null, program === oldPython ? null : [waits], [own, main], [own]]);
});

/** A library with views of its own, as an admin has them. */
const SERVED = `import driver
def view(*args, **more):
    driver.execute('select 1 from parts')
    return 'ok'
async def endpoint(request=None):
    driver.execute('select 1 from parts')
    return PlainTextResponse('ok')
def context():
    driver.execute('select 5 from parts')
    return {}
def pooled(request=None):
    driver.execute('select 1 from parts')
    return PlainTextResponse('ok')
try:
    from starlette.responses import PlainTextResponse
except ImportError:
    pass
`;
const sitesOf = (told) => told.map(({ site }) => site?.line ?? null);

each('Flask: a line of the app that only hands the request on stands behind no query, one that asks itself does', async (program) => {
  const code = `from flask import Flask, render_template_string, request
import driver, served
class Shop(Flask):
    def full_dispatch_request(self):
        return super().full_dispatch_request()
    def wsgi_app(self, environ, start_response):
        return super().wsgi_app(environ, start_response)
class Middle:
    def __init__(self, app): self.app = app
    def __call__(self, environ, start_response):
        if environ['PATH_INFO'] == '/mine': driver.execute('select 2 from parts')  # mine
        return self.app(environ, start_response)
app = Shop(__name__)
app.add_url_rule('/library', view_func=served.view)
app.register_error_handler(KeyError, served.view)
@app.route('/own')
def own():
    driver.execute('select 3 from parts')  # own
    return 'ok'
@app.route('/fails')
def fails(): raise KeyError('no part')
@app.route('/drawn')
def drawn():
    return render_template_string('ok')  # drawn
app.context_processor(served.context)
@app.before_request
def before():
    if request.path == '/before': driver.execute('select 4 from parts')  # before
app.wsgi_app = Middle(app.wsgi_app)
client = app.test_client()
for address in '/library', '/own', '/mine', '/fails', '/before', '/drawn': client.get(address)
`;
  const told = await run(await environment('flask', program), { 'app.py': code, [`${PACKAGES}/served.py`]: SERVED });
  // The last one: a library can ask the database for what every page of the app shows. The app's own line drew the page.
  assert.deepEqual(sitesOf(told), [null, lineOf(code, 'own'), lineOf(code, 'mine'), null, lineOf(code, 'before'), lineOf(code, 'drawn')]);
});

each('Starlette and FastAPI: a middleware or a route of the app that only hands the request on stands behind no query', async (program) => {
  const code = `import asyncio
import driver, served
from fastapi import FastAPI
from fastapi.routing import APIRoute
from starlette.applications import Starlette
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import PlainTextResponse
from starlette.routing import Route
class Pure:
    def __init__(self, app): self.app = app
    async def __call__(self, scope, receive, send):
        if scope['path'] == '/mine': driver.execute('select 2 from parts')  # mine
        await self.app(scope, receive, send)
class Based(BaseHTTPMiddleware):
    async def dispatch(self, request, call_next):
        return await call_next(request)
class Routed(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()
        async def custom(request):
            return await handler(request)
        return custom
async def own(request=None):
    driver.execute('select 3 from parts')  # own
    return PlainTextResponse('ok')
star = Starlette(routes=[Route('/library', served.endpoint), Route('/pooled', served.pooled), Route('/own', own), Route('/mine', served.endpoint)])
star.add_middleware(Pure)
star.add_middleware(Based)
fast = FastAPI()
fast.router.route_class = Routed
for address, endpoint in ('/library', served.endpoint), ('/pooled', served.pooled), ('/own', own), ('/mine', served.endpoint):
    fast.add_api_route(address, endpoint, response_class=PlainTextResponse)
@fast.middleware('http')
async def passes(request, call_next):
    return await call_next(request)
fast.add_middleware(Pure)
async def get(app, address):
    scope = {'type': 'http', 'asgi': {'version': '3.0'}, 'http_version': '1.1', 'method': 'GET', 'scheme': 'http', 'path': address, 'raw_path': address.encode(),
             'query_string': b'', 'root_path': '', 'headers': [], 'client': ('127.0.0.1', 1), 'server': ('127.0.0.1', 80)}
    async def receive(): return {'type': 'http.request', 'body': b'', 'more_body': False}
    async def send(message): pass
    await app(scope, receive, send)
async def main():
    for app in star, fast:
        for address in '/library', '/pooled', '/own', '/mine': await get(app, address)
asyncio.run(main())
`;
  const told = await run(await environment('fastapi', program), { 'app.py': code, [`${PACKAGES}/served.py`]: SERVED });
  const one = [null, null, lineOf(code, 'own'), lineOf(code, 'mine'), null];
  assert.deepEqual(sitesOf(told), [...one, ...one]);
});

each('what started the server did not lead to a query of a request: the line of `app.run()` stands behind none', async (program) => {
  const name = `served-${++count}`, root = path.join(folder, name), own = 'node_modules/@dotgist/but-why/dist/python';
  await cp(path.join(tool, '_but_why'), path.join(root, own, '_but_why'), { recursive: true });
  // They stand for the two files of the tool that call the app for each request.
  const watched = 'def watched(app, *args):\n    return app(*args)\n';
  const code = `import driver
from _but_why import asgi, wsgi
from library import call
def view(): driver.execute('select 1 from parts')  # view
def app(step): return step()  # app
def run(watched):
    watched(call, driver.execute, 'select 1 from parts')
    watched(app, view)
run(wsgi.watched), run(asgi.watched)
`;
  const files = { 'app.py': code, [`${own}/_but_why/wsgi.py`]: watched, [`${own}/_but_why/asgi.py`]: watched };
  const PYTHONPATH = [path.join(root, own), path.join(root, PACKAGES)].join(path.delimiter);
  const told = (await run(program, files, { name, more: { PYTHONPATH } })).map(({ stack }) => stack?.map(({ line }) => line) ?? null);
  const stack = [lineOf(code, 'view'), lineOf(code, 'app')];
  assert.deepEqual(told, [null, stack, null, stack]);
});

each('the frames that the tool takes out of the sight of warnings are still its own, whatever file they come from', async (program) => {
  const code = `import os
import sys
import driver
from _but_why.wsgi import passed_over
def view(): driver.execute('select 1 from parts')  # view
def made_in(name, folder=os.path.dirname(sys.modules['_but_why'].__file__)):
    names = {}
    exec(compile('def watched(step): return step()', os.path.join(folder, name), 'exec'), names)
    return passed_over(names['watched'])
for name in ('wsgi.py', 'asgi.py', 'frameworks.py', 'django_.py', 'sqlite.py', 'one_more.py'):
    made_in(name)(view)  # server
`;
  const told = (await run(program, { 'app.py': code })).map(({ stack }) => stack?.map(({ line }) => line) ?? null);
  const view = [lineOf(code, 'view')], all = [...view, lineOf(code, 'server')];
  assert.deepEqual(told, [view, view, all, all, all, all], 'a request begins in the first two');
});

each('what came back from a call is no text that the function sends: a query for each row is not written in the loop', async (program) => {
  const code = `from driver import execute
import db
QUERIES = {'by_id': 'select * from parts where id = 7'}
class Rows(list):
    def reload(self): return run(QUERIES['by_id'])
def run(sql): execute(sql); return Rows([1, 2])
def load(row): return run(QUERIES['by_id'])
def text(sql): return sql
def each_row():
    for part in run('select * from parts'):  # each_row
        load(part)
def results(request):
    rows = run('select * from parts')  # results
    load(rows[0])
    load(rows)
    load(len(rows))
    load([row for row in rows])
    load(f'{rows[0]}')
    rows.reload()
def nested():
    load(run('select * from parts')[0])  # nested
def twice():
    rows = run('select * from parts')  # twice
    run('select * from parts where id = 7')  # the same
    load(rows[0])
def imported():
    from db import load
    run('select * from parts')  # imported
    load('by_id')
def caught():
    try:
        run('select * from parts')  # caught
        raise KeyError('by_id')
    except KeyError as e:
        load(e.args[0])
def wrapped(name):
    sql = text('select * from parts' + (' where name = 1' if name else ''))
    return run(sql)  # wrapped
def paged(sql, page):
    sql = f'{sql} limit {page * 10}'
    return run(sql)
def pages():
    paged('select * from parts order by id', 2)  # pages
    paged(QUERIES['by_id'], 2)
each_row(), results(1), nested(), twice(), imported(), caught(), wrapped(1), pages()
`;
  const db = "from driver import execute\ndef load(name): execute('select * from parts where id = 7')\n";
  const wrote = (await run(program, { 'app.py': code, [`${PACKAGES}/db.py`]: db })).map(({ stack }) => stack.find((place) => place.wrote)?.line ?? null);
  const line = (mark) => lineOf(code, mark);
  assert.deepEqual(wrote, [line('each_row'), null, null, line('results'), ...Array(6).fill(null), line('nested'), null,
    line('twice'), line('the same'), null, line('imported'), null, line('caught'), null, line('wrapped'), line('pages'), null]);
});

each('outside of a function too, a block with a text in it did not write what another function sends', async (program) => {
  const code = `import contextlib
from driver import execute
QUERIES = {'by_id': 'select * from parts where id = 7'}
def run(sql): return execute(sql)
def load(name): return run(QUERIES[name])
@contextlib.contextmanager
def opened(): yield
with opened():
    run('select * from parts')  # block
    load('by_id')
if __name__ == '__main__':
    rows = run('select * from parts')  # main
    load('by_id')
`;
  const wrote = (await run(program, { 'app.py': code })).map(({ stack }) => stack.find((place) => place.wrote)?.line ?? null);
  assert.deepEqual(wrote, [lineOf(code, 'block'), null, lineOf(code, 'main'), null]);
});

each('a helper that only names more values than anybody looks at hands on as any other', async (program) => {
  const code = `from driver import execute
WORDS = tuple(f'word {i}' for i in range(2000))
def check(sql):
    if sql in WORDS: return
    return execute(sql)
def page(): check('select * from parts where id = 3')  # page
page()
`;
  assert.deepEqual((await run(program, { 'app.py': code })).map(linesOf), [[3 + 2, `${lineOf(code, 'page')} wrote it`, lineOf(code, 'page') + 1]]);
});

each('without the columns nobody can read a call, so nobody is marked: the text can stand in another function too', async (program) => {
  const code = `from driver import execute
class Parts:
    ALL = 'select * from parts'
    @classmethod
    def all(cls): return run(cls.ALL)
def run(sql): return execute(sql)
def index():
    run('select * from parts')
    Parts.all()
index()
`;
  const wrote = (await run(program, { 'app.py': code }, { args: ['-X', 'no_debug_ranges'] })).map(({ stack }) => stack.find((place) => place.wrote)?.line ?? null);
  assert.deepEqual(wrote, [null, null]);
});

each('a helper that puts its own text together wrote it, not the page that gave it a row of the same table', async (program) => {
  const code = `from driver import execute
def run(sql): execute(sql); return [1, 2]
class Parts:
    base = 'select * from parts'
    def get(self, id): return run(self.base + ' where id = %s')
def page():
    parts = Parts()
    for part in run('select * from parts'):  # page
        parts.get(part)
page()
`;
  const wrote = (await run(program, { 'app.py': code })).map(({ stack }) => stack.find((place) => place.wrote)?.line ?? null);
  assert.deepEqual(wrote, [lineOf(code, 'page'), null, null]);
});

each('`text` and `dedent` give back the text that they are given, so what is put together in them is sent', async (program) => {
  const code = `from textwrap import dedent
from driver import execute
def text(sql): return sql
def run(sql): return execute(sql)
def found(name):
    sql = text('select * from parts where a = :a and ' + name)
    return run(sql)  # found
def tidy(name):
    return run(dedent(f'''
        select * from parts
        where name = '{name}'
    '''))  # tidy
def rows(sql): return 'a = 1'
def other(name):
    sql = rows('select * from parts where a = :a and ' + name)
    return run('select * from parts where a = :a and ' + sql)
found('b = 2'), tidy('x'), other('b = 2')
`;
  const wrote = (await run(program, { 'app.py': code })).map(({ stack }) => stack.find((place) => place.wrote)?.line ?? null);
  assert.equal(wrote[0], lineOf(code, 'found'));
  assert.ok(wrote[1] >= lineOf(code, 'tidy') - 4 && wrote[1] <= lineOf(code, 'tidy'), `${wrote[1]}`);
  assert.equal(wrote[2], lineOf(code, 'tidy') + 4);
});

each('of two calls with the same text, the inner one wrote it when it stands in the call itself', async (program) => {
  const code = `from driver import execute
TEXT = 'select * from users where id = 7'
def send(query): execute(query)
def find(): send(TEXT)  # find
def page():
    send(TEXT)  # page
    find()
page()
`;
  const wrote = (await run(program, { 'app.py': code })).map(({ stack }) => stack.filter((place) => place.wrote).map(({ line }) => line));
  assert.deepEqual(wrote, [[lineOf(code, 'page')], [lineOf(code, 'find')]]);
});

each('the signs for the values of a query do not count, nor does its layout, but the order does', async (program) => {
  const code = `import driver
def sent(text, query):
    driver.execute(query)
def one(): sent('select a from t where b = %s and c = %(c)s', QUERIES[0])  # one
def two(): sent('select a from t where b = :b and c = ?', QUERIES[1])  # two
def three(): sent('select a::text from t where b = $1', QUERIES[2])  # three
def more(): sent('select a from t where b = ? and c = 1', QUERIES[3])
def order(): sent('update t set a = ? where b = ?', QUERIES[4])
QUERIES = ['select a\\n  from t where b = $1 and c = $2', 'select a from t where b = %(b)s and c = 7', 'select a::text from t where b = ?',
           'select a from t where b = ?', 'select 1 where b = 2 and update t set a = 1']
one(), two(), three(), more(), order()
`;
  const wrote = (await run(program, { 'app.py': code })).map(({ stack }) => stack.find((place) => place.wrote)?.line ?? null);
  assert.deepEqual(wrote, [...['one', 'two', 'three'].map((mark) => lineOf(code, mark)), null, null]);
});

each('outside of a function only the statement itself counts, not every text of the file', async (program) => {
  const code = `import driver
TEXTS = {'all': 'select * from orders'}
def send(query):
    driver.execute(query)  # send
def page():
    send(TEXTS['all'])  # page
page()  # start
if True:
    send('select 1 from orders')  # script
`;
  const [send, page, start, script] = ['send', 'page', 'start', 'script'].map((mark) => lineOf(code, mark));
  assert.deepEqual((await run(program, { 'app.py': code })).map(linesOf), [[send, page, start], [send, `${script} wrote it`]]);
});

each('outside of a function: each call in a line has its own text, and a name in a loop another one each time', async (program) => {
  const code = `import driver
def send(query): driver.execute(query)
send('select 1 from a'); send('select 1 from b')  # line
for table in 'users', 'orders':
    query = 'select id ' + f'from {table}'
    send(query)  # loop
`;
  const wrote = (await run(program, { 'app.py': code })).map(({ stack }) => stack.find((place) => place.wrote)?.line ?? null);
  assert.deepEqual(wrote, ['line', 'line', 'loop', 'loop'].map((mark) => lineOf(code, mark)));
});

const SHOP = `from driver import execute
def send(query):
    execute(query)  # send
def page():
    send('select a from orders')  # page
`;

/** An app that changes its own file shop.py while it runs: it sends the same query once, and again after each of these texts. */
const editing = (...texts) => `import pathlib, time
import shop
file = pathlib.Path('shop.py')
shop.page()
for text in ${JSON.stringify(texts)}:
    file.write_text(text, 'utf-8')
    time.sleep(0.1)
    shop.page()
`;

each('a file that is edited while the app runs: the line as it is now, and none for a function that has changed', async (program) => {
  const moved = `import os\n\n${SHOP}`, inside = SHOP.replace('    execute', '    # a comment\n\n    execute');
  const changed = SHOP.replace('execute(query)', 'execute(query.strip())'), around = SHOP.replace('select a', 'select b');
  // Python rewrites the instructions of code that runs often.
  const often = 'import driver, shop\nfor _ in range(2000): shop.page()\ndriver.told.clear()\n';
  const app = often + editing(moved, inside, changed, around, `${SHOP}def half(`, `${SHOP}${SHOP}`, SHOP), told = await run(program, { 'shop.py': SHOP, 'app.py': app });
  const inShop = told.map(({ stack }) => linesOf({ stack: stack?.filter(({ file }) => file === 'shop.py') }));
  const both = (text) => [lineOf(text, 'send'), `${lineOf(text, 'page')} wrote it`];
  assert.deepEqual(inShop, [both(SHOP), both(moved), both(inside), null, [lineOf(around, 'send')], null, null, both(SHOP)]);
  assert.deepEqual(told.map(({ site }) => site?.line ?? null), [3, 5, 5, null, 3, null, null, 3]);
  const namesOf = ({ stack }) => stack.slice(0, 2).map(({ block, spot }) => `${block} ${spot}`);
  for (const i of [1, 2, 7]) assert.deepEqual(namesOf(told[i]), namesOf(told[0]), 'it is still the same call');
});

each('a file that was saved between its loading and its first query is found by its code', async (program) => {
  const app = (text) => editing(text, SHOP).replace('shop.page()\n', '').replace('import shop\n', 'time.sleep(0.1)\nimport shop\n');
  const texts = [`import os\n\n${SHOP}`, SHOP.replace('(query)  #', '(query + "")  #')];
  const [moved, changed] = await runAll(program, texts.map((text) => ({ 'shop.py': SHOP, 'app.py': app(text) })));
  assert.deepEqual([moved, changed].map((told) => told.map(({ site }) => site?.line ?? null)), [[5, 3], [null, 3]]);
  assert.equal(moved[0].stack[0].block, changed[1].stack[0].block);
});

each('code that stands twice in a file has no line after an edit, because nobody can tell which one is left', async (program) => {
  const one = "    'a': lambda query: send(query),\n", two = "    'b': lambda query: send(query),\n";
  const shop = `from driver import execute\ndef send(query): execute(query)\nPAGES = {\n${one}${two}}\ndef page():\n    for name in PAGES: PAGES[name]('select 1 from ' + name)\n`;
  const gone = [shop.replace(one, "    'x': None, 'y': None,\n    'z': None,\n"), shop.replace(one, '')];
  const told = await run(program, { 'shop.py': shop, 'app.py': editing(...gone, shop) });
  assert.deepEqual(told.map(({ stack }) => stack[1]?.line ?? null), [4, 5, null, null, null, null, 4, 5]);
  // Saved before its first query: the text that the code is from was never seen.
  const late = editing(gone[1]).replace('shop.page()\n', '').replace('import shop\n', 'time.sleep(0.1)\nimport shop\n');
  assert.deepEqual((await run(program, { 'shop.py': shop, 'app.py': late })).map(({ stack }) => stack[1]?.line ?? null), [null, null]);
  // And once more: it is not proven by a later text either, in which the other one stands in its line.
  const again = (...texts) => editing(...texts).replace('shop.page()\n', '').replace('    shop.page()', "    a('select 1')")
    .replace('import shop\n', "time.sleep(0.1)\nimport shop\na = shop.PAGES['a']\n");
  for (const saves of [[gone[1], `${gone[1]}# more\n`], [`\n${gone[1]}`, gone[1]]]) {
    const later = await run(program, { 'shop.py': shop, 'app.py': again(...saves) });
    assert.deepEqual(later.map(({ stack }) => stack[1]?.line ?? null), [null, null]);
  }
});

each('a file that was saved less than a tick of the clock before the start is not taken for the text that the app loaded', async (program) => {
  const one = "    'a': lambda query: send(query),\n", two = "    'b': lambda query: send(query),\n";
  const shop = `from driver import execute\ndef send(query): execute(query)\nPAGES = {\n${one}${two}}\n`;
  // The times of a file come from a coarser clock than the one of Python, which can be some milliseconds behind. Then a save right after the start
  // looks like one before it: here, as if the app had started 10 ms after the save. In that text another lambda stands in the line of this one.
  const app = `import os, pathlib
import shop
from _but_why import site
a, file = shop.PAGES['a'], pathlib.Path('shop.py')
file.write_text(${JSON.stringify(shop.replace(one, ''))}, 'utf-8')
state = os.stat(file)
site.STARTED = max(state.st_mtime_ns, state.st_ctime_ns) + 10_000_000
a('select 1')
`;
  assert.deepEqual((await run(program, { 'shop.py': shop, 'app.py': app })).map(({ stack }) => stack[1]?.line ?? null), [null]);
});

each('code that was loaded again has the line and the name of the text that it is from', async (program) => {
  const shop = "from driver import execute\ndef one():\n    execute('select 1 from a')\ndef two():\n    execute('select 1 from a')\ndef page(): one(), two()\n";
  const app = editing(shop.replace('def one', 'def nil():\n    pass\ndef one'), shop).replace('    shop.page()', "    if 'nil' in text: importlib.reload(shop)\n    shop.page()");
  const told = await run(program, { 'shop.py': shop, 'app.py': `import importlib\n${app}` });
  assert.deepEqual(told.map(({ site }) => site?.line ?? null), [3, 5, 5, 7, 3, 5]);
  const names = told.map(({ stack: [{ block, spot }] }) => `${block} ${spot}`);
  assert.deepEqual(names.slice(2), [...names.slice(0, 2), ...names.slice(0, 2)]);
  assert.notEqual(names[0], names[1]);
});

each('a file that an older one took the place of before its first query', async (program) => {
  const older = editing(`# a\n# b\n# c\n${SHOP}`).replace("text, 'utf-8')", "text, 'utf-8')\n    os.utime(file, (1e9, 1e9))");
  const app = `import os\n${older.replace('shop.page()\n', '')}`;
  const [{ site, stack }] = await run(program, { 'shop.py': SHOP, 'app.py': app });
  assert.deepEqual([site.line, stack[1].line], [6, 8]);
});

each('a file that cannot be read has no line, and neither does what called it, until it can be read', async (program) => {
  const app = (gone, back) => `import ctypes, pathlib, sys, time
import helper, shop
file = pathlib.Path('shop.py')
text = file.read_text('utf-8')
${gone}
shop.page()
helper.send('select 2')  # gone
${back}
time.sleep(0.1)
shop.page()  # back
`;
  const open = "kernel = ctypes.WinDLL('kernel32')\nkernel.CreateFileW.restype = ctypes.c_void_p\nheld = kernel.CreateFileW('shop.py', 0x80000000, 0, None, 3, 0, None)";
  const ways = [['file.unlink()', "file.write_text(text, 'utf-8')"], ...(process.platform === 'win32' ? [[open, 'kernel.CloseHandle(ctypes.c_void_p(held))']] : [])];
  const helper = 'from driver import execute\ndef send(query): execute(query)\n';
  const shop = 'import helper\ndef page(): helper.send("select 1")\ndef own(): helper.execute("select 3")\n';
  for (const [gone, back] of ways) {
    const code = app(gone, back).replaceAll('shop.page()', 'shop.page(), shop.own()');
    const told = (await run(program, { 'helper.py': helper, 'shop.py': shop, 'app.py': code })).map(({ stack }) => stack?.map(({ file, line }) => `${file}:${line}`) ?? null);
    const [whileGone, whenBack] = ['gone', 'back'].map((mark) => `app.py:${lineOf(code, mark)}`);
    const expected = [['helper.py:2'], null, ['helper.py:2', whileGone], ['helper.py:2', 'shop.py:2'], ['shop.py:3', whenBack]];
    assert.deepEqual(told.map((stack) => stack?.slice(0, 2) ?? null), expected);
  }
});

each('a file that is saved while it is read is read again', async (program) => {
  const moved = `\n\n${SHOP}`;
  const app = `import pathlib
import shop
from _but_why import site
file, read, left = pathlib.Path('shop.py'), site._read, [1]
def slowly(path):
    text = read(path)
    if path.endswith('shop.py') and left:
        left.pop()
        file.write_text(${JSON.stringify(moved)}, 'utf-8')
    return text
site._read = slowly
shop.page()
assert not left
`;
  assert.equal((await run(program, { 'shop.py': SHOP, 'app.py': app }))[0].site.line, 5);
});

each('a file that is too large to read has its lines as long as nobody edits it', async (program) => {
  const large = SHOP.replace('\n', `\nTEXT = '${'-'.repeat(300_000)}'\n`);
  const [before, after] = await run(program, { 'shop.py': large, 'app.py': editing(`\n${large}`) });
  assert.deepEqual([before.site, before.stack[0].block, after.site], [{ file: 'shop.py', line: 4 }, '', null]);
});

each('a file that was deleted keeps its line', async (program) => {
  const app = editing('').replace("file.write_text(text, 'utf-8')", 'file.unlink()');
  assert.deepEqual((await run(program, { 'shop.py': SHOP, 'app.py': app })).map(({ site }) => site?.line), [3, 3]);
});

each('the app sees nothing of it: no error, no use of its objects, and its values are gone as soon as without the tool', async (program) => {
  const code = `import gc, sys, warnings, weakref
import driver
from _but_why.site import place_now
gc.disable()
class Strict:
    def __getattribute__(self, name): raise RuntimeError(name)
    def __eq__(self, other): raise RuntimeError('eq')
    def __str__(self): raise RuntimeError('str')
    def __hash__(self): raise RuntimeError('hash')
class Text(str):
    def __getitem__(self, key): raise RuntimeError('item')
    def split(self, *_): raise RuntimeError('split')
LOUD, QUERY = Strict(), Text('select a from orders')
class Value: pass
def send(query): driver.execute(query)  # mark
def page():
    value = Value()
    LOUD, QUERY
    send('select a from orders')
    for query in QUERY, None, 7, '': place_now(query)
    return weakref.ref(value)
before = list(warnings.filters)
assert page()() is None
assert warnings.filters == before
def deep():
    try: deep()
    except RecursionError: assert type(place_now('select 1')) is tuple
deep()
try:
    raise ValueError('of the app')
except ValueError as error:
    place_now('select a from orders')
    assert sys.exc_info()[1] is error and error.__context__ is None
`;
  const [{ site, stack }] = await run(program, { 'app.py': code });
  assert.equal(site.line, lineOf(code));
  assert.equal(stack[1].wrote, true);
});

each('a source that Python warns about is read without a word, and the app still gets its own warnings', async (program) => {
  const shop = "import driver\ndef page(): driver.execute('a\\d')\n";
  const app = `import warnings
with warnings.catch_warnings():
    warnings.simplefilter('ignore')
    import shop
shop.page()
with warnings.catch_warnings(record=True) as seen:
    warnings.simplefilter('always')
    compile("'a\\\\d'", 'another.py', 'exec')
assert len(seen) == 1
`;
  for (const action of ['always', 'error']) assert.equal((await run(program, { 'shop.py': shop, 'app.py': app }, { args: ['-W', action] }))[0].site.line, 2);
});

each('no other thread ever sees another filter for warnings', async (program) => {
  const code = `import sys, threading, time, warnings
import driver, shop
from _but_why import site
sys.setswitchinterval(1e-6)
before, odd, is_over = list(warnings.filters), [], False
def watch():
    while not is_over:
        if warnings.filters != before: odd.append(1)
threads = [threading.Thread(target=watch) for _ in range(2)]
for thread in threads: thread.start()
for i in range(300): site._compiled('def page(): return 1\\n' * 200)
# An older Python lets the other threads run while it makes the error for a broken source.
for i in range(50 if sys.version_info >= (3, 14) else 0):
    try: site._compiled('def page(:')
    except SyntaxError: pass
is_over = True
for thread in threads: thread.join()
shop.page()
assert not odd, len(odd)
`;
  assert.equal((await run(program, { 'app.py': code, 'shop.py': SHOP }))[0].site.line, 3);
});

test('with warnings that belong to a context, those of the app come as without the tool (Python 3.15)', { skip: programs[0].skip }, async () => {
  const app = `import warnings
with warnings.catch_warnings():
    warnings.simplefilter('ignore')
    import shop
with warnings.catch_warnings(record=True) as seen:
    warnings.simplefilter('always')
    shop.page()
    assert not seen, seen
    compile("'a\\\\d'", 'another.py', 'exec')
    assert len(seen) == 1
`;
  const files = { 'shop.py': "import driver\ndef page(): driver.execute('a\\d')\n", 'app.py': app };
  assert.equal((await run(python, files, { args: ['-X', 'context_aware_warnings=1'] }))[0].site.line, 2);
});

each('a source that Python warns about is read without a word while the app collects its warnings', async (program) => {
  const shop = "import driver\ndef page(): driver.execute('a\\d')\n";
  const app = `import warnings
with warnings.catch_warnings():
    warnings.simplefilter('ignore')
    import shop
with warnings.catch_warnings(record=True) as seen:
    warnings.simplefilter('always')
    shop.page()
assert not seen, seen
`;
  assert.equal((await run(program, { 'shop.py': shop, 'app.py': app }))[0].site.line, 2);
});

each('an app may have a hashlib.py and a warnings.py of its own, whether the tool is loaded before the app or after it', async (program) => {
  const app = `import hashlib, sys, warnings
warnings.filters = 'of the app'
import driver
def page(): driver.execute(f'select {hashlib.mine} from {warnings.mine}')  # mark
page()
assert all(sys.modules[name].mine == name for name in ('hashlib', 'warnings'))
`;
  const files = { 'app.py': app, 'hashlib.py': "mine = 'hashlib'\n", 'warnings.py': "mine = 'warnings'\n" };
  for (const more of [{ [`${PACKAGES}/sitecustomize.py`]: 'import _but_why.site\n' }, {}]) {
    const [{ query, site, stack }] = await run(program, { ...files, ...more });
    assert.deepEqual([query, site], ['select hashlib from warnings', { file: 'app.py', line: lineOf(app) }]);
    assert.match(stack[0].block, /^[0-9a-f]{8}:0$/);
  }
});

each('the place that an async call has carried into another thread counts where no code of the app is', async (program) => {
  const code = `import contextvars, threading
import driver
from _but_why import site
site.carried = contextvars.ContextVar('carried')
def in_thread(step, *args):
    thread = threading.Thread(target=contextvars.copy_context().run, args=(step, *args))
    thread.start()
    thread.join()
def own(query): driver.execute(query)  # own
def page():
    in_thread(driver.execute, 'select 1')
    site.carried.set(site.place_now(None))  # mark
    in_thread(driver.execute, 'select 1')
    in_thread(own, 'select 1')
page()
`;
  const told = await run(program, { 'app.py': code });
  assert.deepEqual(told.map(({ site }) => site?.line ?? null), [null, lineOf(code), lineOf(code, 'own')]);
  assert.equal(told[1].stack[0].line, lineOf(code));
});

each('no first query takes long, however much the code holds', async (program, t) => {
  const code = `import time
from _but_why.site import place_now
WORDS = tuple(f'word {i}' for i in range(200_000))
times = []
def send(query):
    start = time.perf_counter()
    place_now(query)
    times.append((time.perf_counter() - start) * 1e3)
def small(): send('select 1 from words')
def big(): WORDS; send('select 1 from words')
class Rows:
${Array.from({ length: 1500 }, (_, i) => `    def f${i}(self, a):\n        sql = 'select 1 from words where id = %s'\n        return send(sql) if a else None\n`).join('')}
    def save(self, n):
        sql = 'insert into words (id, name) values ' + ', '.join(f"({i}, 'a word {i}')" for i in range(n, n + 400))
        return send(sql)
${Array.from({ length: 1500 }, (_, i) => `def f${i}(a, b):\n    c = [a, b, ${i}]\n    return c + [a * b]\n`).join('')}
small()
big()
${'send("select 1 from words")\n'.repeat(40)}
found = [times[1], sorted(times[2:])[20]]
times.clear()
for i in range(40): getattr(Rows(), f'f{i * 30}')(1)
found.append(sorted(times)[20])
times.clear()
for i in range(41): Rows().save(1000 + i)
print([*found, sorted(times[1:])[20]])
`;
  const [big, line, method, text] = await run(program, { 'app.py': code });
  t.diagnostic(`${big.toFixed(1)} ms with a tuple of 200,000 texts, ${line.toFixed(1)} ms for a new line of a script of 9,000 lines`);
  t.diagnostic(`${method.toFixed(2)} ms for a new method of a class of 4,500 lines, ${text.toFixed(3)} ms for a new text of 9,000 characters`);
  assert.ok(big < allowed(30) && line < allowed(30) && method < allowed(5) && text < allowed(0.2), `${[big, line, method, text]} ms`);
});

each('a place that is known costs at most 50 µs in a stack of 40 frames', async (program, t) => {
  const code = `import time
from library import deep
from _but_why.site import place_now
TEXT = 'select id, name, coins from players where id = %s and name = %s order by id limit 10'
LONG = 'select id from players where id in (' + ', '.join(['%s'] * 2000) + ')'
MANY = tuple(f'select id from players where a{i} = %s and b = %s' for i in range(400))
PAGE = 'a word ' * 1400
middles = []
def send(query):
    place_now(query)
    times = []
    for _ in range(100):
        start = time.perf_counter()
        for _ in range(20): place_now(query)
        times.append((time.perf_counter() - start) / 20 * 1e6)
    middles.append(sorted(times)[50])
def page(): send(TEXT)
def long(): send(LONG)
def many(): MANY; send(LONG)
def orm(): send(' '.join(['select', '1']))
for step in page, long, many, orm: deep(37, step)
send(TEXT[:len(PAGE)])
print(middles)
`;
  const middles = await run(program, { 'app.py': code });
  t.diagnostic(`${middles.map((time) => time.toFixed(1)).join(', ')} µs: a query, a long one, a long one and 400 texts, one without a text, one at the left edge next to a page`);
  assert.ok(middles.every((time) => time <= allowed(50)), `${middles} µs`);
});
