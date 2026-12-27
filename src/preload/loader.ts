import Module, { type LoadFnOutput } from 'node:module';
import { fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { transformSource, unwatched } from './transform.js';

export interface Loaded { file: string; patched: boolean; unwatched: string | null }

/** Takes the text of a file and returns the text to run. */
type Rewrite = (file: string, source: string) => string;

/** Compiles and runs a CommonJS file. Node's types leave it out. */
interface Compiler { _compile(this: unknown, content: string, file: string, ...rest: unknown[]): unknown }

/**
 * Adds the tool's calls to library files while they load. Both hooks run inside the app's own `require` and `import`,
 * so they must not throw.
 */
export function installLoader(hooks: {
  /** For every file that was patched or cannot be watched, once. */
  loaded(info: Loaded): void;
  /**
   * For every file outside node_modules, before it runs; on the main thread. A file may be given again, for example as
   * read and then as compiled: the last text counts. Only an ES module that is imported on a Node version with hooks on
   * another thread (see `hooksRunInThread`) is not given: no text of it reaches the main thread.
   */
  source(file: string, source: string): void;
}): void {
  const reported = new Set<string>();
  const report = (info: Loaded): void => {
    if (reported.has(info.file)) return;
    reported.add(info.file);
    hooks.loaded(info);
  };
  const rewrite: Rewrite = (file, source) => {
    if (!/[\\/]node_modules[\\/]/.test(file)) hooks.source(file, source);
    return patchFile(file, source, report);
  };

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
    port1.on('message', report);
    port1.unref();
    Module.register('./esm-loader.js', import.meta.url, { data: { port: port2 }, transferList: [port2] });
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

export function patchFile(file: string, source: string, report: (info: Loaded) => void): string {
  const text = transformSource(file, source);
  const name = unwatched(file, source);
  if (text !== source || name) report({ file, patched: text !== source, unwatched: name });
  return text;
}

const decoder = new TextDecoder();

/** Rewrites the text in the result of a load hook. Returns the same object when there is no code file or no change. */
export function replaceText(url: string, result: LoadFnOutput, rewrite: Rewrite): LoadFnOutput {
  const { format, source } = result;
  if (source == null || (format && !/^(?:commonjs|module|typescript)/.test(format))) return result;
  const file = pathOf(url);
  if (file === null) return result;
  const before = typeof source === 'string' ? source : decoder.decode(source);
  const after = rewrite(file, before);
  return after === before ? result : { ...result, source: after };
}

function pathOf(url: string): string | null {
  try {
    return fileURLToPath(url);
  } catch {
    return null;
  }
}
