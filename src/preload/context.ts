import { AsyncLocalStorage } from 'node:async_hooks';
import type { Site } from '../shared/protocol.js';
import { framesOf, projectRoot, siteFromFrames, type Frame } from './site.js';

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
export function takeCall(frames: Frame[] = framesOf()): Call {
  return { requestId: current().requestId, site: siteFromFrames(frames, projectRoot) };
}

/** Runs `fn` for this call, and in its request. */
export function runWithCall<T>(call: Call, owner: Owner, fn: () => T): T {
  return storage.run({ requestId: call.requestId, call, owner }, fn);
}

/**
 * `fn`, to be called later as if it were called now. Only the tool's own context is put back, unlike with
 * `AsyncResource.bind`: an app that loses its context in a callback of `pg` must see that with the tool too.
 */
export function bindContext<A extends unknown[], R>(fn: (this: unknown, ...args: A) => R): (this: unknown, ...args: A) => R {
  const context = current();
  return function (...args) {
    return storage.run(context, () => fn.apply(this, args));
  };
}

export function current(): Context {
  return storage.getStore() ?? outside;
}

const unanswered = new Set<string>();

export function openRequest(id: string): void {
  unanswered.add(id);
}

/** This request got its answer, or its connection is gone. */
export function closeRequest(id: string): void {
  unanswered.delete(id);
}

/** Whether somebody still waits for the answer to this request. */
export function isOpen(id: string): boolean {
  return unanswered.has(id);
}
