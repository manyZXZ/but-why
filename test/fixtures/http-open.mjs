// Prints for each connection which of its requests are open: while they wait, and after the answer or the end of the connection.
import http from 'node:http';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { current, isOpen } from '../../dist/preload/context.js';

const ids = {};
const responses = {};
const server = http.createServer((request, response) => {
  ids[request.url] = current().requestId;
  responses[request.url] = response;
  request.resume();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

async function until(condition) {
  for (const end = Date.now() + 5_000; !condition() && Date.now() < end;) await sleep(10);
}

const breakOff = (socket) => socket.destroy();
const connections = [
  [['/answered'], () => responses['/answered'].end()],
  [['/waiting'], breakOff],
  [['/half-a-body'], breakOff],
  [['/first', '/behind-it'], breakOff],                      // pipelining: the second one has to wait for the answer to the first
];
const seen = [];
for (const [paths, end] of connections) {
  const socket = net.connect(server.address().port, '127.0.0.1').on('error', () => {});
  for (const path of paths) socket.write(`POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 4\r\n\r\n${path === '/half-a-body' ? 'ab' : 'abcd'}`);
  await until(() => paths.every((path) => ids[path]));
  const open = () => paths.filter((path) => isOpen(ids[path]));
  const waiting = open();
  end(socket);
  await until(() => !open().length);
  seen.push([waiting, open()]);
  socket.destroy();
}
server.close();
process.stdout.write(JSON.stringify(seen));
