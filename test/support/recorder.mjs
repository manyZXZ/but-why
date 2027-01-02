import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { giveProof, tokenOf } from '../../dist/shared/proof.js';
import { knowsToken } from './app.mjs';

/** A collector that keeps the events of the app and the calls of the page. `env` leads an app to it, `hold` makes it slow to take events, `strange`: it proves itself for `/health` only. */
export async function startRecorder() {
  const key = randomBytes(32).toString('hex'), token = tokenOf(key);
  const events = [];
  const calls = [];
  const recorder = { events, calls, strange: false, answer: () => ({}), hold: () => {} };
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', (part) => { body += part; }).on('end', async () => {
      const { method, url, headers } = request, isRight = knowsToken(token, request);
      if (!recorder.strange || url === '/health') giveProof(token, request, response);
      if (url === '/health') return response.end();
      if (url === '/key') return response.writeHead(200, { 'access-control-allow-origin': headers.origin }).end(key);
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
  await once(server, 'listening');                           // throws if there is no port left
  recorder.env = { BUT_WHY_URL: `http://127.0.0.1:${server.address().port}`, BUT_WHY_TOKEN: token };
  recorder.key = { 'x-but-why-key': key };          // what the script in a page sends with a question
  /** What a person does for a page whose policy keeps the script from getting the key. */
  recorder.confirm = (context, address) => context.addCookies([{ name: 'but-why', value: key, domain: new URL(address).hostname, path: '/__but-why/', httpOnly: true, sameSite: 'Strict' }]);
  /** The `initiator` events that pages have sent. */
  recorder.initiators = () => calls.filter(({ url }) => url === '/api/page').flatMap(({ body }) => JSON.parse(body));
  recorder.stop = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  return recorder;
}
