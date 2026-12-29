import { isProduction } from '../shared/rules.js';
import { systemTexts } from '../shared/text.js';

let on = true;
const ends: (() => void)[] = [];

/** What to let go of when the tool is turned off. */
export function whenOff(step: () => void): void {
  ends.push(step);
}

export function isOn(): boolean {
  // Some programs only become production after their start, for example `next start`.
  if (on && isProduction(process.env.NODE_ENV)) turnOff(systemTexts().tool.production);
  return on;
}

/** Ends the tool's work in this process: writes one line, and every hook lets the app through from now on. */
export function turnOff(reason: string): void {
  if (!on) return;
  on = false;
  process.stderr.write(`but-why: ${systemTexts().tool.off(reason)}\n`);
  for (const end of ends) end();
}

/** Runs a step of the tool itself, never a call of the app. Its first error turns the tool off, also one in a promise it returns. */
export function quietly<T>(step: () => T): T | undefined {
  if (!isOn()) return undefined;
  try {
    const result = step();
    if (result instanceof Promise) result.catch(fail);
    return result;
  } catch (error) {
    fail(error);
    return undefined;
  }
}

function fail(error: unknown): void {
  turnOff(error instanceof Error ? error.message : String(error));
}
