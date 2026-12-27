import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { proofOf } from '../../dist/shared/proof.js';

/** A collector that keeps the events of the app and the calls of the page. `env` leads an app to it, `hold` makes it slow to take events. */
export async function startRecorder() {
  const token = randomUUID();
  const events = [];
  const calls = [];
  const recorder = { events, calls, answer: () => ({}), hold: () => {} };
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', (part) => { body += part; }).on('end', async () => {
      const { method, url, headers } = request;
      response.setHeader('x-but-why-proof', proofOf(token));
      if (url === '/health') return response.end();
      if (url === '/events') {
        await recorder.hold();
        events.push(...JSON.parse(body));
        return response.end();
      }
      const call = { method, url, authorization: headers.authorization, type: headers['content-type'], body };
      calls.push(call);
      response.writeHead(headers.authorization === `Bearer ${token}` ? 200 : 401, { 'content-type': 'application/json' });
      response.end(JSON.stringify(await recorder.answer(call)));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  recorder.env = { BUT_WHY_URL: `http://127.0.0.1:${server.address().port}`, BUT_WHY_TOKEN: token };
  /** The `initiator` events that pages have sent. */
  recorder.initiators = () => calls.filter(({ url }) => url === '/api/page').flatMap(({ body }) => JSON.parse(body));
  recorder.stop = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  return recorder;
}
