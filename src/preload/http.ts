import { subscribe } from 'node:diagnostics_channel';
import type { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import http, { type ClientRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { pipeline } from 'node:stream';
import { closeRequest, current, openRequest, runInRequest, tick } from './context.js';
import { isOn, quietly } from './guard.js';
import { askCollector, currentCollector, delivered, isThere, newId, nextCollector, send, type Target } from './link.js';
import { hostAt, LOCAL, MARK } from '../shared/page.js';
import { mayAsk, mayReach, nonceFor } from '../shared/policy.js';
import { hasPageKey } from '../shared/proof.js';
import { systemTexts } from '../shared/text.js';

type Emit = (this: http.Server, event: string | symbol, ...args: unknown[]) => boolean;

const ID = 'x-but-why-request';
const EXPOSE = 'access-control-expose-headers';
const OWN = '/__but-why/';
const SCRIPT = new URL('../overlay.js', import.meta.url);
const START_LIMIT = 100_000;                                 // a page that still has no first tag after this many bytes gets its script there
const NAMES = 5;                                             // that get a line in the terminal: a visitor can make up as many as they like
const NAME_LENGTH = 60;
const QUESTION = 32_000_000;                                 // bytes: the longest question of a page

const collector = (): Target => currentCollector() ?? { url: '', token: '' };
const watched = new WeakSet<IncomingMessage>();
const waiting = new WeakMap<object, Set<string>>();          // by connection: its requests without an answer

/** Gives every request an id, tells the collector about it, connects the requests it leads to and puts the script into a page. */
export function watchHttp(): void {
  for (const { prototype } of [http.Server, https.Server]) {
    const emit = prototype.emit as Emit;
    prototype.emit = function (this: http.Server, event: string | symbol, ...args: unknown[]): boolean {
      const [request, response] = args as [IncomingMessage, ServerResponse];
      if (event === 'listening') quietly(() => announce('http'));
      // An app may hand a request on from one server object to another.
      if (event !== 'request' || !isOn() || watched.has(request)) return emit.call(this, event, ...args);
      const id = newId();
      const answered = quietly(() => {
        watched.add(request);
        if (pathOf(request).startsWith(OWN)) return answerOwn(request, response);
        watch(id, request, response);
        return false;
      });
      return answered || runInRequest(id, () => emit.call(this, event, ...args));
    } as typeof prototype.emit;
  }
  watchCalls();
  noticeHttp2();
}

const announced = new Set<string>();

/**
 * Tells the command, once: this process has opened a server ('http2': one that is not watched), has served a page with the tool's script
 * ('other page': one without it), was asked for data by a page that another server has brought ('call').
 */
function announce(name: 'http' | 'http2' | 'page' | 'other page' | 'call', known = true): void {
  if (announced.has(name)) return;
  announced.add(name);
  send({ t: 'watching', name, known });
}

/** Vite opens such a server for its option `server.https`. */
function noticeHttp2(): void {
  const { createSecureServer } = http2;
  http2.createSecureServer = function (this: unknown, ...args: unknown[]) {
    quietly(() => announce('http2', false));
    return Reflect.apply(createSecureServer, this, args);
  } as typeof createSecureServer;
  syncBuiltinESMExports();                                   // Vite imports the function by its name
}

const pathOf = (request: IncomingMessage): string => (request.url ?? '/').split('?')[0]!;

/** Whether a page of another website or of another server sent this request. */
function isForeign({ headers: { host = '', origin } }: IncomingMessage): boolean {
  if (origin === undefined) return false;
  if (!URL.canParse(origin)) return true;
  const page = new URL(origin);
  return page.host !== hostAt(page.protocol, host.toLowerCase());
}

/** Whether a browser opens a page with this request. */
function opensPage({ method, headers: { accept = '', 'sec-fetch-dest': target, 'sec-fetch-mode': mode } }: IncomingMessage): boolean {
  // At a name that is neither HTTPS nor localhost the browser does not say what it wants the answer for. Of a page load that the app's
  // service worker hands on it says `empty`, but also of a file that it saves: that one does not ask for HTML. A frame navigates as well.
  // It gets no script: in a sandboxed one that would write an error into the app's console.
  const isUnsaid = target === undefined || (target === 'empty' && mode === 'navigate');
  return method !== 'HEAD' && (target === 'document' || (isUnsaid && accept.includes('text/html')));
}

/**
 * The names that a request calls this server by, and the addresses that it comes from. A tunnel may write the server's own name into
 * `Host` and `Origin`: it says elsewhere who the visitor is and what they asked for.
 */
function wayOf({ headers, socket }: IncomingMessage): { names: string[]; addresses: string[] } {
  const listed = (header: unknown): string[] => String(header ?? '').split(',').map((one) => one.trim()).filter(Boolean);
  const forwarded = (part: RegExp): string[] => [...(headers.forwarded ?? '').matchAll(part)].map(([, one]) => one!.replaceAll('"', '').trim());
  return {
    names: [headers.host ?? '', ...listed(headers['x-forwarded-host']), ...forwarded(/host=("[^"]*"|[^;,]*)/gi)],
    addresses: [socket.remoteAddress ?? '', ...['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip'].flatMap((name) => listed(headers[name])), ...forwarded(/for=("[^"]*"|[^;,]*)/gi)],
  };
}

/**
 * Whether a request was sent on this machine, to this machine. Not so: a phone in the same network, a visitor who comes through a tunnel.
 * A server in front of the app may not say who the visitor is. So this decides who gets a script, and never who gets an answer.
 */
function isLocal(request: IncomingMessage): boolean {
  const { names, addresses } = wayOf(request);
  return [...names, ...addresses].every((one) => LOCAL.test(one));
}

function watch(id: string, request: IncomingMessage, response: ServerResponse): void {
  const isAsset = !/^(?:document|empty)$/.test(request.headers['sec-fetch-dest'] ?? 'empty');
  send({ t: 'request', id, method: request.method ?? 'GET', path: pathOf(request), at: tick(), ...(isAsset && { asset: true }) });
  openRequest(id);
  const { socket } = request;
  const open = waiting.get(socket) ?? new Set<string>();
  waiting.set(socket, open.add(id));
  response.once('close', () => quietly(() => {
    if (response.headersSent) send({ t: 'response', id, status: response.statusCode, at: tick() });
    // When a connection breaks, Node 22 does not close the answers that wait behind this one (pipelining).
    for (const one of socket.destroyed ? open : [id]) {
      open.delete(one);
      closeRequest(one);
    }
  }));
  for (const part of [request, response]) keepRequest(id, part);

  // Under `Referrer-Policy: no-referrer` the server's own forms send `Origin: null`, as those of another website do.
  const ownForm = request.headers.origin === 'null' && request.headers['sec-fetch-site'] === 'same-origin';
  const foreign = !ownForm && isForeign(request);
  if (isOfOtherPage(request)) announce('call');
  const opened = !foreign && opensPage(request);
  const local = opened && isLocal(request), page = local && 'sec-fetch-dest' in request.headers;
  if (page) forget(request, ['accept-encoding', 'if-none-match', 'if-modified-since']);
  const atHead: ((status: number) => boolean | void) | null = page ? scriptFor(id, request, response) : opened && !local ? lineFor(request, response) : null;
  onHead(response, (status) => {
    // Always the own id, also over one that a proxy has copied from the server behind it.
    response.setHeader(ID, id);
    if (foreign) response.setHeader(EXPOSE, [response.getHeader(EXPOSE), ID].flat().filter(Boolean).join(', '));
    const hasScript = atHead?.(status) === true && status < 300;
    // An answer that leads on to another is no page yet.
    if (opened && (status === 304 || ((status < 300 || status >= 400) && isHtml(response)))) announce(hasScript ? 'page' : 'other page', hasScript);
  });
}

/**
 * Node reports the end of a body and a broken connection in the context of the connection. Only the tool's own context is put back:
 * an app that loses its own one there must see that with the tool too.
 */
function keepRequest(id: string, part: EventEmitter): void {
  const { emit } = part;
  part.emit = function (this: EventEmitter, ...args: unknown[]): boolean {
    return runInRequest(id, () => Reflect.apply(emit, this, args) as boolean);
  } as typeof emit;
}

/** Whether a page asks for data that came from another server: its address has another port. Vite hands on what the browser says about it. */
function isOfOtherPage({ headers, socket }: IncomingMessage): boolean {
  const page = URL.parse(headers.referer ?? '');
  return page !== null && headers['sec-fetch-mode'] === 'cors' && headers['sec-fetch-dest'] === 'empty'
    && Number(page.port || (page.protocol === 'https:' ? 443 : 80)) !== socket.localPort;
}

/** The app never sees these headers. A page that the browser has kept would come back as "not modified", without the script. */
function forget(request: IncomingMessage, names: string[]): void {
  // Node builds both objects from `rawHeaders` when they are first read, by the number of headers that came: read them before it gets shorter.
  const { headers, headersDistinct, rawHeaders } = request;
  for (const name of names) {
    delete headers[name];
    delete headersDistinct[name];
  }
  for (let i = rawHeaders.length - 2; i >= 0; i -= 2) if (names.includes(rawHeaders[i]!.toLowerCase())) rawHeaders.splice(i, 2);
}

/** Runs `change` right before the head of the answer is written: only then is it known what the app passes to `writeHead` itself. */
function onHead(response: ServerResponse, change: (status: number) => void): void {
  const { writeHead } = response;
  response.writeHead = function (this: ServerResponse, ...args: unknown[]): ServerResponse {
    const line = response.headersSent ? undefined : quietly(() => {
      const [status, message, headers] = typeof args[1] === 'string' ? args : [args[0], undefined, args[2] ?? args[1]];
      const pairs = validPairs(status, message ?? response.statusMessage, headers);
      if (!pairs) return undefined;                          // Node refuses it, and has to find the answer as the app left it
      // As Node does it: what `writeHead` gets replaces what was set before, and one name may come twice.
      for (const [name] of pairs) response.removeHeader(name);
      for (const [name, value] of pairs) response.appendHeader(name, value);
      change(Number(status));
      return message === undefined ? [status] : [status, message];
    });
    return (writeHead as (...list: unknown[]) => ServerResponse).apply(this, line ?? args);
  } as typeof response.writeHead;
}

/** The headers given to `writeHead`, in each of the forms Node takes: an object, a flat list, a list of pairs. Null: Node will refuse this head. */
function validPairs(status: unknown, message: unknown, headers: unknown): [name: string, value: string][] | null {
  try {
    const pairs = !Array.isArray(headers) ? Object.entries(headers ?? {})
      : Array.isArray(headers[0]) ? headers : headers.flatMap((name, i) => (i % 2 ? [] : [[name, headers[i + 1]]]));
    for (const [name, value] of pairs) {
      http.validateHeaderName(name);
      for (const one of [value].flat()) http.validateHeaderValue(name, one);
    }
    http.validateHeaderValue('status-message', String(message ?? ''));
    return Number(status) >= 100 && Number(status) < 1000 ? pairs : null;
  } catch {
    return null;
  }
}

/** Puts the page's script into the answer, if it turns out to be a page. What it returns runs when the head is written, and says whether the script goes in. */
function scriptFor(id: string, request: IncomingMessage, response: ServerResponse): (status: number) => boolean {
  const { write, end } = response;
  let tag = '';
  let held: Buffer | null = null;                            // the start of the page, until it is clear where the script goes. Null: nothing to add (any more)
  let begun = false;

  const isBody = (chunk: unknown): chunk is string | Uint8Array => typeof chunk === 'string' || chunk instanceof Uint8Array;
  // The head of a page goes out before its first piece, so that it is decided what happens to the piece. An answer that is no page keeps
  // the order that Node gives it, and with it its length. If it turns into a page after that, it is too late for the script.
  const begin = (chunk: unknown): void => {
    if (begun || !isBody(chunk)) return;
    if (!response.headersSent && isOn() && isPage(response)) response.writeHead(response.statusCode);
    begun = true;
  };
  const withScript = (chunk: string | Uint8Array, encoding: unknown, last: boolean): Buffer => {
    const text = typeof chunk === 'string';
    const start = Buffer.concat([held!, text ? Buffer.from(chunk, Buffer.isEncoding(encoding as string) ? encoding as BufferEncoding : 'utf8') : chunk]);
    held = null;
    if (last && !start.length) return start;                 // for an empty answer the browser shows a page of its own
    const at = quietly(() => placeIn(start.toString('latin1', 0, START_LIMIT), last || start.length >= START_LIMIT));
    if (at === undefined) return start;
    if (at !== null) return Buffer.concat([start.subarray(0, at), Buffer.from(tag), start.subarray(at)]);
    held = start;
    return Buffer.alloc(0);
  };

  response.write = function (this: ServerResponse, ...args: unknown[]): boolean {
    const [chunk, encoding] = args;
    begin(chunk);
    const list = held && isBody(chunk) ? [withScript(chunk, encoding, false), args.find((arg) => typeof arg === 'function')] : args;
    return (write as (...list: unknown[]) => boolean).apply(this, list);
  } as typeof response.write;
  response.end = function (this: ServerResponse, ...args: unknown[]): ServerResponse {
    const [chunk, encoding] = args;
    begin(chunk);
    const list = held ? [withScript(isBody(chunk) ? chunk : '', encoding, true), args.find((arg) => typeof arg === 'function')] : args;
    return (end as (...list: unknown[]) => ServerResponse).apply(this, list);
  } as typeof response.end;

  return (status) => {
    held = null;
    if (begun || !isPage(response)) return false;
    const policy = String(response.getHeader('content-security-policy') ?? '');
    // A server in front of the app may speak HTTPS with the browser. What it says counts for reading the policy, and for nothing else.
    const outside = /^\s*(https?)\s*(?:,|$)/i.exec(String(request.headers['x-forwarded-proto']))?.[1]!.toLowerCase();
    const host = request.headers.host!.toLowerCase(), origin = `${outside ?? ('encrypted' in request.socket ? 'https' : 'http')}://${host}`;
    const nonce = nonceFor(policy, origin);
    if (nonce === null || !mayAsk(policy, origin)) {
      if (status < 400) sayStopped(pathOf(request));         // nobody looks for the tool on an error page
      return false;
    }
    held = Buffer.alloc(0);
    const { url } = collector(), door = mayReach(policy, url) ? ` data-door="${new URL(url).port}"` : '';
    tag = `<script src="${OWN}overlay.js" data-request="${id}" data-host="${host}"${door}${nonce && ` nonce="${nonce}"`}></script>`;
    for (const name of ['content-length', 'etag', 'last-modified']) response.removeHeader(name);
    response.setHeader('cache-control', 'no-store');
    return true;
  };
}

let saidStopped = false;

function sayStopped(path: string): void {
  if (!saidStopped) process.stderr.write(`but-why: ${systemTexts().tool.noScript(path)}\n`);
  saidStopped = true;
}

const named = new Set<string>();

/** Says why a page gets no script that was not opened at localhost, once for each name. What it returns runs when the head is written. */
function lineFor(request: IncomingMessage, response: ServerResponse): (status: number) => void {
  const { names, addresses } = wayOf(request), { tool } = systemTexts();
  const other = names.find((name) => !LOCAL.test(name)), name = other ?? names[0]!;
  // Another server on this machine may stand in front, with a port of its own. A container's port may have another number outside.
  const port = LOCAL.test(addresses[0]!) ? request.socket.localPort : /:(\d+)$/.exec(name)?.[1];
  const short = name.length > NAME_LENGTH ? `…${name.slice(-NAME_LENGTH)}` : name, own = `localhost${port ? `:${port}` : ''}`;
  return (status) => {
    // The browser has kept the page of a 304. One that leads on to another says nothing yet.
    if (status !== 304 && !(status < 300 && isHtml(response))) return;
    // The visitor has sent it: the terminal gets nothing that is no name. Without an address, as from a pipe, the reason is not known.
    if (!/^[\w.:[\]-]+$/.test(name) || !addresses[0] || named.has(name) || named.size >= NAMES) return;
    named.add(name);
    process.stderr.write(`but-why: ${other ? tool.otherName(short, own) : tool.otherAddress(short)}\n`);
  };
}

const headerOf = (response: ServerResponse, name: string): string => String(response.getHeader(name) ?? '');

const isHtml = (response: ServerResponse): boolean =>
  /^text\/html\b(?!.*utf-16)/i.test(headerOf(response, 'content-type')) && !/^\s*attachment/i.test(headerOf(response, 'content-disposition'));

/** Whether the script can be written into this answer. */
const isPage = (response: ServerResponse): boolean => isHtml(response) && /^(?:identity)?$/i.test(headerOf(response, 'content-encoding'));

// What can stand before the first tag: white space, comments, the doctype.
const FILLER = /(?:\xef\xbb\xbf|[\t\n\f\r ]|<!--[^]*?-->|<(?!!--)[!?][^>]*>)*/y;
const HTML = /<html(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/iy;
const HEAD = /<head(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/iy;
const UNFINISHED = /^(?:\xef\xbb?|<(?:[!?].*|[a-z]{0,4}|(?:html|head)[\s/].*))?$/is;

/** Where the script goes: behind `<head>`, or before the first tag of a page without one. Null: too early to say. In `start` a character is a byte. */
function placeIn(start: string, complete: boolean): number | null {
  const skip = (pattern: RegExp, from: number): number => {
    pattern.lastIndex = from;
    return pattern.test(start) ? pattern.lastIndex : from;
  };
  const first = skip(FILLER, 0);
  const next = skip(FILLER, skip(HTML, first));
  const behind = skip(HEAD, next);
  if (behind > next) return behind;
  return complete || !UNFINISHED.test(start.slice(next)) ? first : null;
}

/** Answers what the page asks the tool. Always true: the app never hears of it. */
function answerOwn(request: IncomingMessage, response: ServerResponse): true {
  const path = pathOf(request), { 'sec-fetch-site': site = 'same-origin' } = request.headers;
  const isApi = request.method === 'POST' && /^\/__but-why\/api\/[\w-]+$/.test(path);
  if (!isLocal(request) || isForeign(request) || (isApi && site !== 'same-origin')) response.writeHead(403).end(MARK);
  else if (path === `${OWN}overlay.js`) {
    const script = readFileSync(SCRIPT);
    response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' }).end(script);
  } else if (isApi) (hasPageKey(collector().token, request) ? relay : refuse)(request, response);
  else response.writeHead(404).end(MARK);
  return true;
}

const head = (type = 'application/json'): Record<string, string> => ({ 'content-type': type, 'cache-control': 'no-store' });
// With status 200, as every error the collector tells: the browser writes any other into the app's console.
const sayWhy = (response: ServerResponse, error: string, more = {}): void => void response.writeHead(200, head()).end(MARK + JSON.stringify({ error, ...more }));
// What the page hears of a dead collector, also when another program has its port.
const goneAt = ({ url }: Target): string => `Error: connect ECONNREFUSED ${url.slice('http://'.length)}`;

/** The answer to everybody without the key. It says where a browser on this machine gets it: from any other nobody can reach that port. */
function refuse(_: IncomingMessage, response: ServerResponse): void {
  quietly(async () => {
    const target = collector(), there = await isThere(target) ? target : await nextCollector(target);
    if (response.destroyed) return;
    if (there) sayWhy(response, 'No key', { why: 'key', port: Number(new URL(there.url).port) });
    else sayWhy(response, goneAt(target), { why: 'gone' });
  });
}

/** Hands a question of the page on to the collector, with the key that the page never sees. Another program that has its port gets neither. */
export function relay(request: IncomingMessage, response: ServerResponse): void {
  const body: Buffer[] = [], left = new AbortController();
  response.on('close', () => left.abort());
  /** `late`: something that was sent before the question is not there. `first`: one more collector may take the place of this one. */
  const put = async (target: Target, late: boolean, first: boolean): Promise<void> => {
    const headers = { 'content-type': 'application/json', 'x-but-why-run': process.env.BUT_WHY_RUN ?? '', ...(late && { 'x-but-why-late': '1' }) };
    let answer: IncomingMessage | null = null, error: unknown = goneAt(target);
    try {
      answer = await askCollector(target, `/${pathOf(request).slice(OWN.length)}`, { method: 'POST', headers, signal: left.signal }, Buffer.concat(body));
    } catch (reason) {
      error = reason;
    }
    if (response.destroyed) return;
    if (answer) {
      response.writeHead(answer.statusCode ?? 200, head(answer.headers['content-type'])).write(MARK);
      pipeline(answer, response, () => {});
      return;
    }
    const next = first ? await nextCollector(target) : null;
    if (next) return put(next, true, false);                 // it has heard nothing of what came before
    sayWhy(response, String(error), { why: 'gone' });
  };
  let length = 0;
  request.on('data', (part: Buffer) => {
    length += part.length;
    if (length <= QUESTION) return void body.push(part);
    body.length = 0;
    if (!response.headersSent) sayWhy(response, 'The question is too long');
  }).on('end', () => quietly(async () => {
    if (length > QUESTION) return;
    const all = await delivered();                           // the page asks about an answer it has just got: what led to it comes first
    await put(collector(), !all, true);
  }));
}

/** Tells the collector when a request of the app leads to another one, on a server that the tool watches or on this machine. */
function watchCalls(): void {
  const calls = new WeakMap<object, { parent: string; local: boolean }>();
  const on = <T>(name: string, step: (message: T) => void): void => subscribe(name, (message) => void quietly(() => step(message as T)));
  const begin = (call: object, server: string, address: string): void => {
    // The parent is what runs now. When the answer comes, a shared connection may belong to another request.
    const parent = current().requestId;
    if (parent && address !== new URL(collector().url).host) calls.set(call, { parent, local: LOCAL.test(server) });
  };
  // Without an id: nobody knows what the server behind this call has written. If it did answer, it runs without the tool.
  const finish = (call: object, id: string | null, answered = true): void => {
    const { parent, local } = calls.get(call) ?? {};
    calls.delete(call);
    if (parent && (id || local)) send({ t: 'child', parent, id, at: tick(), ...(!id && answered && { unwatched: true }) });
  };
  const failed = ({ request, error }: { request: object; error: NodeJS.ErrnoException }): void => {
    if (error?.code === 'ECONNREFUSED') calls.delete(request);      // it never got there
    else finish(request, null, false);
  };

  on<{ request: { origin: string | URL } }>('undici:request:create', ({ request }) => {
    const { hostname, host } = new URL(request.origin);
    begin(request, hostname, host);
  });
  type Headers = (Buffer | string)[] | Record<string, unknown>;
  on<{ request: object; response: { headers: Headers } }>('undici:request:headers', ({ request, response: { headers } }) => {
    // Over HTTP/2, which `fetch` of Node 26 uses where it can, they come as an object.
    if (!Array.isArray(headers)) return finish(request, String(headers[ID] ?? '') || null);
    const at = headers.findIndex((name, i) => i % 2 === 0 && String(name).toLowerCase() === ID);
    finish(request, at < 0 ? null : String(headers[at + 1]));
  });
  on('undici:request:error', failed);
  // Not `http.client.request.start`: Node says that when the whole request is written, for a piped body in the context of another request.
  on<{ request: ClientRequest }>('http.client.request.created', ({ request }) => begin(request, request.host, String(request.getHeader('host') ?? '')));
  on<{ request: ClientRequest; response: IncomingMessage }>('http.client.response.finish', ({ request, response }) => {
    finish(request, String(response.headers[ID] ?? '') || null);
  });
  on('http.client.request.error', failed);
}
