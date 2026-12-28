import { AsyncLocalStorage } from 'node:async_hooks';
import type { Site, SqlEvent, ValueForm } from '../shared/protocol.js';
import { framesOf, projectRoot, siteFromFrames, stackOf, type Frame } from './site.js';

/** names: what Drizzle calls the columns of the result. forms: what it makes of their values. db: the name of the Prisma client. */
export interface Call { requestId: string | null; site: Site | null; names?: (string | null)[]; forms?: (ValueForm | undefined)[]; db?: string }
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

/**
 * Puts a context in and returns the one before it, to be put back in a `finally`. This is what `storage.run` does, but that
 * and the closures it needs would stand in the stack of every error that the app makes inside.
 */
function enter(context: Context | undefined): Context | undefined {
  const before = storage.getStore();
  storage.enterWith(context as Context);
  return before;
}

/** Null: in no request. */
export function runInRequest<T>(requestId: string | null, fn: () => T): T {
  const before = enter({ requestId, call: null, owner: null });
  try {
    return fn();
  } finally {
    enter(before);
  }
}

/** The request and the line of code that are running now. */
export function takeCall(frames: Frame[] = framesOf()): Call {
  return { requestId: current().requestId, site: siteFromFrames(frames, projectRoot) };
}

/**
 * The call of a query that is only created in the code and runs later. The line is where it was created. The request is the one that runs it: a query at
 * module level serves many. A job outside of any request may run it for the one that created it, but only while that one still waits.
 */
export function callNow(call: Call): Call {
  const { requestId } = call;
  return { ...call, requestId: current().requestId ?? (requestId && isOpen(requestId) ? requestId : null) };
}

/** What an event says about where it comes from. `query`: its text, if the app may have written it. */
export function originOf({ requestId, site }: Call, query?: string): Pick<SqlEvent, 'requestId' | 'site' | 'stack'> {
  return { requestId, site, stack: stackOf(site, query) };
}

/** Runs `fn` for this call, and in its request. */
export function runWithCall<T>(call: Call, owner: Owner, fn: () => T): T {
  const before = enter({ requestId: call.requestId, call, owner });
  try {
    return fn();
  } finally {
    enter(before);
  }
}

/**
 * `fn`, to be called later as if it were called now. Only the tool's own context is put back, unlike with
 * `AsyncResource.bind`: an app that loses its context in a callback of `pg` must see that with the tool too.
 * `first` and `last` are the tool's own steps around it. They run in here so that the app's stack has one line of the tool.
 */
export function bindContext<A extends unknown[], R>(fn: (this: unknown, ...args: A) => R, first?: (args: A) => void, last?: () => void):
(this: unknown, ...args: A) => R {
  const context = current();
  return function (...args) {
    const before = enter(context);
    try {
      first?.(args);
      return fn.apply(this, args);
    } finally {
      last?.();
      enter(before);
    }
  };
}

/** Everything after this in the same event of a socket runs as if it were called there: the app's listeners, which come after the tool's own. */
export function goOnIn(context: Context): void {
  storage.enterWith(context);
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
