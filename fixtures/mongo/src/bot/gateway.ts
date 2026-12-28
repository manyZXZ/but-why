import { EventEmitter } from 'node:events';

/** Stands in for Discord. Its events reach the bot from a timer, so what they write belongs to no request. */
export const client = new EventEmitter();

const waiting: { name: string; payload: unknown }[] = [];
export const arrives = (name: string, payload: unknown): void => { waiting.push({ name, payload }); };

setInterval(() => {
  for (const { name, payload } of waiting.splice(0)) client.emit(name, payload);
}, 50);
