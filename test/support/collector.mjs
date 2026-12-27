import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { proofOf } from '../../dist/shared/proof.js';
import { until } from './app.mjs';

/**
 * A collector with everything link.ts talks to. It answers each `/events` after `delay` ms. `ask` sends a command and waits for the answer.
 * `silent`: which batches, counted from 1, it takes without an answer: the connection breaks.
 */
export async function startCollector(t, { host = '127.0.0.1', delay = 0, silent = [] } = {}) {
  const token = randomUUID();
  const it = { token, events: [], batches: [], numbers: [], headers: null, atOnce: 0, answers: [], streams: [], done: [] };
  let open = 0;
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', (part) => { body += part; }).on('end', () => {
      if (request.headers.authorization !== `Bearer ${token}`) return response.writeHead(401).end();
      response.setHeader('x-but-why-proof', proofOf(token));
      if (request.url === '/health') return response.end();
      if (request.url === '/commands') {
        response.writeHead(200).flushHeaders();
        return it.streams.push(response);
      }
      const content = JSON.parse(body);
      if (request.url === '/answers') {
        it.answers.push(content);
        it.done.push(`answer ${content.id}`);
        return response.end();
      }
      it.headers = request.headers;
      it.atOnce = Math.max(it.atOnce, ++open);
      setTimeout(() => {
        open--;
        it.batches.push(content);
        it.numbers.push(request.headers['x-but-why-batch']);
        it.events.push(...content);
        it.done.push(...content.map((event) => event.t));
        if (silent.includes(it.batches.length)) request.socket.destroy();
        else response.end();
      }, delay);
    });
  }).listen(0, host);
  await new Promise((resolve) => server.once('listening', resolve));
  it.stop = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  t.after(it.stop);
  it.ask = async (command) => {
    const id = randomUUID();
    const stream = await until(() => it.streams.findLast((one) => !one.destroyed), 'an open request for commands');
    stream.write(`${JSON.stringify({ id, ...command })}\n`);
    const { id: _, ...answer } = await until(() => it.answers.find((one) => one.id === id), `the answer to ${JSON.stringify(command)}`);
    return answer;
  };
  return Object.assign(it, { url: `http://${host}:${server.address().port}` });
}
