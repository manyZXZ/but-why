import http from 'node:http';
import type { AppEvent } from '../shared/protocol.js';

const { BUT_WHY_URL: url, BUT_WHY_TOKEN: token = '', BUT_WHY_RUN: run = '', BUT_WHY_ROOT: root = '' } = process.env;
const post = http.request;                                   // taken before the app or the tool changes it
let waiting: AppEvent[] = [];
let busy = false;

/** Sends an event to the collector. One request at a time, so that a commit never overtakes its write. */
export function send(event: AppEvent): void {
  if (!url) return;
  if (waiting.push(event) === 1 && !busy) setImmediate(flush).unref();
}

function flush(): void {
  if (busy || !waiting.length || !url) return;
  busy = true;
  const body = JSON.stringify(waiting);
  waiting = [];
  const next = (): void => {
    if (!busy) return;
    busy = false;
    flush();
  };
  const request = post(`${url}/events`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
      'x-but-why-run': run, 'x-but-why-root': encodeURIComponent(root) },
  }, (response) => {
    response.resume();
    response.on('close', next);
  });
  request.on('error', next);                                 // no collector: nothing to tell, the app goes on
  request.on('socket', (socket) => socket.unref());
  request.end(body);
}

// What a short script did last still goes out: here the open request keeps the process alive until it is answered.
process.on('beforeExit', flush);
