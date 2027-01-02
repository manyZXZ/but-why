import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { MARK } from '../dist/shared/page.js';
import { startApp, until } from './support/app.mjs';
import { freePort } from './support/postgres.mjs';
import { noOldPython, noPython, python, pythonSide, runPython } from './support/python.mjs';
import { startRecorder } from './support/recorder.mjs';
import { allowed } from './support/speed.mjs';
import { temporary } from './support/temporary.mjs';

// The promises of http.test.mjs, kept by the Python side for a Flask app: on the server of Python, on Flask's own, and with its debugger.

const PAGE = ['Host: localhost', 'Sec-Fetch-Dest: document'];
// What a browser sends for a page at a name that it does not trust: it leaves out `Sec-Fetch-Dest`.
const OPENED = 'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const TAG = /<script src="\/__but-why\/overlay\.js" data-request="([0-9a-f-]{36})" data-host="([^"]*)"(?: data-door="\d+")?( nonce="[^"]*")?><\/script>/g;
const body = `<title>Shop</title></head><body>${'Coins 20 '.repeat(200)}<p>END</p></body></html>`;
const whole = (script = '') => `<!doctype html><html lang="en"><head>${script}${body}`;
const query = (name, values, more = {}) => `?${new URLSearchParams([...Object.entries(more), ...values.map((value) => [name, value])])}`;
const cases = JSON.parse(readFileSync(new URL('fixtures/page-cases.json', import.meta.url), 'utf8'));

/** An app under the tool, or without it. `server` is what it runs on, see wsgi_app.py. */
async function start(server, { old, watch = true, side = pythonSide, env } = {}) {
  const app = await startApp([await python('flask', { old }), 'test/fixtures/python/wsgi_app.py'], { env: { NODE_OPTIONS: '', NODE_ENV: '', PYTHONUTF8: '1', PYTHONHASHSEED: '0',
    PYTHONDONTWRITEBYTECODE: '1', WERKZEUG_DEBUG_PIN: 'off', PYTHONPATH: watch ? side : '', SERVER: server, ...env } });
  const port = Number(new URL(app.url).port);
  return { ...app, port, send: (address, options) => send(port, address, options) };
}

/** One request, byte by byte as it is given. `head`, `first` and `last`: when the head, the first of the content and the end came, in ms.
 * `leave`: goes away after so many bytes. `waits`: sends less than it has said, and keeps the connection. */
function send(port, address, { method = 'GET', headers = ['Host: localhost'], content = '', length = Buffer.byteLength(content), leave = Infinity, waits = false } = {}) {
  return new Promise((resolve, reject) => {
    const parts = [], began = Date.now();
    let head = 0, first = 0;
    const lines = [...headers, ...(length ? [`Content-Length: ${length}`] : []), 'Connection: close'];
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(Buffer.concat([Buffer.from(`${method} ${address} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`, 'latin1'), Buffer.from(content)]));
      if (length > Buffer.byteLength(content) && !waits) socket.end();
    });
    socket.setTimeout(allowed(20_000), () => socket.destroy(new Error(`no answer: ${method} ${address}`)));
    socket.on('data', (part) => {
      parts.push(part);
      const all = Buffer.concat(parts), end = all.indexOf('\r\n\r\n');
      if (end > 0) head ||= Date.now() - began;
      if (end > 0 && all.length > end + 4) first ||= Date.now() - began;
      if (all.length >= leave) socket.resetAndDestroy();
    }).on('error', (error) => { if (!parts.length) reject(error); }).on('close', () => resolve({ ...read(Buffer.concat(parts)), head, first, last: Date.now() - began }));
  });
}

function read(raw) {
  const end = raw.indexOf('\r\n\r\n'), [line, ...lines] = raw.subarray(0, end).toString('latin1').split('\r\n');
  const headers = lines.map((one) => [one.slice(0, one.indexOf(':')).toLowerCase(), one.slice(one.indexOf(':') + 1).trim()]);
  const all = (name) => headers.filter(([one]) => one === name).map(([, value]) => value);
  let rest = raw.subarray(end + 4);
  const isInPieces = all('transfer-encoding').includes('chunked'), pieces = [];
  while (isInPieces && rest.length) {
    const at = rest.indexOf('\r\n'), size = Number.parseInt(rest.subarray(0, at).toString(), 16);
    if (!size) break;
    pieces.push(rest.subarray(at + 2, at + 2 + size));
    rest = rest.subarray(at + 4 + size);
  }
  const content = isInPieces ? Buffer.concat(pieces) : rest;
  return { status: Number(line.split(' ')[1]), line, headers, all, id: all('x-but-why-request')[0], body: content, text: content.toString(), html: content.toString().replace(TAG, '[script]'),
    length: Number(all('content-length')[0]) };
}

for (const [old, name, skip] of [[false, 'the newest Python', noPython], [true, 'the oldest Python', noOldPython]]) describe(name, { skip }, () => {
  const servers = ['wsgiref', 'validated', 'werkzeug', 'debug'];
  const apps = {}, plain = {};
  let recorder;
  const events = (t) => recorder.events.filter((event) => event.t === t);
  const event = (t, id) => until(() => events(t).find((one) => one.id === id), `the ${t} ${id}`);
  const each = async (step) => { for (const server of servers) await step(apps[server], server); };
  /** What a few lines of Python print that use the tool without an app. */
  const inside = async (code, input) => JSON.parse(execFileSync(await python('none', { old }), ['-I', '-c', `import json, sys\nsys.path.insert(0, sys.argv[1])\n${code}`, pythonSide],
    { input: JSON.stringify(input), encoding: 'utf8' }));

  before(async () => {
    recorder = await startRecorder();
    for (const server of servers) [apps[server], plain[server]] = await Promise.all([start(server, { old, env: recorder.env }), start(server, { old, watch: false })]);
  });
  after(() => Promise.all([...Object.values(apps), ...Object.values(plain), recorder].map((one) => one?.stop())));

  test('every answer has an id, and the collector hears of the request and of its answer under it', () => each(async (app, server) => {
    for (const [address, path, status] of [['/json?id=u1', '/json', 200], ['/flask/p%C3%A4ge', '/flask/p%C3%A4ge', 200], ['/a%20b/%3Fc;d', '/a%20b/%3Fc;d', 404], ['/etag', '/etag', 200]]) {
      const answer = await app.send(address);
      assert.match(answer.id ?? '', /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/, `${server} ${address} ${app.output.join('')}`);
      assert.deepEqual([(await event('request', answer.id)).method, (await event('request', answer.id)).path, (await event('response', answer.id)).status], ['GET', path, status], server);
    }
    const answer = await app.send('/exposing');
    assert.deepEqual([answer.all('x-but-why-request').length, answer.all('access-control-expose-headers')], [1, ['X-Total']], 'the id of a server behind it gives way');
    assert.deepEqual((await app.send('/exposing', { headers: ['Host: localhost', 'Origin: http://localhost:5173'] })).all('access-control-expose-headers'), ['X-Total, x-but-why-request']);
    assert.deepEqual((await app.send('/json', { headers: ['Host: localhost', 'Origin: http://localhost:5173'] })).all('access-control-expose-headers'), ['x-but-why-request']);
    assert.equal((await app.send('/json', { headers: ['X-Test-Script: /shop', 'Host: localhost'] }).then(({ id }) => event('request', id))).path, '/shop/json');
    assert.deepEqual([(await event('request', (await app.send('/json', { headers: ['Host: localhost', 'Sec-Fetch-Dest: image'] })).id)).asset], [true]);
  }));

  test('the script stands right behind <head>, or before the first tag of a page without one, once, however the app gives its content', () => each(async (app, server) => {
    for (const [parts, expected] of [
      [['<!doctype html><html><head><title>x</title></head></html>'], '<!doctype html><html><head>[script]<title>x</title></head></html>'],
      [['<!doctype html><html><he', 'ad><title>x</title></head></html>'], '<!doctype html><html><head>[script]<title>x</title></head></html>'],
      [['', '\n<!DOC', 'TYPE html>\n<html lang="tr">', '', '<HEAD data-a="x>y"><title>ş</title>'], '\n<!DOCTYPE html>\n<html lang="tr"><HEAD data-a="x>y">[script]<title>ş</title>'],
      [['<!doctype html>\n<h1>Coins 20</h1>', '<head>'], '<!doctype html>\n[script]<h1>Coins 20</h1><head>'],
      [['<!doctype html><!-- never closed <head>'], '<!doctype html>[script]<!-- never closed <head>'],
      [['<!doctype html>', '<!-- never closed <head>'], '<!doctype html>[script]<!-- never closed <head>'],
      [[...'<!doctype html>\n<!--><!-- a -> b --!>\n<HTML lang="a>b"><!-- c --><HEAD x>', '<title>x</title>'], '<!doctype html>\n<!--><!-- a -> b --!>\n<HTML lang="a>b"><!-- c --><HEAD x>[script]<title>x</title>'],
      [[...'<!-- a --><html><!-- b --><p>x'], '<!-- a -->[script]<html><!-- b --><p>x'],
      [[''], ''],
      [['', ''], ''],
    ]) {
      for (const way of ['/parts', '/counted', '/written']) {
        const answer = await app.send(way + query('part', parts), { headers: PAGE });
        assert.equal(answer.html, expected, `${server} ${way} ${JSON.stringify(parts)} ${app.output.join('')}`);
      }
    }
    for (const way of ['/one', '/length', '/cookies', '/html-file', '/flask/page', '/flask/file']) {
      const answer = await app.send(way, { headers: PAGE });
      assert.equal(answer.html, whole('[script]'), `${server} ${way}`);
      if (answer.length) assert.equal(answer.length, answer.body.length, `${server} ${way}`);
      if (way === '/cookies') assert.deepEqual(answer.all('set-cookie'), ['a=1', 'b=2']);
    }
    assert.match((await app.send('/flask/stream', { headers: PAGE })).html, /^<!doctype html><html><head>\[script\][\da-f-]{36}$|^<!doctype html><html><head>\[script\]None$/);
    // `wsgiref` takes the length of an answer from a list with one piece.
    if (server === 'wsgiref') assert.ok((await app.send('/one', { headers: PAGE })).length > whole().length);
  }));

  test('a page that does not come to its first tag is held back up to a limit, and a slow one goes on piece by piece', async () => {
    const app = apps.werkzeug, long = `<!-- ${'x'.repeat(1_000)}`;
    const answer = await app.send(`/parts${query('part', Array.from({ length: 30 }, () => long))}`, { headers: PAGE });
    assert.equal(answer.html, `[script]${long.repeat(30)}`, 'never clear');
    // Then the app sleeps for a second: what the browser already has came that much before the end.
    const slow = (part, times = 1) => app.send(`/slow${query('part', [part], { times })}`, { headers: PAGE });
    const page = await slow('<!doctype html><html><head><title>');
    assert.equal(page.html, '<!doctype html><html><head>[script]<title>Shop</title>');
    assert.ok(page.last - page.first > 500, `the first piece came after ${page.first} ms, the end after ${page.last} ms`);
    const never = await slow('<!-- ', 25_000);
    assert.ok(never.html.startsWith('[script]<!-- ') && never.last - never.first > 500, `the limit: ${never.first} ms, the end: ${never.last} ms`);
    const held = await slow('<!doctype html>');
    assert.equal(held.html, '<!doctype html>[script]Shop</title>');
    assert.ok(held.last - held.head > 500, `the head came after ${held.head} ms, the end after ${held.last} ms`);
  });

  test('a start in many small pieces is not read again with each of them', async () => {
    for (const part of ['<!-- xxxxx', '<!-- a -->', '<!-- <p>  ']) {
      const { html, last } = await apps.werkzeug.send(`/slow${query('part', [part], { times: 9_900 })}`, { headers: PAGE });
      assert.equal(html, part === '<!-- a -->' ? `${part.repeat(9_900)}[script]Shop</title>` : `[script]${part.repeat(9_900)}Shop</title>`);
      assert.ok(last < allowed(4_000), `${part}: ${last} ms, one second of it asleep`);
    }
  });

  test('the examples of the place for the script, each byte by byte', async () => {
    const all = cases.placeIn.map(({ start, rest = '', complete, is, then, python = is }) => ({ text: start + (python === null ? rest : ''), last: complete || python === null, place: python ?? then ?? null }))
      .filter(({ text, place }) => text && place !== null);
    assert.ok(all.length > 40, `${all.length} of ${cases.placeIn.length}`);
    assert.deepEqual(await inside(`
from _but_why.page import Visit
wrong = []
for one in json.load(sys.stdin.buffer):
    visit, text = Visit('GET', '/', [('Host', 'localhost'), ('Sec-Fetch-Dest', 'document')], '127.0.0.1', 3000, 'http'), one['text'].encode('latin-1')
    untouched = [('content-type', 'text/html'), ('content-length', str(len(text)))]
    visit.head(200, untouched)
    tag, page, instead = visit.tag, b'', None
    for n in range(len(text)):
        page += visit.body(text[n:n + 1], one['last'] and n == len(text) - 1)
        instead = instead or visit.instead
    at = one['place']
    right = (text, True) if at == 'never' else (text[:at] + tag + text[at:], False)
    if (page, bool(instead and untouched[1] in instead)) != right:
        wrong.append([one, page.decode('latin-1')])
print(json.dumps(wrong))`, all), []);
  });

  test('a page in UTF-16 that says it is in UTF-8 is the same with and without the tool, in whatever pieces it comes', () => each(async (app, server) => {
    for (const sizes of [[], [1], [0, 1, 0, 1], [2], [0], [1, 500]]) {
      for (const way of ['', '&list=1', '&write=1']) {
        const address = `/wide${query('size', sizes)}${way}`, answer = await app.send(address, { headers: PAGE }), bare = await plain[server].send(address, { headers: PAGE });
        const seen = ({ line, headers, body }) => ({ line, headers: headers.filter(([name]) => !['date', 'x-but-why-request'].includes(name)), body: body.toString('latin1') });
        assert.deepEqual(seen(answer), seen(bare), `${server} ${address}`);
        assert.deepEqual([answer.all('x-but-why-request').length, answer.all('etag'), answer.length], [1, ['"w1"'], answer.body.length], `${server} ${address}`);
      }
    }
  }));

  const lengthOf = (answer) => answer.all('content-length');
  /** What stands at the end of a page that got no script, although its head had gone out with the length of one: nothing that a browser shows. */
  const isNothing = (rest, encoding = 'utf-8') => /^<!--(?!.*(?:-->|--!>))/s.test(new TextDecoder(encoding).decode(rest));

  test('where the app says how long its page is, the page with the script says it too', () => each(async (app, server) => {
    for (const parts of [[whole()], ['', '<!doctype html><html lang="en">', `<head>${body}`], [...whole().slice(0, 40), whole().slice(40)], ['<!doctype html>', '<p>şeker</p>']]) {
      for (const how of ['', 'list', 'write']) {
        for (const wrong of [0, -3, 7]) {                    // the app may be wrong: then the page is as wrong as without the tool
          const text = parts.join(''), address = `/said${query('part', parts, { how, length: Buffer.byteLength(text) + wrong })}`;
          const answer = await app.send(address, { headers: PAGE }), [script] = answer.text.match(TAG) ?? [''], what = `${server} ${how} ${wrong} ${parts.length}`;
          assert.equal(answer.text.replace(script, ''), text, what);
          assert.ok(script, what);
          assert.deepEqual(lengthOf(answer), [`${answer.body.length + wrong}`], what);
        }
      }
    }
    for (const address of ['/length', '/cookies', '/html-file']) {
      const answer = await app.send(address, { headers: PAGE });
      assert.deepEqual([answer.html, lengthOf(answer)], [whole('[script]'), [`${answer.body.length}`]], `${server} ${address}`);
    }
  }));

  test('a middleware that changes the page finds the length under the name that the app has given it', () => each(async (app, server) => {
    for (const how of ['others', 'dict', 'missing']) {
      for (const address of ['/length', '/flask/page', '/one']) {
        const answer = await app.send(address, { headers: [...PAGE, `X-Test-Foot: ${how}`] }), what = `${server} ${how} ${address}`;
        assert.deepEqual([answer.html, lengthOf(answer)], [whole('[script]') + (how === 'missing' ? '' : '<!-- foot -->'), [`${answer.body.length}`]], what);
      }
    }
  }));

  test('the length keeps its name and its place among the headers', async () => {
    assert.deepEqual(await inside(`
from _but_why.page import Visit
visit = Visit('GET', '/', [('Host', 'localhost'), ('Sec-Fetch-Dest', 'document')], '127.0.0.1', 3000, 'http')
headers = visit.head(200, [('Content-Type', 'text/html'), ('ETag', '"v1"'), ('CONTENT-length', '5'), ('Set-Cookie', 'a=1')], True)
print(json.dumps([[name for name, _ in headers], int(headers[1][1]) - len(visit.tag)]))`, null), [['Content-Type', 'CONTENT-length', 'Set-Cookie', 'x-but-why-request', 'cache-control'], 5]);
  });

  test('a part of a page gets no script, and who opens the page gets the whole one', () => each(async (app, server) => {
    const part = ['Range: bytes=10-19'], seen = ({ line, text, all }) => [line, text, ...['content-length', 'content-range', 'content-type'].map(all)];
    const answer = await app.send('/flask/file', { headers: [...PAGE, ...part] }), other = await app.send('/flask/file', { headers: ['Host: localhost', ...part] });
    assert.deepEqual([answer.status, answer.html, answer.all('content-range'), lengthOf(answer)], [200, whole('[script]'), [], [`${answer.body.length}`]], server);
    assert.deepEqual([other.status, seen(other)], [206, seen(await plain[server].send('/flask/file', { headers: part.concat('Host: localhost') }))], server);
    // An app may give a part without being asked for one.
    assert.deepEqual(seen(await app.send('/policy?status=206', { headers: PAGE })), seen(await plain[server].send('/policy?status=206', { headers: PAGE })), server);
    const names = async (headers) => Object.keys(JSON.parse((await app.send('/headers', { headers: [...headers, ...part, 'If-Range: "v1"'] })).text)).filter((name) => name.endsWith('RANGE'));
    assert.deepEqual([await names(PAGE), await names(['Host: localhost'])], [[], ['HTTP_IF_RANGE', 'HTTP_RANGE']], server);
  }));

  test('an error of the app before the first byte is the same with and without the tool, also if a length was said', () => each(async (app, server) => {
    for (const address of ['/raises-later?length=50', '/said?length=50&part=']) {
      const [answer, bare] = [await app.send(address, { headers: PAGE }), await plain[server].send(address, { headers: PAGE })];
      assert.deepEqual([answer.status, answer.text], [bare.status, bare.text], `${server} ${address}`);
    }
  }));

  test('no length comes from the tool where the app says none, or none that it can add to, and an empty page stays empty', () => each(async (app, server) => {
    for (const length of [[], ['abc'], ['-5'], ['+5'], ['1_0'], ['1 0'], [`${whole().length}`, `${whole().length}`], ['9'.repeat(5_000)]]) {
      const answer = await app.send(`/said${query('part', [whole().slice(0, 50), whole().slice(50)])}${length.map((one) => `&length=${encodeURIComponent(one)}`).join('')}`, { headers: PAGE });
      assert.deepEqual([answer.html, lengthOf(answer)], [whole('[script]'), []], `${server} ${length}`);
    }
    for (const address of ['/said?length=0', '/said?length=0&part=', '/said?length=0&part=&how=list', '/said?length=0&part=&part=&how=write']) {
      const answer = await app.send(address, { headers: PAGE }), bare = await plain[server].send(address, { headers: PAGE });
      assert.deepEqual([answer.text, lengthOf(answer)], ['', lengthOf(bare)], `${server} ${address}`);
    }
    for (const address of ['/length', `/said?length=50&how=list&part=${encodeURIComponent('<p>Coins')}`]) {
      const options = { method: 'HEAD', headers: PAGE };
      assert.deepEqual(lengthOf(await app.send(address, options)), lengthOf(await plain[server].send(address, options)), `${server} HEAD ${address}`);
    }
  }));

  test('a page that gets no script after all never has the length of one, also when something in between takes no other head', () => each(async (app, server) => {
    for (const host of ['localhost', 'localhost:80']) {      // one of the two scripts has an odd number of bytes, which no text in UTF-16 has
      for (const way of ['', '&list=1', '&write=1', '&size=1', '&size=1&size=500&write=1', '&size=0&size=900', '&size=500&file=1']) {
        const answer = await app.send(`/wide?${way}`, { headers: [`Host: ${host}`, PAGE[1], 'X-Test-Once: 1'] }), page = (await plain[server].send('/wide')).body;
        assert.deepEqual(answer.body.subarray(0, page.length), page, `${server} ${way}`);
        assert.ok(isNothing(answer.body.subarray(page.length), 'utf-16le'), `${server} ${way}`);
        assert.deepEqual(lengthOf(answer), [`${answer.body.length}`], `${server} ${way}`);
      }
    }
  }));

  test('the script carries the id of the request, the name that it called the server by, and the nonce of the page', async () => {
    const app = apps.werkzeug, of = (answer) => [...answer.text.matchAll(TAG)].map((one) => one.slice(1));
    const answer = await app.send('/one', { headers: ['Host: Shop.localhost:3000', 'Sec-Fetch-Dest: document'] });
    assert.deepEqual(of(answer), [[answer.id, 'shop.localhost:3000', undefined]]);
    assert.ok(answer.text.includes(` data-door="${new URL(recorder.env.BUT_WHY_URL).port}"`));
    const under = (policies, more, headers = PAGE) => app.send(`/policy${query('is', policies, { status: 200, ...more })}`, { headers });
    const strict = await under(["script-src 'nonce-a' 'nonce-b'", "script-src 'nonce-b' 'nonce-c'; connect-src 'self'"]);
    assert.deepEqual([of(strict)[0][2], strict.text.includes('data-door')], [' nonce="b"', false]);
    assert.equal((await under(["default-src 'none'"])).html, whole());
    assert.equal((await under(['default-src https:'])).html, whole());
    assert.equal((await under(['default-src https:'], {}, [...PAGE, 'X-Forwarded-Proto: https'])).html, whole('[script]'));
    assert.equal((await under(['default-src https:'], {}, [...PAGE, 'X-Test-Scheme: https'])).html, whole('[script]'));
  });

  test('a page that the browser has kept comes again, with the script and without its ETag, and the app finds the removed headers nowhere', () => each(async (app, server) => {
    const kept = ['If-None-Match: "v1"', 'If-Modified-Since: Sun, 27 Dec 2026 10:00:00 GMT'];
    for (const way of ['/etag', '/flask/page']) {
      assert.equal((await plain[server].send(way, { headers: [...PAGE, ...kept] })).status, 304, `${server} ${way}`);
      assert.equal((await app.send(way, { headers: ['Host: localhost', ...kept] })).status, 304, `${server} ${way}`);
      const answer = await app.send(way, { headers: [...PAGE, ...kept] });
      assert.deepEqual([answer.status, answer.html], [200, whole('[script]')], `${server} ${way}`);
      assert.deepEqual(['etag', 'last-modified', 'cache-control'].map(answer.all), [[], [], ['no-store']]);
    }
    const names = ['HTTP_ACCEPT_ENCODING', 'HTTP_IF_MODIFIED_SINCE', 'HTTP_IF_NONE_MATCH', 'HTTP_X_LAST'];
    const seen = async (headers) => Object.keys(JSON.parse((await app.send('/headers', { headers: [...headers, ...kept, 'Accept-Encoding: gzip', 'X-Last: here'] })).text)).filter((name) => names.includes(name));
    assert.deepEqual([await seen(PAGE), await seen(['Host: localhost'])], [['HTTP_X_LAST'], names]);
    assert.equal((await app.send('/gzip', { headers: [...PAGE, 'Accept-Encoding: gzip'] })).html, whole('[script]'));
    assert.equal(gunzipSync((await app.send('/always-gzip', { headers: PAGE })).body).toString(), whole());
  }));

  test('what is no page, and what goes wrong, is the same with and without the tool', () => each(async (app, server) => {
    const seen = async (one, address, options) => {
      const { line, headers, body } = await one.send(address, options);
      // With the debugger this one is an empty page, and no page is kept by the browser.
      const others = ['date', 'x-but-why-request', ...(address === '/raises-later' ? ['cache-control'] : [])];
      return { line, headers: headers.filter(([name]) => !others.includes(name)), body: body.toString('latin1') };
    };
    const ways = ['/json', '/attachment', '/always-gzip', '/file', '/flask/form', '/nowhere', '/inner', '/nothing', '/not-a-list', '/not-text', '/no-bytes', '/raises',
      '/raises-later', '/raises-later?part=Coins', '/again', '/again?part=Coins', '/again?part=&part=<!doc', '/anew'];
    for (const address of ways) {
      // A page would be another one: with the script. For one that breaks off see the next test.
      const isPage = /^\/(?:nothing|no-bytes|not|raises-later\?|again|anew|nowhere|flask)/.test(address);
      for (const options of [{}, ...(isPage ? [] : [{ headers: PAGE }]), { method: 'HEAD', headers: PAGE }, { method: 'POST', content: 'a=1&b=2', headers: ['Host: localhost', 'Content-Type: application/x-www-form-urlencoded'] }]) {
        if (server === 'debug' && address === '/raises') continue;             // its page has marks of its own, see below
        assert.deepEqual(await seen(app, address, options), await seen(plain[server], address, options), `${server} ${options.method ?? 'GET'} ${address}`);
      }
    }
    for (const address of ['/one', '/counted?part=a&part=b', '/flask/page', '/flask/file']) {
      for (const options of [{}, { method: 'HEAD', headers: PAGE }, { headers: ['Host: localhost', 'Sec-Fetch-Dest: iframe', OPENED] }]) {
        assert.deepEqual(await seen(app, address, options), await seen(plain[server], address, options), `${server} ${options.method ?? 'GET'} ${address}`);
      }
    }
  }));

  test('an error in the middle of a page: what the app has given before it arrives, as without the tool', () => each(async (app, server) => {
    for (const address of ['/raises-later', '/raises-written', '/raises-written?none=1']) {
      for (const part of ['<!doctype html>', '\n', '<']) {
        const from = `${address}${address.includes('?') ? '&' : '?'}${new URLSearchParams({ part })}`;
        const [answer, bare] = [await app.send(from, { headers: PAGE }), await plain[server].send(from, { headers: PAGE })];
        assert.deepEqual([bare.status, bare.text], [200, part], `${server} ${from}`);
        assert.deepEqual([answer.status, answer.html.replace('[script]', '')], [200, part], `${server} ${from}`);
        assert.ok(answer.html.includes('[script]'), `${server} ${from}`);
        assert.equal((await event('response', answer.id)).status, server === 'debug' ? 200 : 500, `${server} ${from}`);
      }
    }
    if (server === 'debug') return;
    assert.equal((await app.send(`/raises-written${query('part', ['<'])}`, { headers: [...PAGE, 'X-Test-Broken: 1'] })).text, 'LookupError', 'not the error of a write');
  }));

  test('the traceback of an error that had to wait for the start of a page shows the steps of the tool once', async () => {
    // Werkzeug's server leaves out what its error page does. The one of Python writes all of it.
    for (const [server, steps] of [['wsgiref', 1], ['werkzeug', undefined]]) {
      const { output } = apps[server], { length } = output;
      await apps[server].send('/raises-later?part=%3C', { headers: PAGE });
      const said = await until(() => /LookupError: no such shop/.test(output.slice(length).join('')) && output.slice(length).join(''), 'the traceback');
      assert.deepEqual([said.match(/in raises_later/g)?.length, said.match(/in __next__/g)?.length, said.match(/in _run/g)], [1, steps, null], said);
    }
  });

  test('a server that closes an answer before it has heard of the error in it: what the app had at hand is let go', async () => {
    const code = `
import gc, weakref
from _but_why.wsgi import watch_wsgi
gc.disable()
held = []
class Basket: pass
class App:
    @watch_wsgi
    def __call__(self, environ, start_response):
        basket = Basket()
        held.append(weakref.ref(basket))
        start_response('200 OK', [('Content-Type', 'text/html')])
        yield b'<'
        raise LookupError('no such shop')
environ = {'REQUEST_METHOD': 'GET', 'PATH_INFO': '/', 'SERVER_PORT': '80', 'REMOTE_ADDR': '127.0.0.1', 'HTTP_HOST': 'localhost', 'HTTP_SEC_FETCH_DEST': 'document'}
answer = App()(environ, lambda status, headers, error=None: held.append)
part, before = next(answer), held[0]() is None
answer.close()
print(json.dumps([part.decode(), before, held[0]() is None]))`;
    const [part, ...isGone] = await inside(code);
    assert.deepEqual([part.replace(TAG, '[script]'), ...isGone], ['[script]<', false, true]);
  });

  test('a warning points to the line of the app, also when the tool stands in between', () => each(async (app, server) => {
    const [watched, bare] = (await Promise.all([app, plain[server]].map((one) => one.send('/warns', { headers: ['Host: localhost', 'X-Test-Warns: 1'] })))).map(({ text }) => JSON.parse(text));
    assert.deepEqual(bare.map((one) => one.length), [1, 1, 1, 1], server);
    assert.equal(bare[0][0][0], 'wsgi_app.py');
    assert.deepEqual(watched, bare, server);
  }));

  test('a page that begins anew, after nothing of it has gone out: only the second head counts', () => each(async (app, server) => {
    const answer = await app.send('/again', { headers: PAGE });
    assert.deepEqual([answer.status, answer.text, answer.length, answer.all('x-but-why-request').length], [500, 'null', 4, 1], server);
    assert.equal((await event('response', answer.id)).status, 500);
    // A part of it was given, and held back: the server refuses a second head, as it would without the tool.
    const late = await app.send(`/again${query('part', ['<!doc'])}`, { headers: PAGE });
    assert.deepEqual([late.status, late.html], [200, '[script]<!doc'], server);
  }));

  test('an error of the app goes on, and its request is noted as a 500', () => each(async (app, server) => {
    for (const address of ['/raises', '/raises-later', '/raises-later?part=Coins', '/flask/error']) {
      const from = events('request').length;
      await app.send(address);
      const { id } = await until(() => events('request').slice(from).find((one) => one.path === address.split('?')[0]), 'the request');
      // Werkzeug's debugger hides an error that comes after the head: then the browser gets a 200.
      assert.equal((await event('response', id)).status, server === 'debug' && address.startsWith('/raises-later') ? 200 : 500, `${server} ${address}`);
    }
    assert.ok(app.output.join('').includes('LookupError: no such shop'), server);
  }));

  test('the page that Werkzeug makes of an error is the same with the tool, but for the script', async () => {
    // Its own marks for the lines and for who may ask it, which are others in every process.
    const same = (answer) => answer.html.replace(/\d{6,}/g, 'N').replace(/SECRET = "\w+"/g, 'SECRET');
    for (const address of ['/flask/error', '/raises']) {
      const [watched, bare] = await Promise.all([apps.debug.send(address, { headers: ['Host: localhost'] }), plain.debug.send(address)]);
      assert.deepEqual([watched.status, bare.status], [500, 500]);
      assert.equal(same(watched), same(bare), address);
      assert.match(watched.text, /ZeroDivisionError|LookupError/);
      assert.ok(!watched.text.includes('_but_why'), address);
    }
    assert.match((await apps.debug.send('/flask/error', { headers: PAGE })).html, /<head>\[script\]/);
  });

  test('the error pages of Werkzeug and Django show no step of the tool, wherever it stands in between, and the error, the log and what Python writes are not touched', async () => {
    for (const [KIND, set] of [['flask', 'flask'], ['fastapi', 'fastapi'], ['django', old ? 'django-old' : 'django']]) {
      const [watched, bare] = await Promise.all([true, false].map((watch) => runPython('python/traces.py', { set, old, watch, env: { KIND, NODE_ENV: '', PYTHONUTF8: '1' } })));
      assert.deepEqual(Object.keys(watched), Object.keys(bare));
      for (const [name, { page, same, logged, python: all }] of Object.entries(watched)) {
        assert.deepEqual([name, page, same, logged], [name, bare[name].page, bare[name].same, true], KIND);
        assert.ok(all.length > bare[name].python.length, `${KIND}, ${name}: the tool stands in between, and hides that nowhere else`);
      }
    }
  });

  test('two requests at once: each step of the app runs in its own request, also while its content is read and closed', () => each(async (app, server) => {
    const two = await Promise.all([app.send('/waits'), app.send('/waits')]);
    for (const { id, text } of two) assert.equal(text, `${id}\n`.repeat(3), server);
    assert.notEqual(two[0].id, two[1].id);
    const { id, text } = await app.send('/thread');
    assert.deepEqual(JSON.parse(text), [id, null], 'a thread that the app starts by itself belongs to no request');
    const page = await app.send('/flask/page');
    const streamed = await app.send('/told?id=whole&parts=2');
    assert.deepEqual(streamed.text.split('\n').map((line) => line.trim()), [streamed.id, streamed.id, ''], server);
    const closed = async (name, one = app) => JSON.parse((await one.send('/closed')).text).filter(([of]) => of === name).map(([, request]) => request);
    assert.deepEqual([await closed('whole'), (await closed('page')).filter((id) => id === page.id)], [[streamed.id], [page.id]], `${server}: once`);

    // The browser goes away in the middle. Werkzeug's own server does not tell an app, but lets go of what it has.
    await plain[server].send('/told?id=left&parts=40', { leave: 50_000 });
    for (const [address, times] of [['/told?id=left&parts=40', server === 'werkzeug' ? 0 : 1], ['/generated', 1]]) {
      const name = /left|generated/.exec(address)[0], { id } = await app.send(address, { leave: 50_000 });
      assert.equal((await event('response', id)).status, 200, `${server} ${address}`);
      assert.deepEqual(await closed(name), times ? [id] : [], `${server} ${address}`);
      if (name === 'left') await until(async () => (await closed(name, plain[server])).length === times, 'the same without the tool');
    }
  }));

  test('a result that the app has not read to the end is told before its request ends', () => each(async (app, server) => {
    const { id } = await app.send('/unread');
    await event('response', id);
    const told = recorder.events.filter((one) => one.id === id || one.requestId === id);
    assert.deepEqual(told.map(({ t }) => t), ['request', 'sql', 'response'], server);
    assert.deepEqual([told[1].text, told[1].rows.length, told[1].rowCount], ['SELECT name FROM item', 1, null], server);
  }));

  test('a file is closed once, and its request has an end', () => each(async (app, server) => {
    const closed = async () => JSON.parse((await app.send('/closed')).text).filter(([name]) => name === 'file').map(([, id]) => id), from = (await closed()).length, ids = [];
    for (const [address, headers] of [['/file', PAGE], ['/html-file', ['Host: localhost']], ['/html-file', PAGE]]) {
      const answer = await app.send(address, { headers });
      assert.equal((await event('response', answer.id)).status, 200);
      ids.push(answer.id);
    }
    assert.deepEqual((await closed()).slice(from), ids, server);
  }));

  test('the examples of the rules, each sent to an app', async () => {
    const app = apps.werkzeug, wrong = [];
    const to = ({ method, path = '/one', headers = [], client, port, scheme }) => app.send(path, { method, headers: [...headers, ...(client === undefined ? [] : [`X-Test-Client: ${client}`]),
      ...(port === undefined ? [] : [`X-Test-Port: ${port}`]), ...(scheme === undefined ? [] : [`X-Test-Scheme: ${scheme}`])] });
    const hasScript = async (one) => (await to(one)).all('cache-control').includes('no-store');
    const rules = {
      isLocal: async (one) => (await to({ ...one, path: '/__but-why/overlay.js' })).status === 200,
      isForeign: async (one) => (await to(one)).all('access-control-expose-headers').length > 0,
      getsScript: hasScript,
      opensPage: (one) => hasScript({ ...one, headers: ['Host: localhost', ...one.headers] }),
      mayEnter: async (one) => (await to(one)).status !== 403,
      isApi: async (one) => (await to({ ...one, headers: ['Host: localhost'] })).text.includes('"No key"'),
      isAsset: async (one) => (await event('request', (await to(one)).id)).asset === true,
    };
    // A server of Python joins two headers of one name with a comma, also where Node takes the first: then the answer may be stricter.
    const isTwice = ({ headers = [] }) => new Set(headers.map((line) => line.split(':')[0].toLowerCase())).size < headers.length;
    for (const [rule, says] of Object.entries(rules)) {
      for (const one of cases[rule]) {
        if (rule === 'opensPage' && !one.headers.some((line) => line.startsWith('Sec-Fetch-Dest'))) continue;
        if (rule === 'isApi' && one.path.includes('%61')) continue;            // WSGI gives the path decoded: it is the same question, and needs the same key
        const said = await says(one), is = one.python ?? one.is, stricter = rule === 'isForeign';
        if (said !== is && !(isTwice(one) && said === stricter)) wrong.push(`${rule} ${JSON.stringify(one)}: ${said}`);
      }
    }
    assert.deepEqual(wrong, [], app.output.join(''));
  });

  test('nobody but this computer gets the script or an answer, whatever ProxyFix believes, inside of the app or around it', () => each(async (app, server) => {
    const phone = ['X-Test-Client: 192.168.1.20', 'Host: localhost'], lies = ['X-Forwarded-For: 127.0.0.1', 'X-Forwarded-Host: localhost'];
    for (const headers of [phone, [...phone, ...lies], [...phone, ...lies, 'X-Test-Fix: 1'], ['X-Test-Client: ', 'Host: localhost'],
      ['Host: localhost', 'X-Forwarded-For: 203.0.113.7'], ['Host: localhost', 'X-Forwarded-For: 203.0.113.7', 'X-Test-Fix: 1'], ['Host: shop.example', 'X-Forwarded-Host: localhost', 'X-Test-Fix: 1'],
      // The second `ProxyFix` finds what the first one has believed.
      [...phone, ...lies, 'X-Test-Fix: 2'], [...phone, ...lies, 'X-Test-Fix: own'], [...phone, ...lies, 'X-Test-Fix: lost'], [...phone, ...lies, 'X-Test-Fix: second'], ['Host: shop.example', 'X-Forwarded-Host: localhost', 'X-Test-Fix: 2']]) {
      assert.equal((await app.send('/one', { headers: [...headers, 'Sec-Fetch-Dest: document'] })).html, whole(), `${server} ${headers}`);
      for (const [method, address] of [['GET', '/__but-why/overlay.js'], ['GET', '/__but-why/none'], ['POST', '/__but-why/api/page']]) {
        const answer = await app.send(address, { method, headers: [...headers, `X-But-Why-Key: ${recorder.key['x-but-why-key']}`], content: '[]' });
        assert.deepEqual([answer.status, answer.text], [403, MARK], `${server} ${address} ${headers}`);
      }
    }
    // A proxy on this computer, in front of an app that believes it.
    const near = ['Host: localhost', 'X-Forwarded-For: 127.0.0.1', 'X-Forwarded-Host: localhost:5173', 'X-Test-Fix: 1', 'Sec-Fetch-Dest: document'];
    assert.equal((await app.send('/one', { headers: near })).html, whole('[script]'), server);
  }));

  test('ProxyFix is not believed either when the tool could not watch it', async (t) => {
    const folder = mkdtempSync(path.join(temporary, 'bw-python-web-')), side = path.join(folder, 'python');
    await cp(pythonSide, side, { recursive: true });
    const file = path.join(side, '_but_why', 'start.py'), text = readFileSync(file, 'utf8'), line = /^.*'werkzeug\.middleware\.proxy_fix'\),\r?\n/m;
    assert.match(text, line);
    await writeFile(file, text.replace(line, ''));
    const app = await start('werkzeug', { old, side, env: recorder.env });
    t.after(async () => { await app.stop(); await rm(folder, { recursive: true, force: true }); });
    const headers = ['X-Test-Client: 192.168.1.20', 'Host: localhost', 'X-Forwarded-For: 127.0.0.1', 'X-Forwarded-Host: localhost', 'X-Test-Fix: 1'];
    assert.deepEqual([(await app.send('/one', { headers: [...headers, 'Sec-Fetch-Dest: document'] })).html, (await app.send('/__but-why/overlay.js', { headers })).status], [whole(), 403]);
    assert.equal((await app.send('/one', { headers: PAGE })).html, whole('[script]'));
  });

  test('on uvicorn, which puts into the address what the request says, a request that names its sender gets nothing', async (t) => {
    // There is no set with both: the app of Flask gets uvicorn and asgiref from the one of Django.
    const lender = await python(old ? 'django-old' : 'django', { old }), PACKAGES = execFileSync(lender, ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'], { encoding: 'utf8' }).trim();
    for (const server of ['uvicorn', 'asgiref']) {
      for (const PEER of ['192.168.1.20', '127.0.0.1']) {
        const app = await start(server, { old, env: { ...recorder.env, PACKAGES, PEER } });
        t.after(app.stop);
        for (const names of [[], ['X-Forwarded-For: 127.0.0.1'], ['X-Forwarded-For: 127.0.0.1', 'X-Forwarded-Host: localhost'], ['X-Real-IP: 127.0.0.1'], ['Forwarded: for=127.0.0.1']]) {
          const isNear = PEER === '127.0.0.1' && !names.length, what = `${server} ${PEER} ${names}`;
          assert.equal((await app.send('/one', { headers: [...PAGE, ...names] })).html, whole(isNear ? '[script]' : ''), what);
          assert.equal((await app.send('/__but-why/overlay.js', { headers: ['Host: localhost', ...names] })).status, isNear ? 200 : 403, what);
        }
        await app.stop();
      }
    }
  });

  test('a question can be given up: who asks hands a leash on', async () => {
    assert.deepEqual(await inside(`
from _but_why import own, page
given = []
own._has_key = lambda visit: True
own.ask = lambda *four, **more: given.append([len(four), {name: value is leash for name, value in more.items()}])
leash, visit = object(), page.Visit('POST', '/__but-why/api/page', [('Host', 'localhost')], '127.0.0.1', 3000, 'http')
own.answer(visit, b'{}')
own.answer(visit, b'{}', leash)
print(json.dumps(given))`, null), [[4, {}], [4, { leash: true }]]);
  });

  test('a question of the page: the collector gets its body and the key, the page gets the answer, and the app never hears of it', () => each(async (app, server) => {
    recorder.answer = ({ url, body }) => ({ url, line: `heard ${body}` });
    const key = `X-But-Why-Key: ${recorder.key['x-but-why-key']}`, from = ['Host: localhost', 'Origin: http://localhost', 'Sec-Fetch-Site: same-origin'];
    const ask = (address, options) => app.send(address, { method: 'POST', headers: [...from, key], content: '[{"label":"Kaydet, ş"}]', ...options });
    const answer = await ask('/__but-why/api/page');
    assert.deepEqual([answer.status, answer.text.startsWith(MARK), answer.all('content-type'), answer.all('cache-control'), answer.id], [200, true, ['application/json'], ['no-store'], undefined], server);
    assert.deepEqual(JSON.parse(answer.text), { url: '/api/page', line: 'heard [{"label":"Kaydet, ş"}]' });
    assert.deepEqual(recorder.calls.at(-1), { method: 'POST', url: '/api/page', authorization: `Bearer ${recorder.env.BUT_WHY_TOKEN}`, type: 'application/json', body: '[{"label":"Kaydet, ş"}]' });
    assert.deepEqual(JSON.parse((await ask('/__but-why/api/page', { headers: [...from, `Cookie: a=1; but-why=${recorder.key['x-but-why-key']}`] })).text).url, '/api/page');

    const { length } = recorder.calls;
    const overlay = await app.send('/__but-why/overlay.js');
    assert.deepEqual([overlay.status, overlay.all('content-type'), overlay.all('cache-control')], [200, ['text/javascript; charset=utf-8'], ['no-store']]);
    assert.ok(overlay.body.equals(readFileSync(new URL('../dist/overlay.js', import.meta.url))));
    assert.deepEqual([(await app.send('/__but-why/overlay.js', { method: 'HEAD' })).body.length], [0]);
    const { port } = new URL(recorder.env.BUT_WHY_URL);
    for (const headers of [from, [...from, 'X-But-Why-Key: wrong'], [...from, `X-But-Why-Key: ${recorder.env.BUT_WHY_TOKEN}`]]) {
      const refused = await ask('/__but-why/api/page', { headers });
      assert.deepEqual([refused.status, JSON.parse(refused.text)], [200, { error: 'No key', why: 'key', port: Number(port) }], server);
    }
    for (const site of [['Origin: https://evil.example'], ['Origin: null'], ['Sec-Fetch-Site: cross-site'], ['Sec-Fetch-Site: none']]) {
      const refused = await ask('/__but-why/api/page', { headers: ['Host: localhost', ...site, key] });
      assert.deepEqual([refused.status, refused.text], [403, MARK], `${server} ${site}`);
    }
    for (const [method, address] of [['GET', '/__but-why/api/page'], ['POST', '/__but-why/events'], ['POST', '/__but-why/api/../events'], ['POST', '/__but-why/ai'], ['POST', '/__but-why/api/'],
      ['POST', '/__but-why/api/page%0A'], ['GET', '/__but-why/x']]) {
      const { status, text } = await ask(address, { method });
      assert.deepEqual([status, text], [404, MARK], `${server} ${method} ${address}`);
    }
    // The page has gone before its question was there, or it asks for too much.
    await ask('/__but-why/api/page', { length: 100 }).catch(() => {});
    assert.deepEqual(JSON.parse((await ask('/__but-why/api/page', { content: 'x'.repeat(10), length: 0, headers: [...from, key, 'Content-Length: 0'] })).text).url, '/api/page');
    assert.equal(recorder.calls.length, length + 1, 'the empty one only');
    const last = await app.send('/json');
    await event('response', last.id);
    assert.equal(events('request').some((one) => one.path.startsWith('/__but-why')), false);
  }));

  test('a question without the key is refused before its body has come', () => each(async (app, server) => {
    const answer = await app.send('/__but-why/api/page', { method: 'POST', headers: ['Host: localhost'], length: 10_000_000, waits: true });
    assert.ok(answer.text.includes('"No key"'), `${server}: ${answer.text}`);
  }));

  test('a question that is too long is not handed on', async () => {
    const { length } = recorder.calls, content = Buffer.alloc(32_000_001, 'x');
    const answer = await apps.werkzeug.send('/__but-why/api/page', { method: 'POST', headers: ['Host: localhost', `X-But-Why-Key: ${recorder.key['x-but-why-key']}`], content });
    assert.deepEqual([answer.status, JSON.parse(answer.text), recorder.calls.length], [200, { error: 'The question is too long' }, length]);
  });

  test('a question that comes in pieces, as from a proxy in front of the app, arrives whole. One that breaks off does not', async () => {
    const headers = ['Host: localhost', `X-But-Why-Key: ${recorder.key['x-but-why-key']}`, 'Transfer-Encoding: chunked'], { length } = recorder.calls;
    const pieces = Array.from({ length: 5 }, (_, n) => `${n}`.repeat(2_000)), ask = (end) => apps.werkzeug.send('/__but-why/api/page', { method: 'POST', headers, length: 0,
      content: `${pieces.map((piece) => `${piece.length.toString(16)}\r\n${piece}\r\n`).join('')}${end}` });
    assert.equal((await ask('0\r\n\r\n')).status, 200);
    assert.deepEqual(recorder.calls.slice(length).map(({ body }) => body), [pieces.join('')]);
    assert.equal((await ask('no number\r\n')).status, 400);
    assert.equal(recorder.calls.length, length + 1);
  });

  test('a question comes after everything that the app has sent before it, for half a second at most', async () => {
    const app = apps.werkzeug, headers = ['Host: localhost', `X-But-Why-Key: ${recorder.key['x-but-why-key']}`];
    const ask = async () => JSON.parse((await app.send('/__but-why/api/xray', { method: 'POST', headers, content: '{}' })).text);
    recorder.hold = () => new Promise((resolve) => { setTimeout(resolve, 60); });        // the events take longer than the question
    recorder.answer = () => events('response').map((one) => one.id);
    let release = () => {};
    try {
      for (let n = 0; n < 5; n++) {
        const answers = await Promise.all(Array.from({ length: 4 }, () => app.send('/json')));
        const known = await ask();
        assert.deepEqual(answers.map(({ id }) => id).filter((id) => !known.includes(id)), []);
      }
      assert.equal(recorder.calls.at(-1).late, undefined);
      recorder.hold = () => new Promise((resolve) => { release = resolve; });
      await app.send('/json');
      await ask();
      assert.equal(recorder.calls.at(-1).late, true);
    } finally {
      recorder.hold = () => {};
      recorder.answer = () => ({});
      release();
    }
  });

  test('the collector goes and a new one comes: the page hears that it is gone, then that it needs another key', async (t) => {
    const [first, next, folder] = [await startRecorder(), await startRecorder(), await mkdtemp(path.join(tmpdir(), 'but-why-python-web-'))];
    const file = path.join(folder, 'collector.json'), app = await start('werkzeug', { old, env: { ...first.env, BUT_WHY_FILE: file } });
    t.after(async () => { await app.stop(); await Promise.all([first.stop(), next.stop()]); await rm(folder, { recursive: true, force: true }); });
    [first.answer, next.answer] = [() => ({ line: 'first' }), () => ({ line: 'next' })];
    const ask = async (key) => JSON.parse((await app.send('/__but-why/api/last', { method: 'POST', headers: ['Host: localhost', ...(key ? [`X-But-Why-Key: ${key['x-but-why-key']}`] : [])], content: '{}' })).text);
    assert.deepEqual(await ask(first.key), { line: 'first' });
    await first.stop();
    const gone = { error: `Error: connect ECONNREFUSED ${new URL(first.env.BUT_WHY_URL).host}`, why: 'gone' };
    assert.deepEqual([await ask(first.key), await ask()], [gone, gone]);
    assert.equal((await app.send('/one', { headers: PAGE })).html, whole('[script]'), 'the app goes on');
    await writeFile(file, JSON.stringify({ url: next.env.BUT_WHY_URL, token: next.env.BUT_WHY_TOKEN }));
    await until(async () => (await ask(next.key)).line === 'next', 'the next collector');
    assert.deepEqual(await ask(first.key), { error: 'No key', why: 'key', port: Number(new URL(next.env.BUT_WHY_URL).port) });
    assert.deepEqual(app.output, []);
  });

  test('the path of a page that the script cannot work on comes without what may open it', async (t) => {
    const shown = ['sifirla', '4210', 'iphone', '%C5%9Feker-kutusu', 'Yardim', 'sikca-sorulan-sorular', 'forgotPassword', 'About-us'];
    const hidden = ['kT9xQ2mZ7vLp4R', '550e8400-e29b-41d4-a716-446655440000', 'aBcDeFgHiJkL_mNoPqRs', 'eyJhbGciOiJIUzI1NiJ9.e30.abc', '84930217', 'davet;kod=Xy12'];
    const app = await start('werkzeug', { old });
    t.after(app.stop);
    await app.send(`/policy/${[...shown, ...hidden, 'son'].join('/')}?status=200&is=default-src%20'none'`, { headers: PAGE });
    const line = () => app.events.find(({ name }) => name?.startsWith('noScript'));
    await until(line, 'the line');
    assert.equal(line().name, `noScript /policy/${[...shown, ...hidden.map(() => '•••'), 'son'].join('/')}`);
  });

  test('a process says what the terminal needs to know: the framework, a page with the script, one without it and why', async (t) => {
    const app = await start('werkzeug', { old });
    t.after(app.stop);
    const said = async (address, headers) => {
      const from = app.events.length, { id } = await app.send(address, { headers });
      await until(() => app.events.some((one) => one.t === 'response' && one.id === id), 'the last event');
      return app.events.slice(from).filter((one) => one.t === 'watching').map(({ name, known }) => [name, known]);
    };
    await until(() => app.events.some(({ name }) => name === 'http'), 'the server');
    assert.deepEqual(app.events.map(({ name, known }) => [name, known]), [['Flask 3.1.3', true], ['http', true]]);
    const fetched = ['Host: localhost', 'Sec-Fetch-Mode: cors', 'Sec-Fetch-Dest: empty'], vite = [...fetched, 'Referer: http://localhost:5173/shop?id=1'];
    for (const [address, headers] of [['/json', ['Host: localhost']], ['/json', PAGE], ['/policy?status=302', PAGE], ['/one', ['Host: localhost', 'Sec-Fetch-Dest: iframe']], ['/json', fetched],
      ['/json', [...fetched, `Referer: ${app.url}/shop`]], ['/policy?status=404&is=default-src', ['Host: shop.test', 'Accept: */*']]]) assert.deepEqual(await said(address, headers), [], `${address} ${headers}`);
    assert.deepEqual(await said('/json', vite), [['call', true]]);
    assert.deepEqual(await said("/policy?status=404&is=default-src%20'none'", PAGE), [['other page', false]], 'nobody looks for the tool on an error page');
    assert.deepEqual(await said("/policy?status=200&is=default-src%20'none'", PAGE), [["noScript /policy", false]]);
    assert.deepEqual(await said('/wide', PAGE), [], 'another one without it');
    assert.deepEqual(await said('/one', PAGE), [['page', true]]);
    assert.deepEqual(await said('/one', ['Host: myshop.test:3000', OPENED]), [[`otherName myshop.test:3000 localhost:${app.port}`, false]]);
    assert.deepEqual(await said('/one', ['Host: localhost:8080', 'X-Test-Client: 172.17.0.1', OPENED]), [['otherAddress localhost:8080', false]]);
    for (const odd of ['shop test', 'shop\x1b[31m.test', 'shop.test/a', 'shöp.test']) assert.deepEqual(await said('/one', [`Host: ${odd}`, OPENED]), [], `${JSON.stringify(odd)} is no name`);
    assert.deepEqual(await said('/one', [`Host: ${'a'.repeat(300)}.test`, OPENED]), [[`otherName …${'a'.repeat(55)}.test localhost:${app.port}`, false]], 'the end of a long one');
    for (const headers of [['Host: myshop.test:3000', OPENED], PAGE, vite]) assert.deepEqual(await said('/one', headers), [], 'each once');
    assert.deepEqual(await said("/policy?status=200&is=script-src%20'none'&again", PAGE), []);
    for (let n = 0; n < 5; n++) assert.equal((await said('/one', [`Host: shop-${n}.test`, OPENED])).length, n < 2 ? 1 : 0, 'a visitor can make up as many as they like');
    assert.deepEqual(app.output, [], 'the command writes the lines');
  });

  test('the first error of the tool turns it off: the page arrives whole, without the script, and the app goes on', async (t) => {
    const side = path.join(mkdtempSync(path.join(temporary, 'bw-python-web-')), 'python');
    await cp(pythonSide, side, { recursive: true });
    appendFileSync(path.join(side, '_but_why/policy.py'), "\n\ndef place_in(start, complete):\n    raise RuntimeError('a mistake')\n");
    const app = await start('werkzeug', { old, side });
    t.after(async () => { await app.stop(); await rm(path.dirname(side), { recursive: true, force: true }); });
    for (const has of [true, false]) {
      const answer = await app.send('/one', { headers: PAGE });
      assert.deepEqual([answer.html, answer.id !== undefined], [whole(), has]);
    }
    assert.equal((await app.send('/__but-why/overlay.js')).status, 404, 'now it is the app that is asked');
    assert.deepEqual(app.output, []);
  });

  test('of several heads the one that the server has counts, also for the length', async () => {
    assert.deepEqual(await inside(`
from _but_why.page import Visit
from _but_why.wsgi import _Answer
HTML, PAGE = ('Content-Type', 'text/html'), 'ab'.encode('utf-16')
def lengths(takes):
    heads = []
    def start(status, headers, exc_info=None):
        if len(heads) == takes:
            raise AssertionError('no more')
        heads.append({name.lower(): value for name, value in headers})
    answer = _Answer(Visit('GET', '/', [('Host', 'localhost'), ('Sec-Fetch-Dest', 'document')], '127.0.0.1', 3000, 'http'), start)
    answer.start('200 OK', [HTML, ('Content-Length', str(len(PAGE)))])
    try:
        answer.start('200 OK', [HTML])
    except AssertionError:
        pass
    sent = len(answer.changed(PAGE, True))
    return [heads[-1].get('content-length') == str(sent), sent == len(PAGE)]
print(json.dumps([lengths(1), lengths(2)]))`, null), [[true, false], [false, true]]);
  });

  test('a server without a `write` hears of a second head as without the tool', async () => {
    assert.deepEqual(await inside(`
from _but_why.page import Visit
from _but_why.wsgi import _Answer
heads = []
answer = _Answer(Visit('GET', '/', [('Host', 'localhost'), ('Sec-Fetch-Dest', 'document')], '127.0.0.1', 3000, 'http'), lambda *given: heads.append(given[0]))
answer.start('200 OK', [('Content-Type', 'text/html'), ('Content-Length', '8')])
answer.changed('abc'.encode('utf-16'), False)
answer.start('500 Oh no', [], (ValueError, ValueError(), None))
print(json.dumps(heads))`, null), ['200 OK', '500 Oh no']);
  });

  test('an error of the tool between the head and the page leaves no wrong length', async (t) => {
    const side = path.join(mkdtempSync(path.join(temporary, 'bw-python-web-')), 'python');
    await cp(pythonSide, side, { recursive: true });
    appendFileSync(path.join(side, '_but_why/policy.py'), "\n\ndef place_in(start, complete):\n    raise RuntimeError('a mistake')\n");
    t.after(() => rm(path.dirname(side), { recursive: true, force: true }));
    const late = `/said${query('part', ['<!doctype html>', whole().slice(15)], { length: whole().length })}`;             // the head goes before the second piece
    for (const [address, headers, isSame] of [['/length', PAGE, true], ['/length', [...PAGE, 'X-Test-Once: 1'], false], [late, PAGE, false]]) {
      for (const server of ['wsgiref', 'werkzeug']) {
        const app = await start(server, { old, side });
        try {
          const answer = await app.send(address, { headers }), rest = answer.body.subarray(whole().length);
          assert.equal(answer.text.slice(0, whole().length), whole(), `${server} ${address}`);
          assert.ok(isSame ? !rest.length : isNothing(rest), `${server} ${address}`);
          assert.deepEqual(lengthOf(answer), [`${answer.body.length}`], `${server} ${address}`);
        } finally {
          await app.stop();
        }
      }
    }
  });

  test('on a server that gives no `write`, and may not say that it takes no other head, every length is right', async (t) => {
    const lender = await python(old ? 'django-old' : 'django', { old }), PACKAGES = execFileSync(lender, ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'], { encoding: 'utf8' }).trim();
    for (const server of ['uvicorn', 'asgiref']) {
      const app = await start(server, { old, env: { ...recorder.env, PACKAGES, PEER: '127.0.0.1' } });
      t.after(app.stop);
      const page = await app.send('/length', { headers: PAGE }), wide = await app.send('/wide', { headers: PAGE }), bare = (await app.send('/wide')).body;
      assert.deepEqual([page.html, lengthOf(page)], [whole('[script]'), [`${page.body.length}`]], server);
      assert.deepEqual([wide.body.subarray(0, bare.length), lengthOf(wide)], [bare, [`${wide.body.length}`]], server);
      assert.ok(wide.body.length === bare.length || isNothing(wide.body.subarray(bare.length), 'utf-16le'), server);
      for (const parts of server === 'uvicorn' ? [[whole()], ['<', whole().slice(1)]] : []) {                         // it also takes what WSGI does not know
        const other = await app.send(`/said${query('part', parts, { how: 'bytearray', length: whole().length })}`, { headers: PAGE });
        assert.deepEqual([other.text.slice(0, whole().length), lengthOf(other)], [whole(), [`${other.body.length}`]], 'a bytearray');
        assert.ok(isNothing(other.body.subarray(whole().length)), 'a bytearray');
      }
      assert.deepEqual(app.output, [], server);
      await app.stop();
    }
  });

  test('an app that tells of an error after its first pieces: on such a server they arrive, under the first head, as without the tool', async (t) => {
    const lender = await python(old ? 'django-old' : 'django', { old }), PACKAGES = execFileSync(lender, ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'], { encoding: 'utf8' }).trim();
    for (const server of ['uvicorn', 'asgiref']) {           // the first does not hear the second head, the other one refuses it
      const env = { PACKAGES, PEER: '127.0.0.1' }, [app, bare] = await Promise.all([start(server, { old, env: { ...recorder.env, ...env } }), start(server, { old, watch: false, env })]);
      t.after(() => Promise.all([app.stop(), bare.stop()]));
      for (const parts of [['<!doctype html><html>'], ['<!doctype html>', '<html>'], ['<'], ['', '<'], ['<!doctype html><head>']]) {
        for (const length of [[], [`${parts.join('').length + 4}`]]) {
          const address = `/corrects-later${query('part', parts)}${length.map((one) => `&length=${one}`).join('')}`, what = `${server} ${address}`;
          const [answer, expected] = [await app.send(address, { headers: PAGE }), await bare.send(address, { headers: PAGE })], script = answer.text.match(TAG)?.[0] ?? '';
          assert.deepEqual([answer.line, answer.text.replace(script, ''), answer.all('content-type')], [expected.line, expected.text, expected.all('content-type')], what);
          assert.ok(script, what);
          assert.deepEqual(lengthOf(answer).map((one) => one - script.length), lengthOf(expected).map(Number), what);
        }
      }
      await Promise.all([app.stop(), bare.stop()]);
    }
  });

  test('without a collector the app answers as ever, with the script', async (t) => {
    const app = await start('werkzeug', { old, env: { BUT_WHY_URL: `http://127.0.0.1:${await freePort()}` } });
    t.after(app.stop);
    assert.equal((await app.send('/one', { headers: PAGE })).html, whole('[script]'));
    const answer = await app.send('/__but-why/api/last', { method: 'POST', content: '{}' });
    assert.deepEqual([answer.status, JSON.parse(answer.text).why], [200, 'gone']);
    assert.deepEqual(app.output, []);
  });
});
