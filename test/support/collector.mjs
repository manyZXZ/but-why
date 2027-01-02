import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { giveProof } from '../../dist/shared/proof.js';
import { knowsToken, until } from './app.mjs';

/**
 * A collector with everything link.ts talks to. It answers each `/events` after `delay` ms. `ask` sends a command and waits for the answer.
 * `silent`: which batches, counted from 1, it takes without an answer: the connection breaks. `late`: the first request to each of these
 * addresses comes too late for its web server, which then answers by itself.
 */
export async function startCollector(t, { host = '127.0.0.1', delay = 0, silent = [], late = [] } = {}) {
  const token = randomUUID();
  const it = { token, events: [], batches: [], numbers: [], headers: null, atOnce: 0, answers: [], streams: [], done: [] };
  let open = 0;
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', (part) => { body += part; }).on('end', () => {
      if (late.includes(request.url)) {
        late.splice(late.indexOf(request.url), 1);
        return request.socket.end('HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n');
      }
      if (!knowsToken(token, request)) return response.writeHead(401).end();
      giveProof(token, request, response);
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
      if (!Array.isArray(content)) throw new Error(`The collector of the tests takes events and answers, not ${request.method} ${request.url} ${body}`);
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
  await once(server, 'listening');                           // throws if there is no port left
  it.stop = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  t.after(it.stop);
  it.ask = async (command) => {
    const id = randomUUID();
    const stream = await until(() => it.streams.findLast((one) => !one.destroyed), 'an open request for commands');
    stream.write(`${JSON.stringify({ id, ...command })}\n`);
    const { id: _, ...answer } = await until(() => it.answers.find((one) => one.id === id), `the answer to ${JSON.stringify(command)}`);
    return answer;
  };
  return Object.assign(it, { url: `http://${host.includes(':') ? `[${host}]` : host}:${server.address().port}` });
}

/** Another program on this port. It has an answer for everything, even one that looks like a command. `proof`: what it has heard from the collector before. `open`: its connections. */
export async function startStranger(t, { port = 0, proof = '', status = 200 } = {}) {
  const asked = [], open = new Set();
  const server = http.createServer(({ method, url, headers }, response) => {
    asked.push([method, url, ...Object.keys(headers).filter((name) => !/^(?:host|connection)$/.test(name))].join(' '));
    response.writeHead(status, { 'x-but-why-proof': proof });
    response.end(`${JSON.stringify({ id: '1', do: 'read', db: 'a', cell: { column: 'coins' } })}\n`);
  }).on('connection', (socket) => { open.add(socket.on('close', () => open.delete(socket))); }).listen(port, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  return { asked, open, url: `http://127.0.0.1:${server.address().port}` };
}
