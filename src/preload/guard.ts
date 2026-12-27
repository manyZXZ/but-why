import { systemTexts } from '../shared/text.js';

let on = true;

export function isOn(): boolean {
  return on;
}

/** Ends the tool's work in this process: writes one line, and every hook lets the app through from now on. */
export function turnOff(reason: string): void {
  if (!on) return;
  on = false;
  process.stderr.write(`but-why: ${systemTexts().tool.off(reason)}\n`);
}

/** Runs a step of the tool itself, never a call of the app. Its first error turns the tool off. */
export function quietly<T>(step: () => T): T | undefined {
  if (!on) return undefined;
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
