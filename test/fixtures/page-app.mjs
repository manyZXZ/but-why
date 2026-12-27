// Pages and an API for the tests in the browser. `FILES` is a folder with the scripts that the test has bundled.
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { MARK } from '../../dist/shared/page.js';

const shop = `<!doctype html><html lang="en"><head><title>Shop</title></head><body>
<p>Coins: <b id="coins">20</b></p>
<button id="save"><i hidden>icon</i> Save
  now</button>
<button id="other">Other</button>
<button id="icon" aria-label="Delete the item"><svg width="9" height="9"></svg></button>
<div id="text">Some text</div>
<label id="done">Done <input type="checkbox"></label>
<form id="form" aria-label="New item"><input id="title" name="title"><button id="add">Add</button></form>
</body></html>`;
const hydrated = (extra) => `<!doctype html><html lang="en"><head>${extra}<title>Shop</title></head><body><main><p>20</p><button>Buy</button></main>`
  + '<script src="/react.js"></script></body></html>';

let closed = 0;
let messages = 0;
let unchanged = 0;

const html = (response, text, headers = {}) => response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(text), ...headers }).end(text);
const json = (response, value, type = 'application/json') => response.writeHead(200, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' }).end(typeof value === 'string' ? value : JSON.stringify(value));
const own = (response, value) => json(response, MARK + JSON.stringify(value));
const every = (response, ms, step) => {
  const timer = setInterval(step, ms);
  response.on('close', () => { clearInterval(timer); closed += 1; });
};

const routes = {
  '/': (request, response) => html(response, shop),
  '/no-head': (request, response) => html(response, '<!doctype html><html lang="tr" class="dark"><body><p>20</p></body></html>'),
  '/strict': (request, response) => html(response, shop, { 'Content-Security-Policy': "default-src 'none'; connect-src 'self'; script-src 'nonce-abc' 'strict-dynamic'" }),
  // `header`: a policy in the header, `meta`: one in the page itself, each in a tag of its own.
  '/policy': (request, response, { searchParams }) => {
    const metas = searchParams.getAll('meta').map((policy) => `<meta http-equiv="Content-Security-Policy" content="${policy}">`);
    html(response, shop.replace('<title>', `${metas.join('')}<title>`), searchParams.has('header') ? { 'Content-Security-Policy': searchParams.get('header') } : {});
  },
  '/kept': (request, response) => {
    if (request.headers['if-none-match'] === '"v1"') {
      unchanged += 1;
      return response.writeHead(304).end();
    }
    html(response, shop, { ETag: '"v1"', 'Cache-Control': 'no-cache' });
  },
  '/react': (request, response) => html(response, hydrated('')),
  '/react-with-a-tag': (request, response) => html(response, hydrated('<script data-x="1"></script>')),
  // A service worker that hands every page load on.
  '/worker.js': (request, response) => response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(`
    addEventListener('install', () => skipWaiting());
    addEventListener('activate', (event) => event.waitUntil(clients.claim()));
    addEventListener('fetch', (event) => { if (event.request.mode === 'navigate') event.respondWith(fetch(event.request)); });`),
  '/own': (request, response) => html(response, '<!doctype html><html><head><script src="/net.js" data-request="page-1"></script></head><body><button id="save">Save</button></body></html>'),
  '/api/me': (request, response) => json(response, { id: 'u1', coins: 20 }),
  '/api/problem': (request, response) => json(response, { title: 'No' }, 'application/problem+json; charset=utf-8'),
  '/api/lines': (request, response) => json(response, '{"n":0}\n{"n":1}\n', 'application/x-ndjson'),
  '/api/broken': (request, response) => json(response, '<html>'),
  '/api/late': (request, response) => { setTimeout(() => json(response, { late: true }), 300); },
  '/api/big': (request, response, url) => json(response, { text: 'x'.repeat(Number(url.searchParams.get('size'))) }),
  // JSON that never ends. Digits: what has arrived of it can be read at any time.
  '/api/drip': (request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' }).write('1');
    every(response, 30, () => response.write('1'));
  },
  '/api/events': (request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    every(response, 20, () => response.write('data: {"a":1}\n\n'));
  },
  '/api/counts': (request, response) => json(response, { closed, unchanged }),
  // Both sides of the tool for the page `/own`, where it does not run.
  '/__but-why/api/page': (request, response) => { setTimeout(() => { messages += 1; own(response, {}); }, 200); },
  '/__but-why/api/messages': (request, response) => own(response, { messages }),
  '/__but-why/api/no-json': (request, response) => json(response, MARK),
  '/api/with-id': (request, response) => { response.setHeader('X-But-Why-Request', 'request-1'); json(response, {}); },
};

http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (/^\/(?:react|net)\.js$/.test(url.pathname)) {
    return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(readFileSync(path.join(process.env.FILES, url.pathname)));
  }
  if (url.pathname === '/favicon.ico') return response.writeHead(204).end();
  let body = '';
  for await (const part of request) body += part;
  if (routes[url.pathname]) return routes[url.pathname](request, response, url);
  setTimeout(() => json(response, { ok: true, length: body.length }), Number(url.searchParams.get('wait') ?? 5));
}).listen(Number(process.env.PORT), '127.0.0.1');
