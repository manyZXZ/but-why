// A plain server that writes its answers in all the ways real servers do.
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { existsSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const page = `<!doctype html><html lang="en"><head><title>Shop</title></head><body>${'Coins 20 '.repeat(200)}<p>END</p></body></html>`;
const length = String(Buffer.byteLength(page));
const self = `http://127.0.0.1:${process.env.PORT}`;
const own = new AsyncLocalStorage();
const later = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 30));

const routes = {
  '/parts': (request, response, url) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    for (const part of url.searchParams.getAll('part')) response.write(part);
    response.end();
  },
  '/one-end': (request, response) => { response.setHeader('Content-Type', 'text/html'); response.end(page); },
  '/set-length': (request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.setHeader('Content-Length', length);
    response.end(page, null, null);                          // Fastify passes these two nulls
  },
  '/head-object': (request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': length, 'Set-Cookie': ['a=1', 'b=2'] }).end(page);
  },
  '/head-message': (request, response) => {
    response.writeHead(200, 'Fine', { 'Content-Type': 'text/html', 'Content-Length': length, 'Set-Cookie': ['a=1', 'b=2'] }).end(page);
  },
  '/head-flat': (request, response) => {
    response.writeHead(200, ['Content-Type', 'text/html', 'Content-Length', length, 'Set-Cookie', 'a=1', 'Set-Cookie', 'b=2']).end(page);
  },
  '/head-pairs': (request, response) => {
    response.writeHead(200, [['Content-Type', 'text/html'], ['Content-Length', length], ['Set-Cookie', 'a=1'], ['Set-Cookie', 'b=2']]).end(page);
  },
  // Hono builds its request from `rawHeaders`.
  '/etag': (request, response) => {
    const sent = Object.fromEntries(request.rawHeaders.flatMap((name, i) => (i % 2 ? [] : [[name.toLowerCase(), request.rawHeaders[i + 1]]])));
    if (sent['if-none-match'] === '"v1"') return response.writeHead(304).end();
    response.writeHead(200, { 'Content-Type': 'text/html', ETag: '"v1"', 'Last-Modified': 'Sun, 27 Dec 2026 10:00:00 GMT', 'Cache-Control': 'no-cache' }).end(page);
  },
  '/attachment': (request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Disposition': 'attachment; filename="report.html"', 'Content-Length': length, ETag: '"r1"' }).end(page);
  },
  '/gzip': (request, response) => {
    response.setHeader('Content-Type', 'text/html');
    if (!/gzip/.test(request.headers['accept-encoding'] ?? '')) return response.end(page);
    response.setHeader('Content-Encoding', 'gzip');
    response.end(gzipSync(page));
  },
  '/always-gzip': (request, response) => { response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' }).end(gzipSync(page)); },
  '/csp': (request, response) => {
    response.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'nonce-other'; script-src 'self' 'nonce-abc'");
    response.setHeader('Content-Type', 'text/html');
    response.end(page);
  },
  '/policy': (request, response, url) => {
    response.setHeader('Content-Security-Policy', url.searchParams.getAll('is'));
    response.writeHead(Number(url.searchParams.get('status') ?? 200), { 'Content-Type': 'text/html' }).end(page);
  },
  // Starts work of no request, which keeps the app from everything else: from the file "begin" to the file "end".
  '/busy': (request, response, url) => {
    const file = (name) => path.join(url.searchParams.get('in'), name);
    const timer = setInterval(() => {
      if (!existsSync(file('begin'))) return;
      clearInterval(timer);
      writeFileSync(file('begun'), '');
      while (!existsSync(file('end'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }, 10);
    response.end('ok');
  },
  '/json': (request, response) => { response.setHeader('Content-Type', 'application/json'); response.end('{"html":"<head>"}'); },
  '/json-head': (request, response) => { response.writeHead(201, 'Made', Object.entries({ 'Content-Type': 'application/json', 'X-Case': '1', 'Set-Cookie': 'a=1' })).end('{}'); },
  '/json-parts': (request, response) => { response.setHeader('Content-Type', 'application/json'); response.write('{"a":'); response.end('1}'); },
  // A library that looks after the headers at the last moment, as `on-headers` does.
  '/late-type': (request, response) => {
    const { writeHead } = response;
    response.writeHead = function (...args) {
      this.setHeader('Content-Type', 'text/html');
      return writeHead.apply(this, args);
    };
    response.write('<!doctype html><html><head><title>Shop</title><script>');
    response.end('const text = "<p>20</p>";</script></head></html>');
  },
  '/bad-header': (request, response) => {
    let code = '';
    response.setHeader('X-Before', '1');
    try {
      response.writeHead(200, { 'X-Given': '1', 'X-Bad': undefined });
    } catch (error) {
      code = error.code;
    }
    response.setHeader('X-Code', code);
    response.writeHead(500).end('no');
  },
  '/bad-status': (request, response) => {
    let code = '';
    try {
      response.writeHead(42, { 'X-Given': '1' });
    } catch (error) {
      code = error.code;
    }
    response.writeHead(500, { 'X-Code': code }).end('no');
  },
  // Node reports the end of a body in the context of the connection: here an app loses its own context.
  '/own-context': (request, response) => {
    own.run('own', () => request.resume().on('end', () => response.end(`${own.getStore()}`)));
  },
  // Both are built from the raw headers when they are first read.
  '/headers': (request, response) => {
    const names = ['accept-encoding', 'if-none-match', 'if-modified-since'];
    const { headers, headersDistinct } = request;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify([names.map((name) => name in headers), names.map((name) => name in headersDistinct), headersDistinct['x-last']]));
  },
  // What Vite's proxy does.
  '/proxy': (request, response, url) => {
    const { pathname, search, port } = new URL(url.searchParams.get('to'));
    const inner = http.request({ host: 'localhost', port, path: pathname + search, method: request.method, headers: request.headers }, (answer) => {
      response.writeHead(answer.statusCode, answer.headers);
      answer.pipe(response);
    });
    inner.on('error', (error) => response.writeHead(502).end(error.code));
    request.pipe(inner);
  },
  '/fetch': async (request, response, url) => {
    const answer = await fetch(url.searchParams.get('to'), { method: 'POST', body: '{}' }).catch((error) => ({ status: error.cause?.code ?? error.name }));
    response.end(String(answer.status));
  },
  // What `fetch` of Node 26 tells about an answer over HTTP/2. A real one needs a certificate.
  '/fetch-http2': (request, response, url) => {
    const inner = { origin: 'https://example.test' };
    channel('undici:request:create').publish({ request: inner });
    channel('undici:request:headers').publish({ request: inner, response: { statusCode: 200, headers: { __proto__: null, 'x-but-why-request': url.searchParams.get('id') } } });
    response.end('ok');
  },
};

const answer = async (request, response) => {
  const url = new URL(request.url, self);
  if (routes[url.pathname]) return routes[url.pathname](request, response, url);
  if (url.pathname.startsWith('/both/')) {
    await later();
    const path = `${self}/api/item${url.pathname.slice(5)}`;
    await Promise.all([
      fetch(`${path}/fetch`).then((answer) => answer.text()),
      new Promise((resolve, reject) => http.get(`${path}/get`, (answer) => answer.resume().on('end', resolve)).on('error', reject)),
    ]);
    return response.end('ok');
  }
  // The API: reads the body and answers after a while.
  let body = '';
  for await (const part of request) body += part;
  await later();
  if (request.headers.origin) response.setHeader('Access-Control-Allow-Origin', '*');
  if (url.pathname === '/api/exposing') response.setHeader('Access-Control-Expose-Headers', 'X-Total');
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ got: body }));
};
http.createServer(answer).listen(Number(process.env.PORT));
// To this one everybody seems to be a phone in the same network. A real one needs a network, and its address.
http.createServer(answer).on('connection', (socket) => Object.defineProperty(socket, 'remoteAddress', { value: '::ffff:192.168.1.20' })).listen(Number(process.env.PHONE_PORT ?? 0));
