import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { runInRequest, tick } from './context.js';
import { isOn, quietly } from './guard.js';
import { send } from './link.js';

type Emit = (this: http.Server, event: string | symbol, ...args: unknown[]) => boolean;

/** Gives every request an id and tells the collector when it starts and when it is answered. */
export function watchHttp(): void {
  for (const { prototype } of [http.Server, https.Server]) {
    const emit = prototype.emit as Emit;
    prototype.emit = function (this: http.Server, event: string | symbol, ...args: unknown[]): boolean {
      if (event !== 'request' || !isOn()) return emit.call(this, event, ...args);
      const id = randomUUID();
      quietly(() => watch(id, args[0] as http.IncomingMessage, args[1] as http.ServerResponse));
      return runInRequest(id, () => emit.call(this, event, ...args));
    } as typeof prototype.emit;
  }
}

function watch(id: string, request: http.IncomingMessage, response: http.ServerResponse): void {
  send({ t: 'request', id, method: request.method ?? 'GET', path: (request.url ?? '/').split('?')[0]!, at: tick() });
  const { writeHead } = response;
  response.writeHead = function (this: http.ServerResponse, ...args: unknown[]) {
    if (!this.headersSent) quietly(() => this.setHeader('x-but-why-request', id));
    return (writeHead as (...all: unknown[]) => http.ServerResponse).apply(this, args);
  } as typeof response.writeHead;
  response.once('close', () => quietly(() => send({ t: 'response', id, status: response.statusCode, at: tick() })));
}
