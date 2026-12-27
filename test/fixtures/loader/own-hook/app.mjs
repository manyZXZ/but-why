// An app with load hooks of its own. Prints what they get and what the loaded files see: the same with and without the tool.
import { createRequire, registerHooks } from 'node:module';

const require = createRequire(import.meta.url);
const got = [];
const reader = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/imported.cjs')) require('./lazy.cjs');      // a hook that loads what it needs when it needs it
    const result = nextLoad(url, context);
    const name = url.replace(/^.*[\\/](node_modules|own-hook)[\\/]/, '');
    if (result.source != null) got.push(`${name} ${result.format} ${result.source.constructor.name} ${Object.keys(result)}`);
    if (typeof result.source !== 'string' && result.source != null) new TextDecoder().decode(result.source);
    return name === 'broken.cjs' ? { format: 'commonjs', source: undefined } : result;
  },
});
// The form in Node's documentation. A class: its methods are not own properties.
class Greeter {
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier === 'greeting' ? './greeting.mjs' : specifier, context);
  }

  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    return url.endsWith('/greeting.mjs') ? { ...result, source: result.source.toString().replace('NAME', 'world') } : result;
  }
}
const greeter = registerHooks(new Greeter());

const seen = {};
const attempt = async (name, load) => {
  try {
    seen[name] = await load();
  } catch (error) {
    seen[name] = `${error.code} ${error.message}`;
  }
};
await attempt('greeting', async () => (await import('greeting')).greeting);
await attempt('keys of require, imported', async () => (await import('./imported.cjs')).default);
await attempt('keys of require, required', () => require('./required.cjs'));
await attempt('an error of the app\'s own hook', async () => (await import('./broken.cjs')).default);
await attempt('a missing file', async () => import('./missing.cjs'));
await attempt('pg', async () => typeof (await import('pg')).default.Client);
await attempt('drizzle', async () => {
  const { QueryPromise } = await import('drizzle-orm/query-promise');
  return await new (class extends QueryPromise { execute() { return Promise.resolve('rows'); } })();
});
greeter.deregister();
reader.deregister();
await attempt('keys of require, hooks removed', async () => (await import('./later.cjs')).default);
console.log(JSON.stringify({ seen, got }));
await globalThis.finish?.();
