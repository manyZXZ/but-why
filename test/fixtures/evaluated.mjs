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
const { code, map } = transformSync(text, { loader: 'ts', format: 'cjs', sourcemap: true });
/** The end of the code: its address, a path in which only white space is encoded, and its map. */
const end = (file, linesBefore) => {
  const ownMap = { ...JSON.parse(map), sources: [path.basename(file)], mappings: ';'.repeat(linesBefore) + JSON.parse(map).mappings };
  return `//# sourceURL=${file.replaceAll(' ', '%20')}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(ownMap)).toString('base64')}\n`;
};
/** What a module exports when this function runs it. */
const exportsOf = async (run) => {
  const module = { exports: {} };
  await run(module, module.exports);
  return module.exports;
};
const AsyncFunction = (async () => {}).constructor;
const asVite = (file) => exportsOf(new AsyncFunction('module', 'exports', `"use strict";\n${code}\n${end(file, 3)}`));

// Each with whether its line can be known: Node keeps the maps of evaluated code when it is told to, and never those of node:vm.
const isKept = !!process.sourceMapsEnabled;
const ways = {
  'a function made of a text, as Vite does it': [isKept, asVite],
  'the same, and the app has loaded the file itself too': [isKept, (file) => { keepSource(file, text); return asVite(file); }],
  'eval': [isKept, (file) => exportsOf((0, eval)(`(module, exports) => { ${code}\n}\n${end(file, 0)}`))],
  'a script of node:vm, as vite-node does it': [false, (file) => exportsOf(vm.runInThisContext(`(module, exports) => { ${code}\n}\n${end(file, 0)}`, { filename: file }))],
  'a function of node:vm': [false, (file) => exportsOf(vm.compileFunction(`${code}\n${end(file, 0)}`, ['module', 'exports'], { filename: file }))],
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
  for (const [i, [way, [isKnown, load]]] of Object.entries(ways).entries()) {
    const name = `${folder}/orders${i}.ts`, file = path.join(root, name).replaceAll('\\', '/');
    writeFileSync(file, text);
    const { find } = await load(file), line = readFileSync(file, 'utf8').split('\n').findIndex((each) => each.endsWith('// find')) + 1;
    seen[`${way}, in ${folder}`] = { sites: [find().site, find().site], isKnown, file: name, line };
  }
}
process.stdout.write(JSON.stringify(seen));
