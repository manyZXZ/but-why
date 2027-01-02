import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { cp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, before, describe, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { MARK } from '../dist/shared/page.js';
import { startApp, until } from './support/app.mjs';
import { noOldPython, noPython, python, pythonSide, runPython } from './support/python.mjs';
import { startRecorder } from './support/recorder.mjs';
import { allowed } from './support/speed.mjs';
import { temporary } from './support/temporary.mjs';

// The promises of http.test.mjs, kept by the Python side for apps that speak ASGI, on uvicorn.

const PAGE = ['Host: localhost', 'Sec-Fetch-Dest: document'];
const TAG = /<script src="\/__but-why\/overlay\.js" data-request="([0-9a-f-]{36})" data-host="([^"]*)"(?: data-door="\d+")?( nonce="[^"]*")?><\/script>/g;
const whole = (script = '') => `<!doctype html><html lang="en"><head>${script}<title>Shop</title></head><body>${'Coins 20 '.repeat(200)}<p>END</p></body></html>`;
const query = (name, values, more = {}) => `?${new URLSearchParams([...Object.entries(more), ...values.map((value) => [name, value])])}`;
const cases = JSON.parse(readFileSync(new URL('fixtures/page-cases.json', import.meta.url), 'utf8'));
const versions = [[false, 'the newest Python', noPython], [true, 'the oldest Python', noOldPython]];

const home = mkdtempSync(path.join(temporary, 'bw-python-asgi-'));
after(() => rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

/** An app under the tool, or without it. */
async function start(file, set, { old, watch = true, side = pythonSide, env } = {}) {
  const app = await startApp([await python(set, { old }), file], { env: { NODE_OPTIONS: '', NODE_ENV: '', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1',
    PYTHONPATH: watch ? side : '', ...env } });
  const port = Number(new URL(app.url).port);
  return { ...app, port, send: (address, options) => send(port, address, options) };
}

const bytesOf = (address, { method = 'GET', headers = ['Host: localhost'], content = '', length = Buffer.byteLength(content) }, last = true) => Buffer.concat([
  Buffer.from(`${method} ${address} HTTP/1.1\r\n${[...headers, ...(length ? [`Content-Length: ${length}`] : []), ...(last ? ['Connection: close'] : [])].join('\r\n')}\r\n\r\n`, 'latin1'),
  Buffer.from(content)]);

/** What comes back for these bytes, up to the end of the connection. `leave`: goes away after so many bytes. `cut`: ends its side at once. */
function talk(port, bytes, { leave = Infinity, cut = false } = {}) {
  return new Promise((resolve, reject) => {
    const parts = [], began = Date.now();
    let first = 0, length = 0;
    const socket = net.connect(port, 'localhost', () => { socket.write(bytes); if (cut) socket.end(); });
    socket.setTimeout(allowed(20_000), () => socket.destroy(new Error(`no answer to ${bytes.toString('latin1', 0, 100)}`)));
    socket.on('data', (part) => {
      first ||= Date.now() - began;
      length += part.length;
      parts.push(part);
      if (length >= leave) socket.resetAndDestroy();
    }).on('error', (error) => { if (!parts.length) reject(error); }).on('close', () => resolve({ raw: Buffer.concat(parts), first }));
  });
}

/** One request, byte by byte as it is given. */
async function send(port, address, options = {}) {
  const { raw, first } = await talk(port, bytesOf(address, options), { leave: options.leave, cut: options.length > Buffer.byteLength(options.content ?? '') });
  return { ...read(raw), first };
}

function read(raw) {
  const end = raw.indexOf('\r\n\r\n'), [line, ...lines] = raw.subarray(0, end).toString('latin1').split('\r\n');
  const headers = lines.map((one) => [one.slice(0, one.indexOf(':')).toLowerCase(), one.slice(one.indexOf(':') + 1).trim()]);
  const all = (name) => headers.filter(([one]) => one === name).map(([, value]) => value);
  let rest = raw.subarray(end + 4), isWhole = true;
  if (all('transfer-encoding').includes('chunked')) {
    const pieces = [];
    isWhole = false;
    while (rest.length) {
      const at = rest.indexOf('\r\n'), size = Number.parseInt(rest.subarray(0, at).toString(), 16);
      if (!size) { isWhole = true; break; }
      pieces.push(rest.subarray(at + 2, at + 2 + size));
      rest = rest.subarray(at + 4 + size);
    }
    rest = Buffer.concat(pieces);
  }
  return { status: Number(line.split(' ')[1]), line, headers, all, id: all('x-but-why-request')[0], body: rest, isWhole, text: rest.toString(), html: rest.toString().replace(TAG, '[script]') };
}

/** What an answer is, but for what may differ between two processes, and for the id. */
const same = ({ line, headers, body, isWhole }) => ({ line, isWhole, headers: headers.filter(([name]) => !['date', 'x-but-why-request', 'last-modified', 'etag'].includes(name)), body: body.toString('latin1') });

/** Calls an app as a server would, with what the test needs to compare. */
const DIRECT = `
import asyncio, json
from starlette.applications import Starlette
from _but_why import guard

def scope_of(kind, *headers):
    return {'type': kind, 'method': 'GET', 'path': '/a', 'headers': [(b'host', b'localhost'), *headers], 'client': ('127.0.0.1', 5000), 'server': ('localhost', 80),
        'extensions': {'http.response.pathsend': {}, 'http.response.trailers': {}}}

async def receive(): pass
sent = []
async def send(message): sent.append(message)
seen = []
app = Starlette()
async def stack(*given):
    seen.append(given)
    await given[2]({'type': 'http.response.start', 'status': 200, 'headers': ()})
app.middleware_stack = stack

def call(*headers, kind='http'):
    given = scope_of(kind, *headers)
    asyncio.run(app(given, receive, send))
    return seen[-1], (given, receive, send)

def untouched(kind):
    before = scope_of(kind)
    got, given = call(kind=kind)
    return [kind, all(one is other for one, other in zip(got, given)) and got[0] == {**before, 'app': app}]

def extensions(*headers):
    return sorted(call(*headers)[0][0]['extensions'])

out = {'other': [untouched('websocket'), untouched('lifespan')], 'files': {'page': extensions((b'sec-fetch-dest', b'document')), 'other': extensions()}}
out['fast'] = [name.decode() for name, _ in sent[-1]['headers']]
before = guard.is_on()
call_by_hand = app(scope_of('http'), receive, send)
try:
    call_by_hand.send(None)
except StopIteration:
    pass
out['foreign'] = {'before': before, 'names': [name.decode() for name, _ in sent[-1]['headers']], 'after': guard.is_on()}
print(json.dumps(out))
`;

/** An app called by hand while one step of the tool is broken, for good or from its second call on. Prints what the server gets. */
const BROKEN = `
import asyncio, json, sys
from starlette.applications import Starlette
from _but_why import guard, own, page, policy

def wrong(*given, **more):
    raise RuntimeError('a mistake of the tool')

def later(step):
    calls = []
    def one(*given):
        calls.append(given)
        return step(*given) if len(calls) == 1 else wrong()
    return one

exec(sys.argv[1])
parts, sent = json.loads(sys.argv[2]), []
HEAD = {'type': 'http.response.start', 'status': 200, 'headers': [(b'content-type', b'text/html'), (b'content-length', str(len(''.join(parts))).encode()), (b'etag', b'"v1"')]}

async def pages(scope, receive, send):
    await send(HEAD)
    for at, part in enumerate(parts, 1):
        await send({'type': 'http.response.body', 'body': part.encode(), 'more_body': at < len(parts)})
async def send(message): sent.append(message)
async def receive(): return {'type': 'http.disconnect'}

def call(path):
    sent.clear()
    app = Starlette()
    app.middleware_stack = pages
    scope = {'type': 'http', 'method': 'GET', 'path': path, 'headers': [(b'host', b'localhost'), (b'sec-fetch-dest', b'document')], 'client': ('127.0.0.1', 5000), 'server': ('localhost', 80)}
    try:
        asyncio.run(app(scope, receive, send))
        error = None
    except Exception as raised:
        error = repr(raised)
    heads = [one for one in sent if one['type'].endswith('start')]
    bodies = [one for one in sent if one['type'].endswith('body')]
    length = [int(value) for name, value in heads[0]['headers'] if name == b'content-length'] if heads else []
    text = b''.join(one['body'] for one in bodies)
    return {'error': error, 'status': [one['status'] for one in heads], 'isFirst': sent[:1] == heads[:1], 'text': text.decode(), 'fits': length in ([], [len(text)]),
        'more': [one['more_body'] for one in bodies][-1:], 'hasTag': [(b'etag', b'"v1"') in one['headers'] for one in heads]}

print(json.dumps([call(path) for path in sys.argv[3:]] + [guard.is_on()]))
`;

/**
 * A server is told to stop while a question of a page waits in a thread that nothing wakes. Prints what the page gets and how long the server needs.
 * `open`, `half`: the question is there by then, whole or not. `late`: it comes while the server still takes requests. `two`: another server goes on.
 */
const STOPPED = `
import http.client, json, socket, sys, threading, time
import uvicorn
from starlette.applications import Starlette
from _but_why import link, own

case, real = sys.argv[1], own.answer
own._has_key = lambda visit: True
link.Leash.let_go = lambda leash: time.sleep(10)              # it can take its time, and nothing else may wait for it
waiting, collector = [], threading.Event()
def answer(visit, body, leash):
    if not own.takes_body(visit):
        return real(visit, body, leash)
    waiting.append(visit)
    collector.wait()
    return 200, [('content-length', '5')], iter([b'heard'])
own.answer = answer

def serve():
    server = uvicorn.Server(uvicorn.Config(Starlette(), host='127.0.0.1', port=0, http='h11', log_level='critical', timeout_lame_duck=2 if case == 'late' else 0))
    running = threading.Thread(target=server.run, daemon=True)
    running.start()
    while not server.started:
        time.sleep(0.01)
    return server, running
def ask(server, line='POST /__but-why/api/page', host='localhost', body='[]'):
    page = socket.create_connection(server.servers[0].sockets[0].getsockname())
    page.sendall(f'{line} HTTP/1.1\\r\\nHost: {host}\\r\\nContent-Length: {2 if body else 0}\\r\\n\\r\\n{body}'.encode())
    return page
def heard(page, limit=5):
    page.settimeout(limit)
    answer = http.client.HTTPResponse(page)
    try:
        answer.begin()
        text = answer.read().decode()
    except OSError:
        return None
    return [answer.status, text.strip() if len(text) < 200 else 'the script']

server, running = serve()
out = {}
if case != 'late':
    page = ask(server, body='[' if case == 'half' else '[]')
    while not (server.server_state.tasks if case == 'half' else waiting):
        time.sleep(0.01)
if case == 'two':
    other, _ = serve()
    its = ask(other)
    while len(waiting) < 2:
        time.sleep(0.01)
began, server.should_exit = time.monotonic(), True
if case == 'late':
    while not server.server_state.lame_duck:
        time.sleep(0.01)
    page = ask(server)
    out['others'] = [heard(ask(server, 'GET /__but-why/overlay.js', body='')), heard(ask(server, host='example.com'))]
running.join(20)
out['took'] = (time.monotonic() - began) * 1000
out['page'] = heard(page)
if case == 'two':
    out['early'] = heard(its, 0.5)
    collector.set()
    out['its'] = heard(its)
print(json.dumps(out))
`;

for (const [old, name, skip] of versions) describe(`FastAPI and Starlette on ${name}`, { skip }, () => {
  const kinds = ['fastapi', 'starlette'], file = 'test/fixtures/python/asgi_app.py';
  const apps = {}, plain = {};
  let recorder;
  const events = (t) => recorder.events.filter((event) => event.t === t);
  const event = (t, id) => until(() => events(t).find((one) => one.id === id), `the ${t} ${id}`);
  const each = async (step) => { for (const kind of kinds) await step(apps[kind], kind); };
  const asked = () => recorder.calls.filter(({ url }) => url.startsWith('/api/'));          // by a page. The process itself asks what there is to do, when it likes
  const key = () => `X-But-Why-Key: ${recorder.key['x-but-why-key']}`;
  const told = async (app, name) => JSON.parse((await app.send('/log')).text).filter(([one]) => one === name);

  before(async () => {
    recorder = await startRecorder();
    for (const kind of kinds) {
      [apps[kind], plain[kind]] = await Promise.all([start(file, 'fastapi', { old, env: { ...recorder.env, APP: kind } }), start(file, 'fastapi', { old, watch: false, env: { APP: kind } })]);
    }
  });
  after(() => Promise.all([...Object.values(apps), ...Object.values(plain), recorder].map((one) => one?.stop())));

  test('every answer has an id, and the collector hears of the request and of its answer under it', () => each(async (app, kind) => {
    for (const [address, path, status] of [['/json?id=u1', '/json', 200], ['/a%20b/%3Fc;d', '/a%20b/%3Fc;d', 404], ['/p%C3%A4ge', '/p%C3%A4ge', 404], ['/etag', '/etag', 200], ['/def', '/def', 200]]) {
      const answer = await app.send(address);
      assert.match(answer.id ?? '', /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/, `${kind} ${address} ${app.output.join('')}`);
      assert.deepEqual([(await event('request', answer.id)).method, (await event('request', answer.id)).path, (await event('response', answer.id)).status], ['GET', path, status], kind);
    }
    const answer = await app.send('/exposing');
    assert.deepEqual([answer.all('x-but-why-request').length, answer.all('access-control-expose-headers')], [1, ['X-Total']], 'the id of a server behind it gives way');
    assert.deepEqual((await app.send('/exposing', { headers: ['Host: localhost', 'Origin: http://localhost:5173'] })).all('access-control-expose-headers'), ['X-Total, x-but-why-request']);
  }));

  test('a function of the app runs in its request: in a thread, in the event loop, while its answer goes out and in a task after it', () => each(async (app, kind) => {
    for (const address of ['/def', '/async']) {
      const { id, text } = await app.send(address);
      assert.equal(JSON.parse(text), id, `${kind} ${address}`);
    }
    if (kind === 'fastapi') {
      const { id, text } = await app.send('/items/7');
      assert.deepEqual(JSON.parse(text), { number: 7, request: id });
    }
    const { id, text } = await app.send('/streamed');
    assert.equal(text, `${id}\n`.repeat(3), kind);
    assert.deepEqual(await until(async () => (await told(app, 'after')).find((one) => one[1] === id), 'the task'), ['after', id]);
    const two = await Promise.all([app.send('/both'), app.send('/both')]);
    for (const one of two) assert.equal(one.text, `${one.id}\n`.repeat(3), kind);
    assert.notEqual(two[0].id, two[1].id);
    assert.deepEqual(await told(app, 'lifespan'), [['lifespan', null]]);
  }));

  test('a request that comes while the one before it on its connection is still at work is a request of its own', () => each(async (app, kind) => {
    const { raw } = await talk(app.port, Buffer.concat([bytesOf('/behind', {}, false), bytesOf('/behind', {}, false), bytesOf('/async', {})]));
    const ids = raw.toString('latin1').split('HTTP/1.1 ').slice(1).map((one) => /x-but-why-request: (\S+)/.exec(one)?.[1]);
    assert.equal(new Set(ids.filter(Boolean)).size, 3, `${kind} ${ids}`);
    assert.ok(raw.toString().endsWith(JSON.stringify(ids[2])), raw.toString());
    await until(async () => (await told(app, 'behind')).length >= 2, 'the work behind the answers');
    assert.deepEqual((await told(app, 'behind')).map((one) => one[1]).sort(), ids.slice(0, 2).sort(), kind);
    for (const id of ids) assert.equal((await event('response', id)).status, 200);
  }));

  test('an app inside another one belongs to the request of the outer one', () => each(async (app, kind) => {
    const own = () => events('request').filter((one) => one.path.startsWith('/inner/')), from = own().length;              // others may still be on their way
    const page = await app.send('/inner/page', { headers: PAGE }), { id, text, headers } = await app.send('/inner/async');
    assert.deepEqual([page.html, JSON.parse(text), headers.filter(([name]) => name === 'x-but-why-request').length], [whole('[script]'), id, 1], kind);
    await event('response', id);
    assert.deepEqual(own().slice(from).map((one) => [one.path, one.id]), [['/inner/page', page.id], ['/inner/async', id]]);
  }));

  test('the script stands right behind <head>, or before the first tag of a page without one, once, however the app gives its content', () => each(async (app, kind) => {
    for (const [parts, expected] of [
      [['<!doctype html><html><head><title>x</title></head></html>'], '<!doctype html><html><head>[script]<title>x</title></head></html>'],
      [['<!doctype html><html><he', 'ad><title>x</title></head></html>'], '<!doctype html><html><head>[script]<title>x</title></head></html>'],
      [['', '\n<!DOC', 'TYPE html>\n<html lang="tr">', '', '<HEAD data-a="x>y"><title>ş</title>'], '\n<!DOCTYPE html>\n<html lang="tr"><HEAD data-a="x>y">[script]<title>ş</title>'],
      [['<!doctype html>\n<h1>Coins 20</h1>', '<head>'], '<!doctype html>\n[script]<h1>Coins 20</h1><head>'],
      [['<!doctype html>', '<!-- never closed <head>'], '<!doctype html>[script]<!-- never closed <head>'],
      [[''], ''],
      [['', ''], ''],
    ]) {
      for (const way of ['/parts', '/counted']) {
        const answer = await app.send(way + query('part', parts), { headers: PAGE });
        assert.deepEqual([answer.html, answer.isWhole], [expected, true], `${kind} ${way} ${JSON.stringify(parts)} ${app.output.join('')}`);
      }
    }
    for (const way of ['/one', '/length', '/cookies', '/memory', '/page', '/file']) {
      const answer = await app.send(way, { headers: PAGE });
      assert.deepEqual([answer.html, answer.isWhole, answer.all('content-length')], [whole('[script]'), true, []], `${kind} ${way}`);
      if (way === '/cookies') assert.deepEqual(answer.all('set-cookie'), ['a=1', 'b=2']);
    }
    const streamed = await app.send('/streamed-page', { headers: PAGE });
    assert.equal(streamed.html, `<!doctype html><html><head>[script]${streamed.id}`, kind);
    const slow = await app.send(`/slow?seconds=${allowed(1)}`, { headers: PAGE });
    assert.equal(slow.html, '<!doctype html><html><head>[script]<title>Shop</title>');
    assert.ok(slow.first < allowed(900), `the first piece came after ${slow.first} ms`);
  }));

  test('the script carries the id of the request, the name that it called the server by, and the nonce of the page', async () => {
    const app = apps.fastapi, of = (answer) => [...answer.text.matchAll(TAG)].map((one) => one.slice(1));
    const answer = await app.send('/one', { headers: ['Host: Shop.localhost:3000', 'Sec-Fetch-Dest: document'] });
    assert.deepEqual(of(answer), [[answer.id, 'shop.localhost:3000', undefined]]);
    const under = (policies, more, headers = PAGE) => app.send(`/policy${query('is', policies, { status: 200, ...more })}`, { headers });
    assert.deepEqual(of(await under(["script-src 'nonce-a' 'nonce-b'", "script-src 'nonce-b' 'nonce-c'; connect-src 'self'"]))[0][2], ' nonce="b"');
    assert.equal((await under(["default-src 'none'"])).html, whole());
    assert.equal((await under(['default-src https:'])).html, whole());
    assert.equal((await under(['default-src https:'], {}, [...PAGE, 'X-Forwarded-Proto: https'])).html, whole('[script]'));
    assert.equal((await under(['default-src https:'], {}, [...PAGE, 'X-Test-Scheme: https'])).html, whole('[script]'));
  });

  test('a page that the browser has kept comes again, with the script and without its ETag, and the app does not see the removed headers', () => each(async (app, kind) => {
    const kept = ['If-None-Match: "v1"', 'If-Modified-Since: Sun, 27 Dec 2026 10:00:00 GMT'];
    assert.equal((await app.send('/etag', { headers: ['Host: localhost', ...kept] })).status, 304, kind);
    const answer = await app.send('/etag', { headers: [...PAGE, ...kept] });
    assert.deepEqual([answer.status, answer.html, ...['etag', 'last-modified', 'cache-control'].map(answer.all)], [200, whole('[script]'), [], [], ['no-store']]);
    const seen = async (headers) => JSON.parse((await app.send('/names', { headers: [...headers, ...kept, 'Accept-Encoding: gzip', 'X-Last: here'] })).text);
    assert.deepEqual(await seen(PAGE), ['host', 'sec-fetch-dest', 'x-last', 'connection']);
    assert.deepEqual(await seen(['Host: localhost']), ['host', 'if-none-match', 'if-modified-since', 'accept-encoding', 'x-last', 'connection']);
    assert.equal((await app.send('/gzip', { headers: [...PAGE, 'Accept-Encoding: gzip'] })).html, whole('[script]'));
    assert.equal(gunzipSync((await app.send('/always-gzip', { headers: PAGE })).body).toString(), whole());
  }));

  test('a part of a page gets no script, and who opens the page gets the whole one', () => each(async (app, kind) => {
    const part = ['Range: bytes=10-19', 'If-Range: "v1"'], names = async (headers) => JSON.parse((await app.send('/names', { headers: [...headers, ...part] })).text);
    assert.deepEqual([await names(PAGE), await names(['Host: localhost'])], [['host', 'sec-fetch-dest', 'connection'], ['host', 'range', 'if-range', 'connection']], kind);
    const answer = await app.send('/file', { headers: [...PAGE, part[0]] }), other = await app.send('/file', { headers: ['Host: localhost', part[0]] });
    assert.deepEqual([answer.status, answer.html, answer.all('content-range')], [200, whole('[script]'), []], kind);
    assert.deepEqual([other.status, other.text], [206, whole().slice(10, 20)], kind);
    assert.deepEqual(same(await app.send('/policy?status=206', { headers: PAGE })), same(await plain[kind].send('/policy?status=206', { headers: PAGE })), kind);
  }));

  test('what is no page, and what goes wrong, is the same with and without the tool', () => each(async (app, kind) => {
    const pages = ['/one', '/length', '/page', '/file', '/memory', '/raises-later', '/raises-later?part=%3Chead%3ECoins', '/no-end', '/not-bytes'];
    const others = ['/json', '/attachment', '/always-gzip', '/nowhere', '/raises', '/fails', '/raises-after', '/no-head', '/begins-twice', '/cancelled', '/echo'];
    for (const address of [...others, ...pages]) {
      for (const options of [{}, ...(pages.includes(address) ? [] : [{ headers: PAGE }]), { method: 'HEAD', headers: PAGE }, { headers: ['Host: localhost', 'Sec-Fetch-Dest: iframe', 'Accept: text/html'] },
        { method: 'POST', content: 'a=1&b=2' }]) {
        assert.deepEqual(same(await app.send(address, options)), same(await plain[kind].send(address, options)), `${kind} ${options.method ?? 'GET'} ${address} ${options.headers}`);
      }
    }
    // The head of a page waits for its first bytes. When these never come it goes out by itself.
    for (const [address, text] of [['/raises-later', ''], ['/no-end', ''], ['/begins-twice?page', ''], ['/raises-later?part=%3Chead%3ECoins', '<head>[script]Coins'], ['/raises-later?part=%3C&part=!doc', '[script]<!doc']]) {
      const [watched, bare] = [await app.send(address, { headers: PAGE }), await plain[kind].send(address, { headers: PAGE })];
      assert.deepEqual([watched.line, watched.isWhole, watched.html], [bare.line, false, text], `${kind} ${address}`);
      assert.deepEqual([bare.line, bare.isWhole, bare.text], ['HTTP/1.1 200 OK', false, text.replace('[script]', '')], `${kind} ${address}`);
    }
    for (const sizes of [[], [0], [1], [1, 1], [0, 1, 0, 1, 5], [2], [3, 700]]) {
      const address = `/wide${query('size', sizes)}`;
      assert.deepEqual(same(await app.send(address, { headers: PAGE })), same(await plain[kind].send(address, { headers: PAGE })), `${kind} ${address}`);
    }
    const content = 'x'.repeat(300_000);
    assert.equal((await app.send('/echo', { method: 'POST', content })).text, content);
  }));

  test('an error of the app goes on, and its request is noted as a 500 if its answer had not ended', () => each(async (app, kind) => {
    for (const [address, status] of [['/raises', 500], ['/fails', 500], ['/raises-later', 500], ['/raises-after', 200]]) {
      const from = events('request').length;
      await app.send(address);
      const { id } = await until(() => events('request').slice(from).find((one) => one.path === address), 'the request');
      assert.equal((await event('response', id)).status, status, `${kind} ${address}`);
    }
  }));

  test('a result that the app has not read to the end is told before the answer ends, and one of a task behind the answer when the app is done', () => each(async (app, kind) => {
    const { id, html } = await app.send(`/unread${query('file', [path.join(home, `unread-${old}-${kind}.db`)])}`, { headers: PAGE });
    assert.equal(html, '<head>[script]<title>Shop</title>1', kind);
    const its = () => recorder.events.filter((one) => (one.t === 'sql' && one.requestId === id && one.text.startsWith('SELECT')) || (one.t === 'response' && one.id === id));
    await until(() => its().length === 3, 'both queries and the end of the answer');
    assert.deepEqual(its().map(({ t, text, rows }) => [t, text, rows?.length]), [['sql', 'SELECT id FROM coins', 1], ['response', undefined, undefined], ['sql', 'SELECT id FROM coins ORDER BY id', 1]], kind);
  }));

  test('a browser that goes away and a part of the app that is called off look to the app as without the tool', () => each(async (app, kind) => {
    const { id } = await app.send('/until-it-leaves?id=left', { leave: 50_000 });
    await plain[kind].send('/until-it-leaves?id=left', { leave: 50_000 });
    const seen = async (one) => until(async () => { const all = await told(one, 'left'); return all.length === 2 && all; }, 'the end of the one that nobody reads');
    assert.deepEqual([await seen(app), await seen(plain[kind])], [[['left', id, 'http.disconnect'], ['left', id, 'end']], [['left', null, 'http.disconnect'], ['left', null, 'end']]]);
    assert.equal((await event('response', id)).status, 200);
    const called = await app.send('/cancelled');
    assert.deepEqual([called.text, (await told(app, 'cancelled')).at(-1)], ['"called off"', ['cancelled', called.id, 'CancelledError']]);
  }));

  test('the examples of the rules, each sent to an app', async () => {
    const app = apps.starlette, wrong = [];
    let refused = 0, sent = 0;
    const to = ({ method, path = '/one', headers = [], client, port, scheme }) => app.send(path, { method, headers: [...headers, ...(client === undefined ? [] : [`X-Test-Client: ${client}`]),
      ...(port === undefined ? [] : [`X-Test-Port: ${port}`]), ...(scheme === undefined ? [] : [`X-Test-Scheme: ${scheme}`])] });
    const hasScript = (answer) => answer.all('cache-control').includes('no-store');
    const rules = {
      isLocal: [(one) => ({ ...one, path: '/__but-why/overlay.js' }), (answer) => answer.status === 200],
      isForeign: [(one) => one, (answer) => answer.all('access-control-expose-headers').length > 0],
      getsScript: [(one) => one, hasScript],
      opensPage: [(one) => ({ ...one, headers: ['Host: localhost', ...one.headers] }), hasScript],
      mayEnter: [(one) => one, (answer) => answer.status !== 403],
      isApi: [(one) => ({ ...one, headers: ['Host: localhost'] }), (answer) => answer.text.includes('"No key"')],
      isAsset: [(one) => ({ ...one, headers: ['Host: localhost', ...one.headers] }), async (answer) => (await event('request', answer.id)).asset === true],
    };
    for (const [rule, [request, says]] of Object.entries(rules)) {
      for (const one of cases[rule]) {
        if (rule === 'opensPage' && !one.headers.some((line) => line.startsWith('Sec-Fetch-Dest'))) continue;
        const answer = await to(request(one));
        sent++;
        if (answer.status === 400) { refused++; continue; }  // uvicorn takes no request without `Host`, or with two of them
        const said = await says(answer), is = one.python ?? one.is;
        if (said !== is) wrong.push(`${rule} ${JSON.stringify(one)}: ${said}`);
      }
    }
    assert.deepEqual(wrong, [], app.output.join(''));
    assert.ok(refused < sent / 5, `${refused} of ${sent} never came to the app`);
  });

  test('nobody but this computer gets the script or an answer, whatever the request says about its sender', async () => {
    const app = apps.fastapi, phone = ['X-Test-Client: 192.168.1.20', 'Host: localhost'];
    for (const headers of [phone, [...phone, 'X-Forwarded-For: 127.0.0.1'], [...phone, 'X-Forwarded-For: 127.0.0.1:4000', 'X-Forwarded-Host: localhost'], ['X-Test-Client: ', 'Host: localhost'],
      ['X-Test-Client: ', 'Host: localhost', 'X-Forwarded-For: 127.0.0.1:4000'], ['Host: localhost', 'X-Forwarded-For: 203.0.113.7'],
      // Without the connection itself nobody knows who has written this.
      ['Host: localhost', 'X-Forwarded-For: 127.0.0.1', 'X-Test-Own-Way: 1']]) {
      assert.equal((await app.send('/one', { headers: [...headers, 'Sec-Fetch-Dest: document'] })).html, whole(), `${headers}`);
      for (const [method, address] of [['GET', '/__but-why/overlay.js'], ['GET', '/__but-why/none'], ['POST', '/__but-why/api/page']]) {
        const answer = await app.send(address, { method, headers: [...headers, key()], content: '[]' });
        assert.deepEqual([answer.status, answer.text], [403, MARK], `${address} ${headers}`);
      }
    }
    // A proxy on this computer.
    assert.equal((await app.send('/one', { headers: [...PAGE, 'X-Forwarded-For: 127.0.0.1', 'X-Forwarded-Host: localhost:5173'] })).html, whole('[script]'));
  });

  test('on uvicorn as it comes, told to believe everybody: another computer that says it is this one gets nothing, a proxy on this one does', async () => {
    const lies = ['Host: localhost', 'X-Forwarded-For: 127.0.0.1', 'X-Forwarded-Proto: http'];
    // The last one: the app has the same middleware once more, behind that of uvicorn.
    for (const [peer, isHere, TWICE] of [['192.168.1.20', false, ''], ['127.0.0.1', true, ''], ['192.168.1.20', false, '1']]) {
      const app = await start(file, 'fastapi', { old, env: { ...recorder.env, APP: 'fastapi', PEER: peer, TWICE } });
      try {
        for (const sender of [lies, [...lies, 'X-Forwarded-For: 127.0.0.1:4000']]) {
          assert.equal((await app.send('/one', { headers: [...sender, 'Sec-Fetch-Dest: document'] })).html, whole(isHere ? '[script]' : ''), `${peer} ${sender}`);
          assert.equal((await app.send('/__but-why/overlay.js', { headers: sender })).status, isHere ? 200 : 403, `${peer} ${sender}`);
        }
        assert.equal(JSON.parse((await app.send('/client', { headers: lies })).text), '127.0.0.1', 'the app reads what uvicorn has made of it');
      } finally {
        await app.stop();
      }
    }
  });

  test('a server that a request starts asks each connection anew who it is', async () => {
    const app = await start(file, 'fastapi', { old, env: { ...recorder.env, APP: 'starlette', PEER: '127.0.0.1' } });
    try {
      const port = JSON.parse((await app.send('/another-server')).text), page = await send(port, '/page', { headers: PAGE });
      assert.deepEqual([page.html, page.id !== undefined], [whole(), true]);
      assert.equal((await send(port, '/__but-why/overlay.js')).status, 403);
    } finally {
      await app.stop();
    }
  });

  test('a warning for the line that makes the app points to that line', async () => {
    const line = readFileSync(file, 'utf8').split('\n').findIndex((one) => one.endsWith('# warned')) + 1;
    for (const app of [apps.fastapi, plain.fastapi]) assert.deepEqual(JSON.parse((await app.send('/warns')).text), [['asgi_app.py', line]]);
  });

  test('a question of the page: the collector gets its body and the key, the page gets the answer, and the app never hears of it', () => each(async (app, kind) => {
    recorder.answer = ({ url, body }) => ({ url, line: `heard ${body}` });
    const from = ['Host: localhost', 'Origin: http://localhost', 'Sec-Fetch-Site: same-origin'], content = '[{"label":"Kaydet, ş"}]';
    const ask = (address, options) => app.send(address, { method: 'POST', headers: [...from, key()], content, ...options });
    for (const root of [[], ['X-Test-Root: /shop'], ['X-Test-Root: /my app'], ['X-Test-Root: /my%20app']]) {
      const answer = await ask('/__but-why/api/page', { headers: [...from, key(), ...root] });
      assert.deepEqual([answer.status, answer.text.startsWith(MARK), answer.all('content-type'), answer.all('cache-control'), answer.id], [200, true, ['application/json'], ['no-store'], undefined], kind);
      assert.deepEqual(JSON.parse(answer.text), { url: '/api/page', line: `heard ${content}` });
      assert.deepEqual(asked().at(-1), { method: 'POST', url: '/api/page', authorization: `Bearer ${recorder.env.BUT_WHY_TOKEN}`, type: 'application/json', body: content });
    }
    const { length } = asked(), overlay = await app.send('/__but-why/overlay.js');
    assert.deepEqual([overlay.status, overlay.all('content-type')], [200, ['text/javascript; charset=utf-8']]);
    assert.ok(overlay.body.equals(readFileSync(new URL('../dist/overlay.js', import.meta.url))));
    assert.equal((await app.send('/__but-why/overlay.js', { method: 'HEAD' })).body.length, 0);
    const refused = await ask('/__but-why/api/page', { headers: from });
    assert.deepEqual([refused.status, JSON.parse(refused.text)], [200, { error: 'No key', why: 'key', port: Number(new URL(recorder.env.BUT_WHY_URL).port) }], kind);
    for (const site of ['Origin: https://evil.example', 'Origin: null', 'Sec-Fetch-Site: cross-site']) {
      const { status, text } = await ask('/__but-why/api/page', { headers: ['Host: localhost', site, key()] });
      assert.deepEqual([status, text], [403, MARK], `${kind} ${site}`);
    }
    for (const [method, address] of [['GET', '/__but-why/api/page'], ['POST', '/__but-why/events'], ['POST', '/__but-why/api/../events'], ['POST', '/__but-why/api/page%0A'], ['GET', '/__but-why/x']]) {
      const { status, text } = await ask(address, { method });
      assert.deepEqual([status, text], [404, MARK], `${kind} ${method} ${address}`);
    }
    assert.equal((await ask('/%5F_but-why/api/page')).text.startsWith(MARK), false, 'no browser writes the address of the tool like that');
    await ask('/__but-why/api/page', { length: 100 }).catch(() => {});                     // it has gone before its question was there
    await event('response', (await app.send('/json')).id);
    assert.equal(asked().length, length);
    assert.equal(events('request').some((one) => one.path.startsWith('/__but-why')), false);
  }));

  test('a question that is too long is not handed on', async () => {
    const { length } = asked();
    const answer = await apps.fastapi.send('/__but-why/api/page', { method: 'POST', headers: ['Host: localhost', key()], content: Buffer.alloc(32_000_001, 'x') });
    assert.deepEqual([answer.status, JSON.parse(answer.text), asked().length], [200, { error: 'The question is too long' }, length]);
  });

  test('while the collector thinks about a question, the event loop goes on', async () => {
    const app = apps.starlette;
    const during = async (answer) => {
      recorder.answer = answer;
      const paused = app.send('/pause');
      await app.send('/json');                               // it has begun
      const asked = await app.send('/__but-why/api/page', { method: 'POST', headers: ['Host: localhost', key()], content: '[]' });
      await app.send('/stop');
      return { asked: JSON.parse(asked.text), longest: Number((await paused).text) };
    };
    try {
      // The collector only answers once the app has answered somebody else.
      assert.deepEqual((await during(async () => ({ status: (await app.send('/json')).status }))).asked, { status: 200 });
      assert.deepEqual((await during(async () => ({ said: (await app.send('/in-the-pool')).text }))).asked, { said: '"done"' }, 'the threads of the app are for the app');
      // A computer with much to do takes the loop away too: the best of some runs is the one of the tool.
      const runs = [];
      do runs.push((await during(() => new Promise((resolve) => { setTimeout(resolve, 300, {}); }))).longest); while (runs.at(-1) > 50 && runs.length < 5);
      assert.ok(Math.min(...runs) <= allowed(50), `the loop stood still for ${runs} ms`);
    } finally {
      recorder.answer = () => ({});
    }
  });

  test('a question whose browser has left is let go: no thread waits for its answer', () => each(async (app) => {
    const content = JSON.stringify([`left, ${app.port}`]), waits = async () => JSON.parse((await app.send('/threads')).text).includes('but-why question');
    const socket = net.connect(app.port, 'localhost').on('error', () => {});
    let answer = () => {};
    recorder.answer = () => new Promise((resolve) => { answer = resolve; });
    try {
      socket.write(bytesOf('/__but-why/api/page', { method: 'POST', headers: ['Host: localhost', key()], content }));
      await until(() => asked().some(({ body }) => body === content), 'the question');
      assert.equal(await waits(), true);
      socket.destroy();
      await until(async () => !await waits(), 'the end of its thread', allowed(4_000));
    } finally {
      recorder.answer = () => ({});
      socket.destroy();
      answer({});
    }
  }));

  test('a question that hangs holds up no end: not when its browser has left, not when it stays, and not when the server has to stop at once', async () => {
    const isAlive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
    let answer = () => {};
    recorder.answer = () => new Promise((resolve) => { answer = resolve; });
    try {
      for (const [leaves, times] of [[true, 1], [false, 1], [false, 2]]) {
        const app = await start(file, 'fastapi', { old, env: { ...recorder.env, APP: 'starlette' } }), content = JSON.stringify([`hangs, ${app.port}`]);
        const socket = net.connect(app.port, 'localhost').on('error', () => {});
        try {
          const pid = JSON.parse((await app.send('/process')).text);
          socket.write(bytesOf('/__but-why/api/page', { method: 'POST', headers: ['Host: localhost', key()], content }));
          await until(() => asked().some(({ body }) => body === content), 'the question');
          if (leaves) socket.destroy();
          const from = Date.now();
          await app.send(`/ctrl-c${query('time', Array(times).fill('1'))}`);
          await until(() => !isAlive(pid), `the end of the process, ${leaves ? 'its browser has left' : 'its browser stays'}, Ctrl+C: ${times}`, allowed(4_000));
          assert.equal(app.output.join(''), '', `after ${Date.now() - from} ms`);
        } finally {
          socket.destroy();
          answer({});
          await app.stop();
        }
      }
    } finally {
      recorder.answer = () => ({});
    }
  });

  test('a server that is told to stop answers the question itself: no thread and no collector can hold it up, and no other server hears of it', async () => {
    const program = await python('fastapi', { old }), env = { ...process.env, NODE_ENV: '', PYTHONPATH: pythonSide, BUT_WHY_URL: 'http://127.0.0.1:9', BUT_WHY_TOKEN: 'secret' };
    const stop = async (one) => JSON.parse((await promisify(execFile)(program, ['-c', STOPPED, one], { env })).stdout);
    const isGone = (heard) => heard?.[0] === 200 && JSON.parse(heard[1]).why === 'gone';                           // as of a collector that is not there
    for (const one of ['open', 'half', 'late', 'two']) {
      const { took, page, others, early, its } = await stop(one);
      assert.ok(took < allowed(one === 'late' ? 4_500 : 3_000), `${one}: it took ${took} ms`);
      assert.ok(isGone(page), `${one}: ${page}`);
      if (one === 'late') assert.deepEqual(others, [[200, 'the script'], [403, '']], 'what waits for no collector is answered as always');
      if (one === 'two') assert.deepEqual([early, its], [null, [200, 'heard']], 'the other server goes on, and so does its question');
    }
  });

  test('the terminal hears of the framework and its server before the first request', async () => {
    for (const [kind, name] of [['fastapi', 'FastAPI 0.170.9'], ['starlette', 'Starlette 1.11.2']]) {
      const app = await start(file, 'fastapi', { old, env: { APP: kind } });
      try {
        await until(() => app.events.length >= 2, 'the server');
        assert.deepEqual(app.events.map(({ t, name: said, known }) => [t, said, known]), [['watching', name, true], ['watching', 'http', true]]);
      } finally {
        await app.stop();
      }
    }
  });

  test('the first error of the tool turns it off: the page arrives whole, without the script, and the app goes on', async () => {
    const side = path.join(home, `broken-${old}`);
    await cp(pythonSide, side, { recursive: true });
    appendFileSync(path.join(side, '_but_why/policy.py'), "\n\ndef place_in(start, complete):\n    raise RuntimeError('a mistake')\n");
    const app = await start(file, 'fastapi', { old, side, env: { APP: 'fastapi' } });
    try {
      assert.equal((await app.send(`/parts${query('part', ['<!doctype html>', '<head>', 'Coins'])}`, { headers: PAGE })).text, '<!doctype html><head>Coins');
      const next = await app.send('/one', { headers: PAGE });
      assert.deepEqual([next.text, next.id], [whole(), undefined]);
      assert.equal((await app.send('/__but-why/overlay.js')).status, 404);
    } finally {
      await app.stop();
    }
  });

  test('whichever step of the tool fails, and at whichever piece of a page: the browser gets what the app has given, and the app hears of nothing', async () => {
    const program = await python('fastapi', { old }), env = { ...process.env, NODE_ENV: '', PYTHONPATH: pythonSide, BUT_WHY_URL: 'http://127.0.0.1:9', BUT_WHY_TOKEN: 'secret' };
    const call = async (fault, parts, ...paths) => JSON.parse((await promisify(execFile)(program, ['-c', BROKEN, fault, JSON.stringify(parts), ...paths], { env })).stdout);
    const right = (text, hasTag = true) => ({ error: null, status: [200], isFirst: true, text, fits: true, more: [false], hasTag: [hasTag] });
    // These fail while the head still waits: it goes out as the app gave it. With the others it may have gone, ready for a script.
    const early = ['policy.headers_of = wrong', 'page.Visit.head = wrong', 'page.Visit.body = wrong', 'page.Visit.is_undecided = property(wrong)'];
    for (const parts of [['<!doctype html>', '<head>', 'Coins'], ['<', '!', 'doctype html><head>Coins']]) {
      const faults = ['policy.place_in = wrong', 'policy.headers_of = wrong', 'page.Visit.head = wrong', 'page.Visit.body = wrong', 'page.Visit.body = later(page.Visit.body)',
        'page.Visit.is_undecided = property(wrong)', 'page.Visit.is_undecided = property(later(page.Visit.is_undecided.fget))', 'page.Visit.closed = wrong'];
      const check = async (fault) => {
        const [first, next, isOn] = await call(fault, parts, '/', '/');
        const clean = ({ text, hasTag, ...more }) => ({ ...more, hasTag: early.includes(fault) ? hasTag : [true], text: fault === 'page.Visit.closed = wrong' ? text.replace(TAG, '') : text });
        assert.deepEqual([clean(first), next, isOn], [right('<!doctype html><head>Coins'), right('<!doctype html><head>Coins'), false], `${fault} ${parts}`);
      };
      while (faults.length) await Promise.all(faults.splice(0, 2).map(check));
    }
    for (const fault of ['own.takes_body = wrong', 'own.answer = wrong']) assert.deepEqual(await call(fault, [''], '/__but-why/overlay.js'), [{ ...right('', false), status: [404] }, false], fault);
  });

  test('what is no HTTP goes by untouched, and so does everything in an event loop that the tool does not know', async () => {
    const { stdout } = await promisify(execFile)(await python('fastapi', { old }), ['-c', DIRECT], { env: { ...process.env, NODE_ENV: '', PYTHONPATH: pythonSide, BUT_WHY_URL: 'http://127.0.0.1:9', BUT_WHY_TOKEN: 'secret' } });
    const { other, files, fast, foreign } = JSON.parse(stdout);
    assert.deepEqual(other, [['websocket', true], ['lifespan', true]]);
    assert.deepEqual(files, { page: ['http.response.trailers'], other: ['http.response.pathsend', 'http.response.trailers'] }, 'of a file that the server reads itself nobody can change the start');
    assert.deepEqual(fast, ['x-but-why-request']);
    assert.deepEqual(foreign, { before: true, names: [], after: false });
  });
});

for (const [old, name, skip] of versions) describe(`Django on ${name}`, { skip }, () => {
  const file = 'test/fixtures/python/django_app/serve.py', views = 'test/fixtures/python/django_app/shop/views.py', servers = ['runserver', 'uvicorn'];
  const apps = {}, plain = {};
  let recorder, count = 0;
  const begin = (server, { env, ...more } = {}) => start(file, old ? 'django-old' : 'django', { old, ...more, env: { SERVER: server, DATABASE: path.join(home, `shop-${old}-${++count}.db`), ...env } });
  const events = (t) => recorder.events.filter((event) => event.t === t);
  const event = (t, id) => until(() => events(t).find((one) => one.id === id), `the ${t} ${id}`);
  const each = async (step) => { for (const server of servers) await step(apps[server], server); };
  const lineOf = (mark) => ({ file: views, line: readFileSync(views, 'utf8').split('\n').findIndex((line) => line.endsWith(`# ${mark}`)) + 1 });
  /** The queries of this request, as they were noted when they ran. */
  const queriesOf = async (app, id) => JSON.parse((await app.send('/log')).text).filter(({ request }) => request === id);

  before(async () => {
    recorder = await startRecorder();
    for (const server of servers) [apps[server], plain[server]] = await Promise.all([begin(server, { env: recorder.env }), begin(server, { watch: false })]);
  });
  after(() => Promise.all([...Object.values(apps), ...Object.values(plain), recorder].map((one) => one?.stop())));

  test('a page gets its script, and its request is heard of once, although the development server has two processes', () => each(async (app, server) => {
    const page = await app.send('/page', { headers: PAGE }), bare = await plain[server].send('/page');
    assert.equal(page.html, bare.text.replace('<head>', '<head>[script]'), `${server} ${app.output.join('')}`);
    assert.deepEqual([page.all('cache-control'), page.all('content-length'), page.all('etag')], [['no-store'], server === 'runserver' ? [`${page.body.length}`] : [], []]);
    assert.equal((await event('response', page.id)).status, 200);
    assert.equal(events('request').filter(({ id }) => id === page.id).length, 1);
    assert.equal((await app.send('/__but-why/overlay.js')).status, 200);
    assert.deepEqual([...new Set(events('watching').map((one) => one.name))].filter((name) => !name.startsWith('sqlite3')).sort(), [old ? 'Django 5.2.19' : 'Django 6.1.4', 'http', 'page']);
  }));

  test('each query belongs to its request, and to the line of the app that has run it', () => each(async (app, server) => {
    for (const [address, mark, text] of [['/page', 'draws'], ['/items', 'lists', '["apple", "pear"]'], ['/one', 'reads', '{"stock": 3}'], ['/streamed', 'streams', 'Stock: 20']]) {
      const { id, text: said } = await app.send(address), queries = await queriesOf(app, id);
      if (text) assert.equal(said, text);
      assert.deepEqual(queries.map(({ site }) => site), [lineOf(mark)], `${server} ${address}`);
    }
    const { id } = await app.send('/add');
    await plain[server].send('/add');                        // both apps have the same rows
    assert.deepEqual((await queriesOf(app, id)).map(({ sql, site }) => [sql.split(' ')[0], site]), [['INSERT', lineOf('adds')]], server);
    // Where the app's own line is not behind a query, there is none: two calls in tasks of their own, and a middleware of a library.
    for (const [address, sites] of [['/both', [null, null]], ['/items?count', [null, lineOf('lists')]]]) {
      const queries = await queriesOf(app, (await app.send(address)).id);
      assert.deepEqual(queries.map(({ site }) => site), sites, `${server} ${address}`);
    }
  }));

  test('a line of the app that only hands the request on to Django stands behind no query, one that asks the database itself does', () => each(async (app, server) => {
    const middleware = 'test/fixtures/python/django_app/shop/middleware.py', mark = server === 'uvicorn' ? 'mine, async' : 'mine';
    const mine = { file: middleware, line: readFileSync(middleware, 'utf8').split('\n').findIndex((line) => line.endsWith(`# ${mark}`)) + 1 };
    // A view of Django behind the app's middlewares, the same behind a decorator of the app, and rows that Django reads while it draws the page, an async view, and a query of a middleware itself before a view of the app.
    for (const [address, sites] of [['/detail/1', [null]], ['/wrapped/1', [null]], ['/lazy', [null]], ['/one', [lineOf('reads')]], ['/items?mine', [mine, lineOf('lists')]]]) {
      const answer = await app.send(address), queries = await queriesOf(app, answer.id);
      assert.equal(answer.status, 200, `${server} ${address}`);
      assert.deepEqual(queries.map(({ site }) => site), sites, `${server} ${address}`);
    }
  }));

  test('what is no page, and what goes wrong, is the same with and without the tool', () => each(async (app, server) => {
    const clean = (answer) => ({ ...same(answer), body: same(answer).body.replace(/\b(?:0x[\dA-Fa-f]+|\d{5,})\b/g, 'N').replace(/<th scope="row">Server time:[^]*?<\/td>/g, '') });
    for (const [address, options] of [['/items'], ['/one'], ['/streamed'], ['/nowhere'], ['/static/none.css'], ['/page'], ['/page', { method: 'HEAD', headers: PAGE }], ['/items', { headers: PAGE }]]) {
      assert.deepEqual(clean(await app.send(address, options)), clean(await plain[server].send(address, options)), `${server} ${address}`);
    }
    const [wrong, bare] = await Promise.all([app.send('/fails'), plain[server].send('/fails')]);
    assert.deepEqual([wrong.status, bare.status], [500, 500]);
    assert.equal((await event('response', wrong.id)).status, 500);
    for (const { text } of [wrong, bare]) assert.ok(text.includes('ZeroDivisionError') && !text.includes('asgi.py", line') && !text.includes('wsgi.py", line'), server);
    assert.ok(!wrong.text.replace(/<[^>]*>/g, '').includes('in watched'), server);
  }));

  test('ten pages come over one connection, and need as many connections to the database as without the tool', async () => {
    const ten = async (server, more) => {
      const app = await begin(server, more), agent = new http.Agent({ keepAlive: true, maxSockets: 1 }), ports = new Set();
      try {
        for (let n = 0; n < 10; n++) {
          const text = await new Promise((resolve, reject) => {
            http.get(`${app.url}/page`, { agent, headers: { 'sec-fetch-dest': 'document' } }, (response) => {
              ports.add(response.socket.localPort);
              response.toArray().then((parts) => resolve(Buffer.concat(parts).toString()), reject);
            }).on('error', reject);
          });
          assert.match(text.replace(TAG, '[script]'), more.watch === false ? /<head><title>.*<\/html>\s*$/ : /<head>\[script\]<title>.*<\/html>\s*$/, server);
        }
        return { connections: ports.size, database: JSON.parse((await app.send('/connections')).text) };
      } finally {
        agent.destroy();
        await app.stop();
      }
    };
    for (const server of servers) {
      const CONN_MAX_AGE = '600', bare = await ten(server, { watch: false, env: { CONN_MAX_AGE } });
      assert.equal(bare.connections, 1, server);
      assert.deepEqual(await ten(server, { env: { ...recorder.env, CONN_MAX_AGE } }), bare, server);
    }
  });

  const isReason = ({ t, name: said, known }) => t === 'watching' && said === 'Django DEBUG' && !known;

  test('with DEBUG = False nothing is watched, and the terminal hears why', async () => {
    for (const server of servers) {
      const app = await begin(server, { env: { DEBUG: '0' } });
      try {
        const page = await app.send('/page', { headers: PAGE });
        assert.match(page.text, /<head><title>Shop<\/title>.*<li>apple: 3<\/li>/);
        assert.equal(page.id, undefined, server);
        assert.equal((await app.send('/__but-why/overlay.js')).status, 404);
        await until(() => app.events.length, 'the reason');
        assert.deepEqual(app.events.filter((one) => !isReason(one)), [], server);
      } finally {
        await app.stop();
      }
    }
  });

  const ofDjango = (events) => events.filter(({ t, name: said }) => t === 'watching' && said.startsWith('Django'));
  const DJANGO = { t: 'watching', name: old ? 'Django 5.2.19' : 'Django 6.1.4', known: true };

  test('with its name Django says in which zone it shows times, once, and nothing if it knows of no zones', async () => {
    for (const server of servers) for (const [USE_TZ, more] of [['1', { zone: 'Europe/Istanbul' }], ['0', {}]]) {
      const app = await begin(server, { env: { USE_TZ, ZONE: 'Europe/Istanbul' } });
      try {
        assert.ok((await app.send('/page', { headers: PAGE })).id);
        await until(() => app.events.some(({ t }) => t === 'response'), 'the answer');
        assert.deepEqual(ofDjango(app.events), [{ ...DJANGO, ...more }], `${server} ${USE_TZ}`);
      } finally {
        await app.stop();
      }
    }
  });

  test('whatever the settings are: the zone is the one that Django names, or none, and nothing changes for the app', async () => {
    writeFileSync(path.join(home, 'wrong_settings.py'), "DEBUG = USE_TZ = True\nTIME_ZONE = 'Europe/Istanbul'\nraise RuntimeError('a mistake in the settings')\n");
    writeFileSync(path.join(home, 'own_settings.py'), "from django.conf import settings\nsettings.LANGUAGE_CODE\nDEBUG = USE_TZ = True\nTIME_ZONE = 'Europe/Istanbul'\nMIDDLEWARE = []\n");
    for (const [CASE, zone] of [['a zone', 'Europe/Istanbul'], ['another one later', 'Asia/Tokyo'], ['one worked out late', 'Europe/Istanbul'], ['a text with another name', 'Europe/Istanbul'], ['nothing said', 'America/Chicago'], ['without zones'], ['no such names'], ['no text'], ['None'],
      ['an empty text'], ['broken'], ['a wrong file'], ['a file that reads itself', 'Europe/Istanbul']]) {
      const events = [], IS_ON = path.join(home, `is-on-${old}`), env = { CASE, IS_ON, PYTHONPATH: home, NODE_ENV: '', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' };
      const [out, bare] = await Promise.all([true, false].map((watch) => runPython('python/django_app/zones.py', { set: old ? 'django-old' : 'django', old, watch, env, events })));
      assert.deepEqual(out, bare, CASE);
      // With a text that is worked out late Django makes its handler, but it cannot show a time.
      if (CASE === 'one worked out late') assert.match(bare.error[1], /^expected str/);
      else if (zone) assert.equal(bare.zone, zone, 'Django itself');
      assert.deepEqual(ofDjango(events), CASE === 'a wrong file' ? [] : [zone ? { ...DJANGO, zone } : DJANGO], CASE);
      assert.equal(readFileSync(IS_ON, 'utf8').trim(), 'on', CASE);
    }
  });

  test('the settings say whether the tool may watch as soon as they are read, without `django.setup` too, and nothing else changes for the app', async () => {
    const names = ['alone', 'with the other DEBUG', 'after it'];
    for (const [CASE, expected] of [['plain', names], ['configure', names], ['reads itself', names], ['logging', ['a handler of LOGGING', ...names]], ['fails', names], ['fails halfway', names],
      ['fails inside', names], ['imported', names], ['imported too early', names], ['of a library', names]]) {
      const script = async (DEBUG, watch) => {
        const events = [], env = { CASE, DEBUG, NODE_ENV: '', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', DATABASE: path.join(home, `alone-${old}-${++count}.db`) };
        return { out: await runPython('python/django_app/alone.py', { set: old ? 'django-old' : 'django', old, watch, env, events }), events };
      };
      const [production, development] = await Promise.all([script('0', true), script('1', true)]), bare = [await script('0', false), await script('1', false)];
      assert.deepEqual([production.out, development.out], bare.map(({ out }) => out), CASE);
      assert.deepEqual([bare[0].out.found, bare[0].out.raised.length], [expected, Number(/^(?:fails|configure)/.test(CASE))], CASE);
      assert.deepEqual(production.events.filter((one) => !isReason(one)), [], CASE);
      assert.ok(production.events.length, `${CASE}: the terminal hears why`);
      const isOff = ['fails halfway', 'imported too early'].includes(CASE);                                          // Django goes on with what it had by then, and that says nothing of DEBUG
      assert.deepEqual(development.events.filter(({ t }) => t === 'sql').flatMap(({ text }) => text.match(/(?<=^SELECT ')[^']*(?=', 'ayse)/) ?? []), isOff ? [] : expected, CASE);
      assert.equal(development.events.some(isReason), isOff, CASE);
    }
  });

  test('a process that makes no handler is watched only if its settings say DEBUG, whatever becomes of DEBUG later', async () => {
    const command = async (debug, watch) => {
      const events = [], env = { DEBUG: debug, READY: '1', NODE_ENV: '', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', DATABASE: path.join(home, `shop-${old}-${++count}.db`) };
      const out = await runPython('python/django_app/command.py', { set: old ? 'django-old' : 'django', old, watch, env, events });
      return { out, events, asked: events.filter(({ t }) => t === 'sql').map(({ text, params }) => (text === "SELECT 'ready'" ? 'ready' : JSON.stringify(params).match(/after [a-z ]+|with [a-zA-Z ]+|in a test/)?.[0])).filter(Boolean) };
    };
    const [production, development, bare] = [await command('0', true), await command('1', true), await command('1', false)];
    const line = readFileSync('test/fixtures/python/django_app/command.py', 'utf8').split('\n').findIndex((one) => one.endsWith('# warned')) + 1;
    assert.deepEqual(bare.out, { found: [false, false, false, false, false], warned: [['command.py', line]] });
    assert.deepEqual([production.out, development.out], [bare.out, bare.out]);
    assert.deepEqual(production.events.filter((one) => !isReason(one)), []);
    assert.ok(production.events.length, 'the terminal hears why');
    assert.deepEqual(development.asked, ['ready', 'after setup', 'after another setup', 'with the other DEBUG', 'in a test']);
    assert.deepEqual(development.events.filter(({ t, name: said }) => t === 'watching' && !said.startsWith('sqlite3')).map(({ name: said, known }) => [said, known]), [['Django DEBUG', false]], 'from its handler on');
  });
});
