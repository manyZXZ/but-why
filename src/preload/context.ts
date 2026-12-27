import { AsyncLocalStorage } from 'node:async_hooks';
import type { Site } from '../shared/protocol.js';
import { framesOf, projectRoot, siteFromFrames } from './site.js';

export interface Call { requestId: string | null; site: Site | null; names?: (string | null)[] }   // names: what Drizzle calls the columns of the result
export type Owner = 'drizzle' | 'prisma' | 'tool' | null;
interface Context { requestId: string | null; call: Call | null; owner: Owner }

const storage = new AsyncLocalStorage<Context>();
const outside: Context = { requestId: null, call: null, owner: null };
let last = 0;

/** The time in milliseconds. Every answer in this process is greater than the one before. */
export function tick(): number {
  const now = Date.now();
  last = now > last ? now : last + 0.001;
  return last;
}

export function runInRequest<T>(requestId: string, fn: () => T): T {
  return storage.run({ requestId, call: null, owner: null }, fn);
}

/** The request and the line of code that are running now. */
export function takeCall(): Call {
  return { requestId: current().requestId, site: siteFromFrames(framesOf(), projectRoot) };
}

/** Runs `fn` for this call, and in its request. */
export function runWithCall<T>(call: Call, owner: Owner, fn: () => T): T {
  return storage.run({ requestId: call.requestId, call, owner }, fn);
}

export function current(): Context {
  return storage.getStore() ?? outside;
}
