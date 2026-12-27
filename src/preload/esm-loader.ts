import type { LoadHook } from 'node:module';
import type { MessagePort } from 'node:worker_threads';
import { replaceText, rewriter } from './loader.js';

// Node runs this file on a thread of its own. What it finds goes to the main thread through this port.
let port: MessagePort;

export function initialize(data: { port: MessagePort }): void {
  port = data.port;
}

const rewrite = rewriter({
  loaded: (info) => port.postMessage(info),
  source: (file, source, text) => port.postMessage(text === source ? { file, source } : { file, source, text }),
});

// Only ES modules: a CommonJS file still goes through `_compile` on the main thread, unless it gets a text here.
export const load: LoadHook = async (url, context, nextLoad) => {
  const result = await nextLoad(url, context);
  return result.format?.startsWith('module') ? replaceText(url, result, rewrite) : result;
};
