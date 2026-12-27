// Loads a file, edits it and loads it again, while an object of the first version lives on, as on `globalThis` in a dev server.
// Prints for each way of loading: the line of a query at first, then after the edit in the old object and in a new one,
// then in the old object after the edit was taken back.
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import { takeCall } from '../../dist/preload/context.js';

if (process.env.SOURCE_MAPS) process.setSourceMapsEnabled(true);
globalThis.queryLine = takeCall;
const folder = process.env.BUT_WHY_ROOT;
const require = createRequire(import.meta.url);

const versions = ['', 'interface Order { id: number }\n\nexport const remove = (order?: Order) => queryLine();\n'].map((before) => `${before}declare const queryLine: () => unknown;

export class Orders {
  static table = 'orders';
  find() {
    return queryLine(); // find
  }
}
`);
const compiled = (text, format, sourcemap = 'inline') => transformSync(text, { loader: 'ts', format, sourcemap, sourcefile: 'orders.ts' }).code;
// The tool adds a call to this one, as to a bundle with Drizzle in it.
const patched = (text) => compiled(text.replace("static table = 'orders';", "static table = 'orders'; [Symbol.toStringTag] = 'QueryPromise';"), 'cjs');

const required = (file) => {
  delete require.cache[file];
  return require(file);
};
const imported = (file, time) => import(`${pathToFileURL(file)}?time=${time}`);
const replacedByNext = (file, time, text) => {
  const code = globalThis.__BUT_WHY__.hot(`((exports) => { ${text.replace('//# sourceMappingURL', `return exports; })\n\n//# sourceURL=${pathToFileURL(file)}?id=orders\n//# sourceMappingURL`)}`);
  return (0, eval)(`(require) => ${code}`)(require)({});
};

// It takes this way when an edit brings new modules: first the update, then the chunk that holds them all.
const replacedAndRead = (file, time, text) => {
  const own = replacedByNext(file, time, text);
  required(file);
  return own;
};
const forNext = (text) => compiled(text, 'esm').replace(/^export \{[^}]*\};$/m, 'Object.assign(exports, { Orders });');

const ways = {
  required: ['a.cjs', (text) => compiled(text, 'cjs'), required],
  'required, without a map': ['b.cjs', (text) => compiled(text, 'cjs', false), required],
  'required, with a call of the tool': ['c.cjs', patched, required],
  imported: ['d.mjs', (text) => compiled(text, 'esm'), imported],
  'imported, without a map': ['e.mjs', (text) => compiled(text, 'esm', false), imported],
  'replaced by Next.js': ['f.js', forNext, replacedByNext],
  'replaced by Next.js, and then its chunk': ['g.js', forNext, replacedAndRead],
  // V8 gets another text than the tool then, so the versions cannot be told apart.
  ...(process.features.typescript && { 'required, without the types and without a map': ['h.cts', (text) => text.replace('export class', 'class').replace('export const remove =', 'const remove =') + 'module.exports = { Orders };\n', required] }),
};

const seen = {};
for (const [way, [name, compile, load]] of Object.entries(ways)) {
  const file = path.join(folder, name);
  const texts = versions.map(compile);
  let times = 0;
  const next = async (text) => {
    writeFileSync(file, text);
    return new (await load(file, ++times, text)).Orders();
  };
  const lineOf = (object) => object.find().site;
  const own = await next(texts[0]);
  const first = lineOf(own);
  const other = await next(texts[1]);
  const after = [lineOf(own), lineOf(other)];
  await next(texts[0]);
  const lines = [versions, texts].map((each) => each.map((text) => text.split('\n').findIndex((line) => line.includes('return queryLine()')) + 1));
  seen[way] = { sites: [first, ...after, lineOf(own)], lines: way.includes('without') ? lines[1] : lines[0], file: way.includes('without') ? name : 'orders.ts' };
}
process.stdout.write(JSON.stringify(seen));
