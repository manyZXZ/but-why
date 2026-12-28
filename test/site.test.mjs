import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { build } from 'esbuild';
import { framesOf, hot, keepSource, siteFromFrames, stackOf } from '../dist/preload/site.js';
import { runScript } from './support/app.mjs';

const root = 'C:\\Users\\Çağrı\\My App';
const inUrl = 'file:///C:/Users/%C3%87a%C4%9Fr%C4%B1/My%20App';
const packages = `${root}\\node_modules`;

/** The code line for these raw frames, each a file, a line and a column. */
const siteOf = (folder, ...frames) => siteFromFrames(frames.map(([file, line, column = 1]) => ({ file, line, column })), folder);

function vlq(number) {
  let rest = number < 0 ? -number * 2 + 1 : number * 2;
  let text = '';
  do {
    const digit = rest % 32;
    rest = Math.floor(rest / 32);
    text += 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'[rest ? digit + 32 : digit];
  } while (rest);
  return text;
}

/** A source map that leads from the line `from` to the line `to` of `source`. Several: from the lines after it to the next ones, each a line, or line and column. */
function mapTo(source, from, to, more = {}) {
  let last = [1, 0];
  const mappings = [to].flat().map((place) => {
    const [line, column = 0] = [place].flat(), segment = [0, 0, line - last[0], column - last[1]].map(vlq).join('');
    last = [line, column];
    return segment;
  });
  return JSON.stringify({ version: 3, sources: [source], names: [], mappings: ';'.repeat(from - 1) + mappings.join(';'), ...more });
}
/** The text of a file with a query in this line, in a function that is another one for each line. */
const queryIn = (line) => `function from${line}() {${'\n'.repeat(line - 1)}  a query\n}\n`;
const inline = (map) => `//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(map).toString('base64')}`;

test('a plain path', () => {
  assert.deepEqual(siteOf(root, [`${root}\\app\\api\\buy\\route.ts`, 31]), { file: 'app/api/buy/route.ts', line: 31 });
});

test('an address with encoded letters and a space', () => {
  assert.deepEqual(siteOf(root, [`${inUrl}/src/a.ts`, 7]), { file: 'src/a.ts', line: 7 });
});

test('a file of Next.js: the place in its map, and none for the code of a module that was replaced while the app ran', async () => {
  const root = path.join(folder, 'Çağrı, My [App]');
  const inUrl = pathToFileURL(root).href;
  await mkdir(path.join(root, 'app'), { recursive: true });
  const edit = (name, line) => writeFile(path.join(root, 'app', name), queryIn(line));
  await edit('a.ts', 12);
  await edit('b.ts', 3);
  // Each route has a chunk of its own with the modules it needs. An update names only one of them.
  const [one, two] = ['0mjds7cyl2udo', '1a-pebxxwylgo'].map((name) => `.next/dev/server/chunks/[root-of-the-server]__${name}._.js`);
  const fileOf = (chunk) => path.join(root, chunk);
  const sections = (...parts) => JSON.stringify({ version: 3, sources: [], sections: parts.map(([start, ...map]) => (
    { offset: { line: start, column: 0 }, map: JSON.parse(mapTo(...map)) })) });
  const version = (line) => ({ sourcesContent: [queryIn(line)] });
  const load = (chunk, line) => keepSource(fileOf(chunk), `module.exports = [];\n\n${inline(sections([4, `${inUrl}/app/a.ts`, 17, line, version(line)], [40, `${inUrl}/app/b.ts`, 10, 3, version(3)]))}`);
  for (const chunk of [one, two]) load(chunk, 12);
  for (const chunk of [one, two]) assert.deepEqual(siteOf(root, [fileOf(chunk), 21, 176]), { file: 'app/a.ts', line: 12 });
  assert.equal(siteOf(root, [fileOf(one), 3, 1]), null, 'a line that the map does not know');

  const replaced = `${inUrl}/${one.replace('[', '%5B').replace(']', '%5D')}?id=%5Bproject%5D/app/a.ts+%5Bapp-route%5D+(ecmascript)`;
  await edit('a.ts', 14);
  const code = `(() => {})\n\n//# sourceURL=${replaced}\n${inline(sections([4, `${inUrl}/app/a.ts`, 21, 14, version(14)]))}`;
  assert.equal(hot(code), code);
  assert.deepEqual(siteOf(root, [replaced, 25, 176]), { file: 'app/a.ts', line: 14 });
  for (const chunk of [one, two]) {
    assert.equal(siteOf(root, [fileOf(chunk), 21, 176]), null);
    assert.deepEqual(siteOf(root, [fileOf(chunk), 50, 1]), { file: 'app/b.ts', line: 3 }, 'the other module of the chunk is as it was');
  }
  await edit('a.ts', 16);
  load(one, 16);
  assert.deepEqual(siteOf(root, [fileOf(one), 21, 176]), { file: 'app/a.ts', line: 16 });
  assert.equal(siteOf(root, [replaced, 25, 176]), null, 'the chunk came again, with newer code');
});

test('the calls that led to a line: three at most, all in the code of the app, and none behind a library', () => {
  const library = [`${packages}\\p-retry\\index.js`, 9], [db, buy, page, server] = [['lib\\db.ts', 6], ['app\\buy.ts', 31], ['app\\page.tsx', 12], ['server.ts', 80]]
    .map(([file, line]) => [`${root}\\${file}`, line]);
  const linesOf = (...frames) => stackOf(siteOf(root, [`${packages}\\pg-pool\\index.js`, 45], ...frames)).map(({ line }) => line);
  const site = siteOf(root, db, buy);
  assert.deepEqual(site, { file: 'lib/db.ts', line: 6 });
  assert.deepEqual([linesOf(db, buy, page, server), linesOf(db, buy, library, page), linesOf(db, library, buy)], [[6, 31, 12], [6, 31], [6]]);
  assert.deepEqual([stackOf(null), stackOf({ ...site })], [undefined, undefined]);
});

test('behind a library a call only counts when it holds the text itself', async () => {
  const file = path.join(folder, 'calls/routes.mjs'), library = [path.join(folder, 'node_modules/p-retry/index.js'), 9];
  const code = ['const TEXT = "select id from players";', 'const send = (text) => retry(() => pool.query(text));', 'async function login(next) {',
    "  await send('select id from users');", '  next();', '}', "const buy = async () => await send('select coins from players');", 'const all = async () => await send(TEXT);'];
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, code.join('\n'));
  const wrote = (query, ...lines) => {
    const calls = [[file, 2, 39], library, ...lines.map((line) => [file, line, code[line - 1].search(/send\(|next\(\)/) + 1])];
    return stackOf(siteOf(folder, ...calls), query).map(({ line, wrote }) => (wrote ? `${line} wrote it` : line));
  };
  assert.deepEqual(wrote('select coins from players', 7), [2, '7 wrote it']);
  assert.deepEqual(wrote('select id from players', 8), [2], 'only named there');
  assert.deepEqual(wrote('select id from users', 5), [2], 'the next() of the function that has sent the same');
  assert.deepEqual(wrote(undefined, 7), [2]);
});

test('a call around the one that wrote the query does not count, although it holds a text that fits too', async () => {
  const file = path.join(folder, 'calls/around.mjs');
  const code = ["const FIND = 'select * from people where id = $1';", 'const find = (id) => pool.query(FIND, [id]);', 'const both = () => inTurn(() => Promise.all([',
    "  pool.query('select * from people'),", '  find(1),', ']));', "const traced = () => traceOf({ text: 'select * from people' }, async () => {", '  await find(1);', '});'];
  await writeFile(file, code.join('\n'));
  const at = (line, call) => [file, line, code[line - 1].indexOf(call) + 1];
  for (const calls of [[at(5, 'find('), at(3, 'inTurn(')], [at(8, 'find('), at(7, 'traceOf(')]]) {
    const places = stackOf(siteOf(folder, at(2, 'query('), ...calls), 'select * from people where id = $1');
    assert.deepEqual(places.filter(({ wrote }) => wrote).map(({ line }) => line), [2]);
  }
});

test('a call is the same one in every chunk with its module and after an edit beside it, not after an edit in its function', async () => {
  const names = ['db', 'buy', 'page'], source = (name) => path.join(folder, `calls/${name}.ts`);
  const chunk = (name) => path.join(folder, `.next/dev/server/chunks/calls-${name}.js`);
  await mkdir(path.dirname(source('db')), { recursive: true });
  const mapOf = (name, text, line) => inline(mapTo(pathToFileURL(source(name)).href, 5, line, { sourcesContent: [text] }));
  const load = (into, name, text, line = 6) => keepSource(chunk(into), `module.exports = [];\n${mapOf(name, text, line)}`);
  for (const name of names) await writeFile(source(name), queryIn(6));
  for (const name of names) load(name, name, queryIn(6));
  load('other', 'db', queryIn(6));
  const callsOf = (...frames) => stackOf(siteOf(folder, ...frames.map(([name, column]) => [chunk(name), 5, column])));
  const [here, there, beside] = [['db', 20], ['other', 20], ['db', 60]].map((frame) => callsOf(frame)[0]);
  assert.deepEqual([here.file, here.line], ['calls/db.ts', 6]);
  assert.deepEqual(there, here);
  assert.notDeepEqual(beside, here);
  const filesOf = (...frames) => callsOf(...frames).map(({ file }) => file);
  assert.deepEqual(filesOf(['db', 1], ['buy', 1], ['page', 1]), ['calls/db.ts', 'calls/buy.ts', 'calls/page.ts']);

  await writeFile(source('buy'), queryIn(7));
  assert.deepEqual(filesOf(['db', 1], ['buy', 1], ['page', 1]), ['calls/db.ts'], 'the caller has moved, and the page did not call the helper');

  const edit = async (text, line) => {
    await writeFile(source('db'), text);
    load('db', 'db', text, line);
    return callsOf(['db', 20])[0];
  };
  assert.deepEqual(await edit(`// more\n${queryIn(6)}more();\n`, 7), { ...here, line: 7 });
  const other = await edit(`${queryIn(6)}  with more\n`, 6);
  assert.deepEqual([other.line, other.block === here.block], [6, false]);

  // Without a map, the text of the file itself tells it.
  const plain = path.join(folder, 'calls/plain.mjs'), change = 'async function change() {\n  await query(1);\n  await query(2);\n}\n';
  const spotsIn = (text, ...lines) => {
    keepSource(plain, text);
    return lines.map((line) => Object.values(stackOf(siteOf(folder, [plain, line, 9]))[0]).slice(2).join());
  };
  const [first, second] = spotsIn(change, 2, 3);
  assert.notEqual(second, first);
  assert.deepEqual(spotsIn(`const more = 1;\n${change}`, 3, 4), [first, second]);
  assert.equal(new Set([first, second, ...spotsIn(change.replace('1', '3'), 2, 3)]).size, 4);
});

test('only packages and Node itself: no line', () => {
  assert.equal(siteOf(root, [`${packages}\\pg\\lib\\client.js`, 560], ['node:internal/process/task_queues', 105]), null);
});

test('Next.js reads a chunk after the update of a module in it: the new code has its line, the old code has none', async () => {
  const source = path.join(folder, 'src/route.ts');
  await mkdir(path.dirname(source), { recursive: true });
  const chunk = (name) => path.join(folder, `.next/dev/server/chunks/${name}.js`);
  const mapOf = (line) => inline(mapTo(pathToFileURL(source).href, 5, line, { sourcesContent: [queryIn(line)] }));
  const read = (name, line) => keepSource(chunk(name), `module.exports = [];\n${mapOf(line)}`);
  // The address names the chunk that the module will be in.
  const update = (name, layer, line) => {
    const address = `${pathToFileURL(chunk(name)).href}?id=route.ts+[${layer}]`;
    hot(`(() => {})\n\n//# sourceURL=${address}\n${mapOf(line)}`);
    return address;
  };
  const lineOf = (file) => siteOf(folder, [file, 5])?.line ?? null;
  const edit = (line) => writeFile(source, queryIn(line));

  await edit(10);
  read('first', 10);
  assert.equal(lineOf(chunk('first')), 10);

  await edit(12);
  const [route, page] = ['app-route', 'app-rsc'].map((layer) => update('second', layer, 12));
  assert.deepEqual([route, page].map(lineOf), [12, 12], 'one file for two layers');
  read('second', 12);
  assert.deepEqual([route, page].map(lineOf), [12, 12], 'the chunk holds the same version');
  assert.equal(lineOf(chunk('first')), null);

  await edit(14);
  const newest = update('third', 'app-route', 14);
  read('third', 12);
  assert.equal(lineOf(newest), 14, 'the chunk on the disk is still behind');
  assert.deepEqual([route, page, chunk('first')].map(lineOf), [null, null, null]);

  await edit(10);
  update('third', 'app-route', 10);
  assert.equal(lineOf(chunk('first')), 10, 'the edits were taken back');
  assert.equal(lineOf(route), null);
});

/** The lines that old code gets after each of these edits of its file. `text` is what it was made of, and `places` the lines of its queries, or line and column. */
async function linesAfter(name, text, places, edits) {
  const source = path.join(folder, `src/${name}.ts`), chunk = path.join(folder, `.next/dev/server/chunks/${name}.js`), seen = {};
  keepSource(chunk, `module.exports = [];\n${inline(mapTo(pathToFileURL(source).href, 5, places, { sourcesContent: [text] }))}`);
  for (const [i, [how, now]] of Object.entries(edits).entries()) {
    await writeFile(source, now);
    await utimes(source, i + 1, i + 1);                      // two saves in one tick of the clock count as one
    seen[how] = places.map((_, i) => siteOf(folder, [chunk, 5 + i])?.line ?? null);
  }
  return seen;
}

test('code that nothing told is old: the line where its statement stands in the file now', async () => {
  // Next.js without its fast refresh reads a new chunk after some edits. An object of the old one lives on.
  const finder = (name) => `export async function ${name}(value: string) {
  const [row] = await db
    .select()
    .from(users).where(eq(users.${name}, value));
  return row;
}

`;
  const text = finder('id') + finder('name');
  const line = 10;
  assert.equal(text.split('\n')[line - 1], '    .select()');
  const edits = {
    'none yet': [text, line],
    'lines added below': [`${text}// more\n`, line],
    'a line above is another one': [text.replace('value', 'id'), line],
    'a line above in the same function is another one': [finder('id') + finder('name').replace('[row]', '[first]'), null],
    'other ends of lines, and a mark at the start': [`\uFEFF${text.replaceAll('\n', '\r\n')}`, line],
    'a line added above': [`// more\n${text}`, line + 1],
    'a function of the same shape added above, so that the line is the same by chance': [finder('mail') + text, line + 7],
    'two functions have changed places': [finder('name') + finder('id'), line - 7],
    'the function above is gone': [finder('name'), line - 7],
    'its function is gone': [finder('id') + finder('mail'), null],
    'the line itself is another one': [finder('id') + finder('name').replace('.select()', '.select({ id: users.id })'), null],
    'the lines around it are other ones': [finder('id') + finder('name').replace(/row\b/g, 'first'), null],
    'a line in the same function is another one, and one is added above': [`// more\n${finder('id')}${finder('name').replace('[row]', '[first]')}`, null],
  };
  const seen = await linesAfter('finders', text, [line], Object.fromEntries(Object.entries(edits).map(([how, [now]]) => [how, now])));
  assert.deepEqual(seen, Object.fromEntries(Object.entries(edits).map(([how, [, expected]]) => [how, [expected]])));

  // Two functions that end in the same way. Their places tell nothing, only their names do.
  const job = (name) => `export async function ${name}() {\n  await pool.query('delete from jobs');\n}\n\n`, jobs = job('first') + job('second');
  assert.deepEqual(await linesAfter('jobs', jobs, [2, 6], {
    'they have changed places': job('second') + job('first'),
    'one more above, and the first one is gone': job('third') + job('second'),
    'they have changed places, and one has another name': job('third') + job('first'),
    'one more with the same name and text': jobs + job('second'),
  }), {
    'they have changed places': [6, 2],
    'one more above, and the first one is gone': [null, 6],
    'they have changed places, and one has another name': [6, null],
    'one more with the same name and text': [2, null],
  });
  const twice = `${"await pool.query('delete from jobs');\n".repeat(2)}await pool.end();\n`;
  assert.deepEqual(await linesAfter('twice', twice, [1, 2, 3], { 'one of two that look the same is gone': twice.replace(/.*\n/, '') }), { 'one of two that look the same is gone': [null, null, 2] });

  // Some loaders give a map that does not fit to their text: a line behind its end, or a column behind the end of the line.
  assert.deepEqual(await linesAfter('unfit', jobs, [12, [2, 500]], { 'another name above': `// more\n${jobs.replace('second', 'third')}` }), { 'another name above': [null, 3] });
});

test('a save that changes only the layout, of which a dev server tells nothing: the line in the file as it is now', async () => {
  const text = `import { eq } from 'drizzle-orm';
import { db, pool } from './db';

export const newest = async (tag: string) => (await pool.query('select 1', [tag])).rows;

export async function one(tag: string) {
  const table = 'orders';
  const { rows } = await pool.query('select 2', [table, tag]);
  return rows[0];
}

export class Orders {
  async find(tag: string) {
    return (await pool.query('select 3', [tag])).rows;
  }

  both = (tag: string) => Promise.all([pool.query('select 4', [tag]), pool.query('select 5', [tag])]);
}
`;
  const formatted = text.replaceAll("'", '"').replaceAll(/;$/gm, '').replaceAll(/^ {2}/gm, '\t');
  const note = '// a note\n/**\n * More about it: "quoted";\n */\n', type = 'interface Order {\n  id: number;\n}\n';
  const edits = {
    'saved again': text,
    'empty lines': `\n\n${text.replaceAll('{\n', '{\n\n')}`,
    'notes above and inside': note + text.replaceAll(/^(export|  const table|  async find)/gm, `${note}$1`),
    'notes behind lines': text.replaceAll(/([;{])$/gm, '$1 // a note'),
    'a type at the top': `import type { Order } from './types';\n${text}`,
    'types between the functions': text.replaceAll(/^(?=export)/gm, `${type}\n`),
    'quotes, semicolons and indentation': formatted,
    'an import on several lines': text.replace('{ db, pool }', '{\n  db,\n  pool,\n}'),
    'calls on several lines': text.replaceAll(/query\((.*?), (\[.*?\])\)/g, 'query(\n      $1,\n      $2,\n    )'),
    'a statement on two lines': text.replace('} = await', '} =\n    await'),
    'other ends of lines, and a mark at the start': `\uFEFF${text.replaceAll('\n', '\r\n')}`,
    'all of it': `\uFEFF${note}${type}${formatted.replaceAll(/^(?=export)/gm, `${note}${type}\n`)}`.replaceAll('\n', '\r\n'),
  };
  const queries = (now) => [...now.matchAll(/query\(/g)].map(({ index }) => now.slice(0, index).split('\n')).map((before) => [before.length, before.at(-1).length]);
  const linesOf = (now) => queries(now).map(([line]) => line);
  assert.deepEqual(await linesAfter('orders', text, queries(text), edits), Object.fromEntries(Object.entries(edits).map(([how, now]) => [how, linesOf(now)])));

  // The code from before an edit runs beside the new one, and both had a query at the same place.
  const source = path.join(folder, 'src/versions.ts'), chunk = (name) => path.join(folder, `.next/dev/server/chunks/versions-${name}.js`);
  const versions = { old: 'export const all = () => query(1);\n', new: 'export const some = () => query(2);\n' };
  for (const [name, sourcesContent] of Object.entries(versions)) keepSource(chunk(name), `module.exports = [];\n${inline(mapTo(pathToFileURL(source).href, 5, 1, { sourcesContent: [sourcesContent] }))}`);
  await writeFile(source, `// both\n${versions.new}${versions.old}`);
  assert.deepEqual(['old', 'new'].map((name) => siteOf(folder, [chunk(name), 5])?.line), [3, 2]);
});

test('a large file that was saved is read once, and not again for each place in it', async () => {
  const text = Array.from({ length: 6_000 }, (_, i) => `export const f${i} = async (id) => {\n  await query(${i}, id);\n};\n`).join('');
  const source = path.join(folder, 'large.ts'), js = path.join(folder, 'large.js'), lines = Array.from({ length: 31 }, (_, i) => i * 300 + 2);
  await writeFile(source, text);
  keepSource(js, `compiled\n${inline(mapTo('large.ts', 1, lines, { sourcesContent: [text] }))}`);
  await writeFile(source, `// more\n${text}`);
  const times = lines.map((line, i) => {
    const start = performance.now();
    assert.equal(siteOf(folder, [js, i + 1, 1]).line, line + 1);
    return performance.now() - start;
  });
  const others = times.slice(1).toSorted((a, b) => a - b);
  assert.ok(others[15] < times[0] / 4, `the first place took ${times[0].toFixed(1)} ms, half of the others more than ${others[15].toFixed(1)} ms`);
});

test('old code never gets a line in another function, however much they look alike', async () => {
  const query = (indent) => `${indent}await pool.query(text, [id]);\n`;
  const method = (name) => `  async ${name}(id) {\n    const text = 'select * from ${name}';\n${query('    ')}  },\n`;
  const long = (name) => `  async ${name}(\n    id,\n  ) {\n${query('    ')}  },\n`;
  const route = (name) => `app.get(\n  '/${name}',\n  async (id) => {\n${query('    ')}  },\n);\n`;
  const flat = (name) => `app.get('/${name}',\nasync (id) => {\n${query('')}});\n`;
  const sql = (name) => `export async function ${name}(id) {\n  await pool.query(\`\nselect * from ${name}\nwhere id = $1\n\`, [id]);\n  await pool.query(text, [id]);\n}\n`;
  const inObject = (make) => (...names) => `export const repo = {\n${names.map(make).join('')}};\n`, inFile = (make) => (...names) => names.map(make).join('');
  const outside = (name) => `export const ${name} = sql\`\nselect * from log\n\` + query(text);\n`;
  const shapes = { 'methods': inObject(method), 'methods with a long head': inObject(long), 'routes': inFile(route), 'code without indentation': inFile(flat), 'SQL at the left edge': inFile(sql), 'SQL in no brackets': inFile(outside) };
  for (const [shape, make] of Object.entries(shapes)) {
    const linesOf = (text) => text.split('\n').flatMap((each, i) => (each.includes('query(text') ? i + 1 : [])), text = make('users', 'orders'), places = linesOf(text);
    /** The lines of these two in the file as it is then, if they are there. */
    const now = (...names) => ['users', 'orders'].map((name) => linesOf(make(...names))[names.indexOf(name)] ?? null);
    const seen = await linesAfter(`alike-${shape.replaceAll(' ', '-')}`, text, places, { swapped: make('orders', 'users'), replaced: make('users', 'bills'), both: make('bills', 'coins'), added: `// more\n${text}` });
    const isObject = shape.includes('methods');              // one block, whose start tells nothing after an edit in there
    assert.deepEqual(seen, { swapped: isObject ? [null, null] : now('orders', 'users'), replaced: [places[0], null], both: [null, null], added: places.map((line) => line + 1) }, shape);
  }
});

test('a map that does not hold the source: its file has told it while the code loaded', async () => {
  for (const more of [{}, { sourcesContent: [null] }]) await untold(more);                 // as tsc writes it, and tsx
});

async function untold(more) {
  const name = (file) => path.join(folder, 'untold', file), js = name('app.js'), ts = name('app.ts'), code = `compiled\n${inline(mapTo('app.ts', 1, [2, 6], more))}`;
  const text = 'export async function one() {\n  await query(1);\n}\n\nexport async function two() {\n  await query(2);\n}\n';
  await mkdir(path.dirname(js), { recursive: true });
  const load = async () => {
    await writeFile(ts, text);
    keepSource(js, code);
  };
  const lines = () => [1, 2].map((line) => siteOf(folder, [js, line, 1])?.line ?? null);
  await load();
  assert.deepEqual(lines(), [2, 6]);
  const [one, two] = [1, 2].map((line) => stackOf(siteOf(folder, [js, line, 1]))[0]);
  assert.notEqual(one.block, two.block, 'each function is a block of its own');
  await writeFile(ts, `// more\n${text.replace('query(2)', 'query(3)')}`);
  assert.deepEqual(lines(), [3, null]);

  await load();
  await writeFile(ts, `// more\n${text}`);
  assert.deepEqual(lines(), [3, 7], 'nobody has asked before the edit');
  await rm(ts);
  assert.deepEqual(lines(), [2, 6], 'a package without its sources');
  keepSource(js, code);
  await writeFile(ts, text);
  assert.deepEqual(lines(), [null, null], 'nobody knows what it was compiled from');

  // This one the tool finds only later, so an edit after the compiling can be one after the loading.
  for (const [i, [saved, seen]] of [[1_000, [2, 6]], [1_001, [null, null]]].entries()) {
    const found = name(`found${i}${Object.keys(more)}.js`);
    await writeFile(ts, text);
    await writeFile(found, code);
    await utimes(ts, saved, saved);
    await utimes(found, 1_000, 1_000);
    assert.deepEqual([1, 2].map((line) => siteOf(folder, [found, line, 1])?.line ?? null), seen, 'read by the tool itself');
  }
}

test('a file without a map: old code of it, and the text of a loader', async () => {
  const file = path.join(folder, 'plain.js'), text = "exports.one = async () => {\n  await query(1);\n};\n\nexports.two = async () => {\n  await query(2);\n};\n";
  const lines = () => [2, 6].map((line) => siteOf(folder, [file, line, 9])?.line ?? null);
  await writeFile(file, text);
  keepSource(file, text);
  assert.deepEqual(lines(), [2, 6]);
  await writeFile(file, `// more\n${text.replace('query(2)', 'query(3)')}`);
  assert.deepEqual(lines(), [3, null]);

  const typed = text.replaceAll('async ()', 'async (): Promise<void>');
  await writeFile(file, typed);
  keepSource(file, text);
  assert.deepEqual(lines(), [2, 6], 'it has as many lines');
  await writeFile(file, typed.replaceAll('one', 'three'));
  await utimes(file, Date.now() / 1_000 + 1, Date.now() / 1_000 + 1);     // two saves in one tick of the clock count as one
  assert.deepEqual(lines(), [null, null], 'as many lines, but an edit in between');
  await writeFile(file, typed);
  keepSource(file, `"use strict";\n${text}`);
  assert.deepEqual(lines(), [null, null], 'its lines are other ones');
  keepSource(file, `${text.trimEnd()}${inline(mapTo('plain.ts', 6, 1, { sourcesContent: ['query();'] })).replace(/^/, '\n')}`);
  assert.equal(lines()[0], null, 'a place that the map does not name');
});

test('a loader that adds to the lines and gives no map of its own: the line stays, until the file is another one', async () => {
  // Tools that mark each element of a page do this. The map of Next.js then holds the text that the loader made.
  const part = (name) => `async function ${name}() {\n  const title = <p>🛒 ${name}</p>;\n  const rows = await all();\n  return <p>{title} {rows.length}</p>;\n}\n`;
  const text = part('Orders') + part('Users'), marked = (each) => each.replaceAll('<p', '<p data-at="1"');
  assert.deepEqual(await linesAfter('marked', marked(text), [8], {
    'none yet': text,
    'one more line above': `// more\n${text}`,
    'a file with fewer lines': text.trimEnd(),
    'the line is the same by chance': part('Users') + part('Orders'),
    'the line itself is another one': text.replace(/all(?!.*all)/s, 'al'),
  }), { 'none yet': [8], 'one more line above': [null], 'a file with fewer lines': [null], 'the line is the same by chance': [null], 'the line itself is another one': [null] });

  // Up to the first mark, a function is as it was written.
  const before = text.replaceAll(/^.*title = .*\n/gm, '');
  assert.deepEqual(await linesAfter('marked-later', marked(before), [6], { 'none yet': before, 'one more line above': `// more\n${before}` }), { 'none yet': [6], 'one more line above': [7] });
});

test('versions that cannot be told apart, because the map does not hold the source: the line as it stands in the map', () => {
  const chunk = `${root}\\.next\\dev\\server\\chunks\\without.js`, address = `${inUrl}/.next/dev/server/chunks/without.js?id=c.ts`;
  const map = (line) => inline(mapTo(`${inUrl}/app/c.ts`, 5, line));
  keepSource(chunk, `module.exports = [];\n${map(20)}`);
  hot(`(() => {})\n\n//# sourceURL=${address}\n${map(22)}`);
  keepSource(chunk, `module.exports = [1];\n${map(22)}`);
  assert.deepEqual([chunk, address].map((file) => siteOf(root, [file, 5])), [22, 22].map((line) => ({ file: 'app/c.ts', line })));
});

test("a file of Next.js's own: no line, although its map leads out of the package", () => {
  const file = `${packages}\\next\\dist\\compiled\\next-server\\app-route-turbo.runtime.dev.js`;
  for (const source of ['webpack://next/./src/server/route-modules/app-route/module.ts', `${inUrl}/src/server/route-modules/app-route/module.ts`]) {
    keepSource(file, `module.exports = 1;\n${inline(mapTo(source, 1, 200))}`);
    assert.equal(siteOf(root, [file, 1, 5]), null);
  }
});

test('a frame that leads into a package is skipped, the next one counts', () => {
  const file = `${root}\\.next\\dev\\server\\chunks\\node_modules_x._.js`;
  for (const source of [`${inUrl}/node_modules/drizzle-orm/session.js`, 'turbopack:///[turbopack]/runtime.ts']) {
    keepSource(file, `x\n${inline(mapTo(source, 1, 9))}`);
    assert.deepEqual(siteOf(root, [file, 1, 5], [`${root}\\src\\b.ts`, 8]), { file: 'src/b.ts', line: 8 });
  }
});

test('sources behind a sourceRoot, a map that is broken, a map that is missing', () => {
  const file = `${root}\\out\\a.js`;
  keepSource(file, `x\n${inline(mapTo('src/a.ts', 1, 9, { sourceRoot: '../' }))}`);
  assert.deepEqual(siteOf(root, [file, 1, 5]), { file: 'src/a.ts', line: 9 });
  for (const end of ['//# sourceMappingURL=data:application/json;base64,e30=', '//# sourceMappingURL=data:application/json,%', '//# sourceMappingURL=a.js.map']) {
    keepSource(file, `x\n${end}`);
    assert.deepEqual(siteOf(root, [file, 1, 5]), { file: 'out/a.js', line: 1 }, end);
  }
});

test('with libraryFirst, the file of the first frame is skipped wherever it lies', () => {
  const frames = [[`${root}\\generated\\client.js`, 5], [`${root}\\generated\\client.js`, 50], [`${root}\\src\\c.ts`, 3]].map(([file, line]) => ({ file, line, column: 1 }));
  assert.deepEqual(siteFromFrames(frames, root, true), { file: 'src/c.ts', line: 3 });
  assert.deepEqual(siteFromFrames(frames, root), { file: 'generated/client.js', line: 5 });
});

test('framesOf names the line that calls it, and leaves Error as it was', () => {
  const { stackTraceLimit, prepareStackTrace } = Error;
  const [first] = framesOf();
  assert.deepEqual([first.file, first.line], [import.meta.url, Number(/site\.test\.mjs:(\d+)/.exec(new Error().stack)[1]) - 1]);
  assert.deepEqual([Error.stackTraceLimit, Error.prepareStackTrace], [stackTraceLimit, prepareStackTrace]);
});

const source = `interface Order { id: number }

// the compiler leaves this out
export function place(order: Order): never {
  throw new Error(String(order.id)); // here
}
`;
let folder;
before(async () => {
  folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bw-site-')));
  await mkdir(path.join(folder, 'src'));
});
after(() => rm(folder, { recursive: true, maxRetries: 5 }));

/** Compiles `source` with a map file beside it. */
async function compile(name) {
  await writeFile(path.join(folder, 'src', `${name}.ts`), source);
  const file = path.join(folder, 'dist', `${name}.js`);
  await build({ entryPoints: [path.join(folder, 'src', `${name}.ts`)], outfile: file, sourcemap: true, logLevel: 'error' });
  const text = await readFile(file, 'utf8');
  return { file, text, line: text.split('\n').findIndex((line) => line.includes('throw')) + 1 };
}
const real = source.split('\n').findIndex((line) => line.endsWith('// here')) + 1;

test('a compiled file: its source and the real line, whether the tool saw it load or not', async () => {
  const { file, text, line } = await compile('server');
  assert.notEqual(line, real);
  keepSource(file, text);
  assert.deepEqual(siteOf(folder, [file, line, 10]), { file: 'src/server.ts', line: real });
  const unseen = await compile('unseen');
  assert.deepEqual(siteOf(folder, [unseen.file, unseen.line, 10]), { file: 'src/unseen.ts', line: real });
});

test('the map file changed after loading: the line of the map the code was loaded with', async () => {
  const { file, text, line } = await compile('changed');
  keepSource(file, text);
  await writeFile(`${file}.map`, mapTo('../src/changed.ts', line, 99));
  assert.deepEqual(siteOf(folder, [file, line, 10]), { file: 'src/changed.ts', line: real });
  keepSource(file, text);
  assert.deepEqual(siteOf(folder, [file, line, 10]), { file: 'src/changed.ts', line: 99 }, 'loaded again');
});

test('code that runs under the name of a file with another text: no line in that file, only the one that Node itself has from its map', async () => {
  const asTheyAre = process.features.typescript ? 2 : 1;      // the ways that run the lines of the file
  for (const [NODE_OPTIONS, known] of [['', asTheyAre + 2], ['--enable-source-maps', asTheyAre + 11]]) {
    const seen = Object.entries(await runScript('evaluated.mjs', { env: { BUT_WHY_ROOT: folder, NODE_OPTIONS } }));
    assert.deepEqual([seen.length, seen.filter(([, { isKnown }]) => isKnown).length], [2 * (19 + asTheyAre), 2 * known], 'in two folders');
    for (const [way, { sites, isKnown, file, line }] of seen) assert.deepEqual(sites, isKnown ? [{ file, line }, { file, line }] : [null, null], `${way} ${NODE_OPTIONS}`);
  }
});

test('a loader that comes after the tool: the text that the tool was told is the one that the person wrote', async () => {
  assert.deepEqual(await runScript('later-loader.mjs', { watch: true, env: { BUT_WHY_ROOT: folder } }), { loaded: [5, 10], moved: [7, 12], replaced: [5, null] });
});

test('a file is edited and loaded again: no line for the old code that still runs', async () => {
  // Next.js has the source maps of Node on.
  for (const SOURCE_MAPS of ['', 'on']) {
    const seen = await runScript('edited.mjs', { watch: true, env: { BUT_WHY_ROOT: folder, SOURCE_MAPS } });
    assert.equal(Object.keys(seen).length, process.features.typescript ? 8 : 7);
    for (const [way, { sites, lines: [first, edited], file }] of Object.entries(seen)) {
      assert.notEqual(first, edited);
      const afterwards = way.includes('types') ? [null, null, null] : [null, { file, line: edited }, { file, line: first }];
      assert.deepEqual(sites, [{ file, line: first }, ...afterwards], `${way} ${SOURCE_MAPS}`);
    }
  }
});
