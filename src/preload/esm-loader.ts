import type { LoadHook } from 'node:module';
import type { MessagePort } from 'node:worker_threads';
import { patchFile, replaceText } from './loader.js';

// Node runs this file on a thread of its own. What it finds goes to the main thread through this port.
let port: MessagePort;

export function initialize(data: { port: MessagePort }): void {
  port = data.port;
}

// Only ES modules: a CommonJS file still goes through `_compile` on the main thread, unless it gets a text here.
export const load: LoadHook = async (url, context, nextLoad) => {
  const result = await nextLoad(url, context);
  if (result.format !== 'module') return result;
  return replaceText(url, result, (file, source) => patchFile(file, source, (info) => port.postMessage(info)));
};
