import { EventEmitter } from 'node:events';

/** Stands in for Discord. Its events reach the bot from a timer, so what they write belongs to no request. */
export const client = new EventEmitter();

const waiting: { name: string; payload: unknown; done: () => void }[] = [];
const open = new Set<Promise<void>>();
export function arrives(name: string, payload: unknown): void {
  const work = new Promise<void>((done) => { waiting.push({ name, payload, done }); });
  open.add(work);
  void work.then(() => open.delete(work));
}

/** When the bot is done with all that has arrived. Only for the tests: the database shows a change before the bot has its answer. */
export const settled = (): Promise<unknown> => Promise.all(open);

setInterval(() => {
  for (const { name, payload, done } of waiting.splice(0)) void Promise.all(client.listeners(name).map((listener) => listener(payload))).finally(done);
}, 50);
