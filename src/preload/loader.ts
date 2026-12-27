import { readFileSync } from 'node:fs';
import Module, { type LoadFnOutput } from 'node:module';
import { fileURLToPath } from 'node:url';
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { patchSource, unwatched } from './transform.js';

/** `libraries` are those the tool can now watch in this file, and what Drizzle runs on. `unwatched` is one that it cannot. Never both. */
export interface Loaded { file: string; patched: boolean; libraries: string[]; unwatched: string | null }

export interface LoaderHooks {
  /** For every file that was patched or cannot be watched, once. */
  loaded(info: Loaded): void;
  /**
   * For every file outside node_modules, before it runs. A file may be given again, for example as read and then as
   * compiled: the last text counts. On Node versions with hooks on another thread (see `hooksRunInThread`) the text of
   * an imported ES module waits in a message: call `receiveTexts` before looking for one. `text` is `source` with the tool's calls.
   */
  source(file: string, source: string, text: string): void;
}

/** Takes the text of a file and returns the text to run. */
type Rewrite = (file: string, source: string) => string;

/** Compiles and runs a CommonJS file. Node's types leave it out. */
interface Compiler { _compile(this: unknown, content: string, file: string, ...rest: unknown[]): unknown }

let receive = (): void => {};

/** Hands on what the hooks on the other thread have sent so far. Without that thread there is nothing to do. */
export const receiveTexts = (): void => receive();

/**
 * Adds the tool's calls to library files while they load. Both hooks run inside the app's own `require` and `import`,
 * so they must not throw.
 */
export function installLoader(hooks: LoaderHooks): void {
  const reported = new Set<string>();
  const loaded = (info: Loaded): void => {
    if (reported.has(info.file)) return;
    reported.add(info.file);
    hooks.loaded(info);
  };
  const rewrite = rewriter({ loaded, source: (file, source, text) => hooks.source(file, source, text) });

  // What the load hook returned last. After a `require`, Node passes exactly this on to `_compile`.
  let done: { file: string; text: string } | null = null;

  // Loaders that read files themselves, such as `tsx`, never reach the load hook, but they all end up here.
  const compiler = Module.prototype as unknown as Compiler;
  const compile = compiler._compile;
  compiler._compile = function _compile(content, file, ...rest) {
    const text = done?.file === file && done.text === content ? content : rewrite(file, content);
    done = null;
    return compile.call(this, text, file, ...rest);
  };

  if (hooksRunInThread(process.versions.node)) {
    Module.registerHooks({
      load: (url, context, nextLoad) => replaceText(url, nextLoad(url, context), (file, source) => {
        const text = rewrite(file, source);
        done = { file, text };
        return text;
      }),
    });
  } else {
    const { port1, port2 } = new MessageChannel();
    const take = (message: Loaded | { file: string; source: string; text?: string }): void => {
      if ('source' in message) hooks.source(message.file, message.source, message.text ?? message.source);
      else loaded(message);
    };
    port1.on('message', take);
    port1.unref();
    receive = () => {
      for (let next = receiveMessageOnPort(port1); next; next = receiveMessageOnPort(port1)) take(next.message);
    };
    Module.register('./esm-loader.js', import.meta.url, { data: { port: port2 }, transferList: [port2] });
    keepHooksOfApp(rewrite);
  }
}

/** On older versions a load hook in the app's own thread, even an empty one, breaks the start of Next.js and `tsx`. */
export function hooksRunInThread(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(Number);
  if (major === 22) return minor > 22 || (minor === 22 && patch >= 3);
  if (major === 24) return minor > 11 || (minor === 11 && patch >= 1);
  if (major === 25) return minor >= 1;
  return major > 25;
}

/**
 * After any `module.register`, the older versions give the app's own in-thread load hooks a plain `Uint8Array` in place
 * of a `Buffer`, and an error in place of an imported CommonJS file. This gives them what they get without the tool.
 */
function keepHooksOfApp(rewrite: Rewrite): void {
  const module = Module as { registerHooks?: typeof Module.registerHooks };
  const register = module.registerHooks;
  if (!register) return;      // Node 23.0 to 23.4

  let calls = 0;
  module.registerHooks = function registerHooks(hooks) {
    const load = hooks?.load;
    if (typeof load !== 'function') return register(hooks);
    return register({
      resolve: hooks.resolve,
      load(url, context, nextLoad) {
        calls++;
        return load(url, context, (nextUrl, nextContext) => {
          const before = calls;
          try {
            const result = nextLoad(nextUrl, nextContext);
            return result.source instanceof Uint8Array ? { ...result, source: asBuffer(result.source) } : result;
          } catch (error) {
            const noText = (error as NodeJS.ErrnoException).code === 'ERR_INVALID_RETURN_PROPERTY_VALUE'
              && (context.format ?? 'commonjs') === 'commonjs' && nextUrl.startsWith('file:');
            // Another hook of the app ran in between: then the error is about what that one has returned.
            if (!noText || before !== calls) throw error;
            // A file with a text from here never reaches `_compile`.
            return replaceText(nextUrl, { format: 'commonjs', source: readFileSync(new URL(nextUrl)) }, rewrite);
          }
        });
      },
    });
  };
  Module.syncBuiltinESMExports();
}

const asBuffer = (bytes: Uint8Array): Buffer =>
  Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Gives the text of the app's own files to `source`, and adds the tool's calls to every file that needs them. */
export const rewriter = (hooks: LoaderHooks): Rewrite => (file, source) => {
  const { text, libraries } = patchSource(file, source);
  if (!/[\\/]node_modules[\\/]/.test(file)) hooks.source(file, source, text);
  const name = unwatched(file, source);
  if (text !== source || name || libraries.length) hooks.loaded({ file, patched: text !== source, libraries, unwatched: name });
  return text;
};

const decoder = new TextDecoder();

/** Rewrites the text in the result of a load hook. Returns the same object when there is no code file or no change. */
export function replaceText(url: string, result: LoadFnOutput, rewrite: Rewrite): LoadFnOutput {
  const { format, source } = result;
  if (source == null || (format && !/^(?:commonjs|module|typescript)/.test(format))) return result;
  const file = pathOf(url);
  if (file === null) return result;
  const before = typeof source === 'string' ? source : decoder.decode(source);
  const after = rewrite(file, before);
  if (after === before) return result;
  // The app's own hooks get this result, and some decode bytes.
  return { ...result, source: typeof source === 'string' ? after : Buffer.from(after) };
}

function pathOf(url: string): string | null {
  try {
    return fileURLToPath(url);
  } catch {
    return null;
  }
}
