import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

/** The shop or Discord takes its time. In the test the other write decides when it answers. */
export async function pause<T>(answer: T): Promise<T> {
  const file = process.env.PANEL_PAUSE;
  if (!file) return wait(1500, answer);
  writeFileSync(file, '', { flag: 'wx' });
  while (existsSync(file)) await wait(20);
  return answer;
}
