import { AsyncLocalStorage } from 'node:async_hooks';
import { current, takeCall, type Call } from './context.js';
import { framesOf, projectRoot, siteFromFrames } from './site.js';

/** For whom the library is working. Beside the tool's own context, so that whatever else the app asks from in there stays as it is. */
const asked = new AsyncLocalStorage<Call | undefined>();
const before: (Call | undefined)[] = [];
const made = new WeakMap<object, Call>();                    // by query, aggregate, document or bulk write, and each call for itself

/**
 * The line that asks. What stands in the stack without an `await` before it runs right now, so it counts more than the caller that the
 * library works for: that is a hook of the app, for example. What only waits for an answer counts less.
 */
export function callNow(): Call {
  const call = asked.getStore(), frames = framesOf();
  if (!call) return takeCall(frames);
  const first = frames.findIndex(({ script }) => script?.isAsync());
  return siteFromFrames(first < 0 ? frames : frames.slice(0, first), projectRoot) ? takeCall(frames) : call;
}

/** What is called from now on in this moment, and all that it does later, is for this call. */
export function enterCall(call: Call): void {
  before.push(asked.getStore());
  asked.enterWith(call);
}

export function leaveCall(): void {
  asked.enterWith(before.pop());
}

/** For something that was made earlier: outside of a request it belongs to the one that uses it. */
export const inRequest = (call: Call): Call => ({ ...call, requestId: call.requestId ?? current().requestId });

/** A query, an aggregate, a save or a bulk write begins in the code. */
export function madeNow(object: object): void {
  made.set(object, callNow());
}

export function callMade(): Call {
  const call = callNow();
  made.set(call, call);
  return call;
}

export const callOf = (object: object | undefined): Call => (object && made.get(object)) ?? callNow();

/** The library now does what this object stands for. */
export function runsNow(object: object | undefined): void {
  enterCall(inRequest(callOf(object)));
}
