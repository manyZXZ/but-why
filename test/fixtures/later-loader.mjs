// Imports a TypeScript file through a loader that comes after the tool, as `tsx` does: only Node gets its map, and that holds no text.
// Prints the lines of its two queries, as it was loaded and after each edit.
import { writeFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import { takeCall } from '../../dist/preload/context.js';

process.setSourceMapsEnabled(true);
globalThis.queryLine = takeCall;
const file = path.join(process.env.BUT_WHY_ROOT, 'later.ts');
const address = pathToFileURL(file).href;

Module.registerHooks({
  load(url, context, nextLoad) {
    if (url !== address) return nextLoad(url, context);
    const { source } = nextLoad(url, { ...context, format: 'module' });
    const { code } = transformSync(String(source), { loader: 'ts', sourcemap: 'inline', sourcefile: url, sourcesContent: false });
    return { format: 'module', source: code, shortCircuit: true };
  },
});

const text = `interface Order { id: number }

export const one = (order?: Order) => {
  const name = 'one';
  return { name, ...queryLine() };
};

export const two = (order?: Order) => {
  const name = 'two';
  return { name, ...queryLine() };
};
`;
writeFileSync(file, text);
const { one, two } = await import(address);
const lines = () => [one, two].map((find) => find().site?.line ?? null);
const seen = { loaded: lines() };
writeFileSync(file, `// more\n\n${text}`);
seen.moved = lines();
writeFileSync(file, text.replace("'two'", "'three'"));
seen.replaced = lines();
process.stdout.write(JSON.stringify(seen));
