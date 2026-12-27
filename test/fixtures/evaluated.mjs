// Runs a module in the ways of a dev server that the tool does not know, while its file on the disk holds the text that a person wrote.
// Prints for each way: the line of a query, asked twice, and the line in the file.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { transformSync } from 'esbuild';
import { takeCall } from '../../dist/preload/context.js';
import { keepSource } from '../../dist/preload/site.js';

globalThis.queryLine = takeCall;
const root = process.env.BUT_WHY_ROOT;
const text = `interface Order { id: number }

// a compiler leaves out the lines above
declare const queryLine: () => unknown;

export const find = () => queryLine(); // find
`;
/** The code of this text, and its end: its address, a path in which only white space is encoded, and its map. */
const compile = (file, linesBefore, source = text) => {
  const { code, map } = transformSync(source, { loader: 'ts', format: 'cjs', sourcemap: true }), { mappings, ...more } = JSON.parse(map);
  const ownMap = JSON.stringify({ ...more, sources: [path.basename(file)], mappings: ';'.repeat(linesBefore) + mappings });
  return [code, `//# sourceURL=${file.replaceAll(' ', '%20')}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(ownMap).toString('base64')}\n`];
};
const asFunction = (file, source) => `(module, exports) => { ${compile(file, 0, source).join('\n}\n')}`;
/** What a module exports when this function runs it. */
const exportsOf = async (run) => {
  const module = { exports: {} };
  await run(module, module.exports);
  return module.exports;
};
const AsyncFunction = (async () => {}).constructor;
const asVite = (file, source) => exportsOf(new AsyncFunction('module', 'exports', `"use strict";\n${compile(file, 3, source).join('\n')}`));

// Each with whether its line can be known: Node keeps the maps of evaluated code when it is told to, and never those of node:vm.
const isKept = !!process.sourceMapsEnabled;
const ways = {
  'a function made of a text, as Vite does it': [isKept, asVite],
  'the same, and the app has loaded the file itself too': [isKept, (file) => { keepSource(file, text); return asVite(file); }],
  'eval': [isKept, (file) => exportsOf((0, eval)(asFunction(file)))],
  'a call that its map does not name': [false, (file) => exportsOf((0, eval)(asFunction(file, '').replace('{ ', '{ exports.find = () => queryLine();')))],
  'a script of node:vm, as vite-node does it': [false, (file) => exportsOf(vm.runInThisContext(asFunction(file), { filename: file }))],
  'a function of node:vm': [false, (file) => exportsOf(vm.compileFunction(compile(file, 0).join('\n'), ['module', 'exports'], { filename: file }))],
  // The last two run the lines of the file as they are.
  'a script of node:vm, not compiled': [true, (file) => {
    writeFileSync(file, '// a plain script\n(() => ({ find: () => queryLine() })) // find\n');
    return vm.runInThisContext(readFileSync(file, 'utf8'), { filename: file })();
  }],
  ...(process.features.typescript && { 'Node, which puts spaces in place of the types': [true, (file) => { keepSource(file, text); return import(pathToFileURL(file)); }] }),
};

const seen = {};
for (const folder of ['evaluated', 'evaluated, with spaces']) {
  mkdirSync(path.join(root, folder), { recursive: true });
  const ask = (way, isKnown, name, find, mark = 'find') => {
    const line = readFileSync(path.join(root, name), 'utf8').split('\n').findIndex((each) => each.endsWith(`// ${mark}`)) + 1;
    seen[`${way}, in ${folder}`] = { sites: [find().site, find().site], isKnown, file: name, line };
  };
  const addressOf = (name) => path.join(root, name).replaceAll('\\', '/');
  for (const [i, [way, [isKnown, load]]] of Object.entries(ways).entries()) {
    const name = `${folder}/orders${i}.ts`;
    writeFileSync(addressOf(name), text);
    ask(way, isKnown, name, (await load(addressOf(name))).find);
  }

  // Node keeps only the last map of a name, and code from before an edit can live on.
  const name = `${folder}/edited.ts`, file = addressOf(name), more = 'interface More { id: number }\n\nexport const more = () => queryLine();\n';
  writeFileSync(file, text);
  const [quiet, old] = [await asVite(file), await asVite(file, `${text}// it has run before the edit\n`)];
  old.find();
  writeFileSync(file, more + text);
  const edited = await asVite(file, more + text);
  ask('after an edit, old code that runs for the first time', false, name, quiet.find);
  ask('after an edit, the new code', isKept, name, edited.find);
  ask('after an edit, the old code', isKept, name, old.find);

  // Before the second function, both texts are of the same length.
  const swapped = `${folder}/swapped.ts`, both = (...names) => names.map((each) => `export const ${each} = () => {\n  return queryLine(); // ${each}\n};\n`).join('');
  const before = addressOf(swapped);
  writeFileSync(before, both('users', 'orders'));
  const [unused, used] = [await asVite(before, `${both('users', 'orders')}// it runs after the edit only\n`), await asVite(before, both('users', 'orders'))];
  used.orders();
  writeFileSync(before, both('orders', 'users'));
  const now = await asVite(before, both('orders', 'users'));
  for (const each of ['orders', 'users']) ask(`${each} changed places, the new code`, isKept, swapped, now[each], each);
  for (const each of ['orders', 'users']) ask(`${each} changed places, the old code`, isKept, swapped, used[each], each);
  for (const each of ['orders', 'users']) ask(`${each} changed places, old code that runs for the first time`, false, swapped, unused[each], each);

  // As Next.js does it: the tool is told each text.
  const told = `${folder}/told.ts`, versions = [];
  for (const names of [['users', 'orders'], ['orders', 'users']]) {
    writeFileSync(addressOf(told), both(...names));
    const code = asFunction(addressOf(told), both(...names)).replace(/sourceURL=.*/, `sourceURL=${pathToFileURL(addressOf(told))}`);
    keepSource(addressOf(told), code);
    versions.push(await exportsOf((0, eval)(code)));
  }
  for (const each of ['orders', 'users']) ask(`${each} changed places, the old code that was told`, false, told, versions[0][each], each);
  for (const each of ['orders', 'users']) ask(`${each} changed places, the new code that was told`, true, told, versions[1][each], each);
}
process.stdout.write(JSON.stringify(seen));
