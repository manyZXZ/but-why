import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { build } from 'esbuild';
import { framesOf, hot, keepSource, siteFromFrames } from '../dist/preload/site.js';

const root = 'C:\\Users\\Çağrı\\My App';
const inUrl = 'file:///C:/Users/%C3%87a%C4%9Fr%C4%B1/My%20App';
const packages = `${root}\\node_modules`;

/** The code line for these raw frames, each a file, a line and a column. */
const siteOf = (folder, ...frames) => siteFromFrames(frames.map(([file, line, column = 1]) => ({ file, line, column })), folder);

function vlq(number) {
  let rest = number * 2;
  let text = '';
  do {
    const digit = rest % 32;
    rest = Math.floor(rest / 32);
    text += 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'[rest ? digit + 32 : digit];
  } while (rest);
  return text;
}

/** A source map that leads from the line `from` to the line `to` of `source`. */
const mapTo = (source, from, to, more = {}) => JSON.stringify({ version: 3, sources: [source], names: [],
  mappings: ';'.repeat(from - 1) + [0, 0, to - 1, 0].map(vlq).join(''), ...more });
const inline = (map) => `//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(map).toString('base64')}`;

test('a plain path', () => {
  assert.deepEqual(siteOf(root, [`${root}\\app\\api\\buy\\route.ts`, 31]), { file: 'app/api/buy/route.ts', line: 31 });
});

test('an address with encoded letters and a space', () => {
  assert.deepEqual(siteOf(root, [`${inUrl}/src/a.ts`, 7]), { file: 'src/a.ts', line: 7 });
});

test('a file of Next.js: the place in its map, also after the module was replaced while the app ran', () => {
  const chunk = '.next/dev/server/chunks/[root-of-the-server]__0mjds7cyl2udo._.js';
  const file = `${root}\\${chunk.replaceAll('/', '\\')}`;
  keepSource(file, `module.exports = [];\n\n${inline(mapTo(`${inUrl}/app/a.ts`, 21, 12))}`);
  const replaced = `${inUrl}/${chunk.replace('[', '%5B').replace(']', '%5D')}?id=%5Bproject%5D/app/a.ts+%5Bapp-route%5D+(ecmascript)`;
  const code = `(() => {})\n\n//# sourceURL=${replaced}\n${inline(mapTo(`${inUrl}/app/a.ts`, 25, 14))}`;
  assert.equal(hot(code), code);

  assert.deepEqual(siteOf(root, [file, 21, 176]), { file: 'app/a.ts', line: 12 });
  assert.deepEqual(siteOf(root, [replaced, 25, 176]), { file: 'app/a.ts', line: 14 });
  assert.equal(siteOf(root, [file, 3, 1]), null, 'a line that the map does not know');
});

test('only packages and Node itself: no line', () => {
  assert.equal(siteOf(root, [`${packages}\\pg\\lib\\client.js`, 560], ['node:internal/process/task_queues', 105]), null);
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
