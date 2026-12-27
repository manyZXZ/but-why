import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { giveProof } from '../../dist/shared/proof.js';
import { knowsToken } from './app.mjs';

/** A collector that keeps the events of the app and the calls of the page. `env` leads an app to it, `hold` makes it slow to take events, `strange`: it proves itself for `/health` only. */
export async function startRecorder() {
  const token = randomUUID();
  const events = [];
  const calls = [];
  const recorder = { events, calls, strange: false, answer: () => ({}), hold: () => {} };
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', (part) => { body += part; }).on('end', async () => {
      const { method, url, headers } = request, isRight = knowsToken(token, request);
      if (!recorder.strange || url === '/health') giveProof(token, request, response);
      if (url === '/health') return response.end();
      if (url === '/events') {
        await recorder.hold();
        events.push(...JSON.parse(body));
        return response.end();
      }
      const call = { method, url, authorization: headers.authorization, type: headers['content-type'], body, ...('x-but-why-late' in headers && { late: true }) };
      calls.push(call);
      response.writeHead(isRight ? 200 : 401, { 'content-type': 'application/json' });
      response.end(JSON.stringify(await recorder.answer(call)));
    });
  }).listen(0, '127.0.0.1');
  server.keepAliveTimeout = 0;                               // as the collector: it closes no connection by itself
  await new Promise((resolve) => server.once('listening', resolve));
  recorder.env = { BUT_WHY_URL: `http://127.0.0.1:${server.address().port}`, BUT_WHY_TOKEN: token };
  /** The `initiator` events that pages have sent. */
  recorder.initiators = () => calls.filter(({ url }) => url === '/api/page').flatMap(({ body }) => JSON.parse(body));
  recorder.stop = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  return recorder;
}
