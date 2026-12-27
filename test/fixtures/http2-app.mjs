// Asks a server that speaks HTTP/2, as npm's registry does.
import http from 'node:http';
import { createSecureServer } from 'node:http2';
import { cert, key } from '../support/certificate.mjs';

const inner = createSecureServer({ key, cert, allowHTTP1: true }, (request, response) => {
  response.writeHead(200, { 'x-but-why-request': 'inner' });
  response.end(request.httpVersion);
}).listen(0);

http.createServer(async (request, response) => {
  const answer = await fetch(`https://localhost:${inner.address().port}/`);
  response.end(await answer.text());
}).listen(Number(process.env.PORT));
