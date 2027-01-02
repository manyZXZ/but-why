import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { cp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { startApp, until } from './support/app.mjs';
import { freePort } from './support/postgres.mjs';
import { noOldPython, noPython, python, pythonSide } from './support/python.mjs';
import { temporary } from './support/temporary.mjs';

// The log of a server reads as without the tool: each app gets its own requests and those of the tool, and the same app without the tool only its own.

const APP = 'test/fixtures/python/logs_app.py';
const OWN = [['GET', '/__but-why/overlay.js'], ['POST', '/__but-why/api/last'], ['GET', '/__but-why/none?x=1']];
// What an app is asked. Some of it only looks like the tool.
const ITS = [['GET', '/shop?x=1'], ['GET', '/missing'], ['POST', '/fails'], ['GET', '/__but-why'], ['GET', '/shop/__but-why/api/last'], ['GET', '/shop?from=/__but-why/api/last'], ['GET', '/by-hand']];
const folder = mkdtempSync(path.join(temporary, 'bw-python-logs-'));
after(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));

/** `command`: the arguments of Python, for a server that is started by a command of its own. */
async function start(server, way, { old, side = pythonSide, watch = true, command } = {}) {
  const port = await freePort();
  const program = await python(server === 'werkzeug' ? 'flask' : old ? 'django-old' : 'django', { old });
  const app = await startApp([program, ...(command?.(port) ?? [APP])], { port, env: { NODE_OPTIONS: '', NODE_ENV: '', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', WERKZEUG_DEBUG_PIN: 'off',
    DJANGO_RUNSERVER_HIDE_WARNING: 'true', PYTHONPATH: watch ? side : '', SERVER: server, WAY: way } });
  return { ...app, name: watch ? 'the app with the tool' : 'the app without the tool' };
}

/** One request after the other, on one connection where the server keeps it. A request without an answer says all that is known of it, and is not sent again:
 * the tool must not be the reason for it. */
async function ask(app, requests) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    for (const [method, address] of requests) {
      let came = 'nothing of an answer';
      const request = http.request(`http://127.0.0.1:${new URL(app.url).port}${address}`, { method, agent, timeout: 10_000 });
      await new Promise((resolve, reject) => {
        request.on('response', (response) => {
          came = `the head of an answer with ${response.statusCode}`;
          response.resume().on('error', reject).on('close', () => (response.complete ? resolve() : reject(new Error('it broke off'))));
        });
        request.on('timeout', () => request.destroy(new Error('10 s without a word'))).on('error', reject).end();
      }).catch(async (error) => {
        const connection = request.reusedSocket ? 'a connection that had served before' : 'a new connection';
        throw await app.noAnswer(`${app.name}: ${method} ${address}, on ${connection} on which ${came} had come,`, error);
      });
    }
  } finally {
    agent.destroy();
  }
}

/** The step of the tool between uvicorn and the app. Python names it when it tells where the app was as it wrote a line that cannot be formatted. */
const STEP = /^ *File "[^"\n]*[\\/]_but_why[\\/]asgi\.py", line \d+, in seen\r?\n +return await call\(self, scope, receive, send\)\r?\n/gm;

/** What the server has written when it has answered `/last`, without what differs each time: all of it, and the lines of the requests in their order, those of
 * a filter of the app by themselves because they come on another stream. */
async function linesOf(app) {
  await ask(app, [['GET', '/last']]);
  await until(() => /GET \/(?:shop\/)?last /.test(app.output.join('')), `the last line in ${app.output.join('')}`);
  await new Promise((resolve) => setTimeout(resolve, 50));   // the other stream
  const text = app.output.join('').replace(STEP, '').replaceAll(new URL(app.url).port, 'PORT').replace(/127\.0\.0\.1:\d+/g, 'CLIENT').replace(/\[\d+\]/g, '[PID]').replace(/(parent_pid|pipe_handle)=\d+/g, '$1')
    .replace(/\d\d\/\w{3}\/\d{4} \d\d:\d\d:\d\d|\w+ \d\d, \d{4} - \d\d:\d\d:\d\d/g, 'TIME');
  const lines = text.split(/\r?\n/).filter(Boolean), requests = lines.filter((line) => /(?:GET|POST) \//.test(line));
  return { all: lines.toSorted(), requests: requests.filter((line) => !line.startsWith('seen')), seen: requests.filter((line) => line.startsWith('seen')) };
}

const between = ITS.flatMap((one, i) => [OWN[i % OWN.length], one, OWN[(i + 1) % OWN.length]]);
const config = path.join(folder, 'log.json');
await writeFile(config, JSON.stringify({ version: 1, filters: { seen: { '()': 'logs_app.Seen' } }, formatters: { own: { format: 'OWN %(levelname)s %(filename)s:%(lineno)d %(message)s' } },
  handlers: { own: { class: 'logging.StreamHandler', formatter: 'own' } }, loggers: { 'uvicorn.access': { handlers: ['own'], level: 'INFO', filters: ['seen'] } } }));
const uvicorn = (...more) => (port) => ['-m', 'uvicorn', 'logs_app:asgi', '--app-dir', 'test/fixtures/python', '--port', String(port), ...more];

const WAYS = [
  ['werkzeug', '', 'as `app.run` starts it'], ['werkzeug', 'debug', 'with its debugger, started again by its reloader'], ['werkzeug', 'format', 'in a form of the app, with a filter of the app'],
  ['werkzeug', 'own', 'with a handler of the app that writes its own lines'], ['werkzeug', 'around', 'with a handler of the app around the one of Werkzeug'],
  ['werkzeug', 'named', 'with a handler of the app that answers in steps of its own'],
  ['uvicorn', 'late', 'before an app that switches off every logger there is'], ['uvicorn', 'again', 'started twice with the same settings'],
  ['uvicorn', '', 'after an app that has switched off every logger there was'], ['uvicorn', 'below', 'below a path'], ['uvicorn', 'command', 'from its command', uvicorn()],
  ['uvicorn', 'config', 'with --log-config', uvicorn('--log-config', config)], ['uvicorn', 'reload', 'with --reload', uvicorn('--reload', '--reload-dir', 'test/fixtures/python')],
  ['django', '', 'with staticfiles'], ['django', 'nostatic', 'with --nostatic'], ['django', 'bare', 'without staticfiles'], ['django', 'format', 'in a form of the app, with a filter of the app'],
  ['django', 'reload', 'started again by its reloader'], ['django', 'whole', 'with a handler of the app that takes the requests itself'],
];

for (const [old, name, skip] of [[false, 'the newest Python', noPython], [true, 'the oldest Python', noOldPython]]) describe(name, { skip }, () => {
  for (const [server, way, what, command] of WAYS) {
    test(`${server}, ${what}: the lines are the ones of the app`, async (t) => {
      const [watched, plain] = await Promise.all([true, false].map((watch) => start(server, way, { old, watch, command })));
      t.after(() => Promise.all([watched.stop(), plain.stop()]));
      await ask(plain, ITS);
      await ask(watched, between);
      const lines = await linesOf(plain);
      assert.ok(lines.requests.length >= (way === 'format' && server === 'django' ? 2 : ITS.length), lines.all.join('\n'));
      assert.deepEqual(await linesOf(watched), lines);
      // Without the tool the same requests do get a line.
      if (way !== 'format') {
        await ask(plain, OWN);
        for (const [method, address] of OWN) await until(() => plain.output.join('').includes(`${method} ${way === 'below' ? '/shop' : ''}${address}`), `${method} ${address}`);
      }
    });
  }

  test('uvicorn with --no-access-log writes none', async (t) => {
    const app = await start('uvicorn', 'silent', { old, command: uvicorn('--no-access-log') });
    t.after(app.stop);
    await ask(app, between);
    assert.doesNotMatch(app.output.join(''), /GET|POST/);
  });

  test('a line that the server cannot read belongs to no request, also behind one of the tool', async (t) => {
    const app = await start('django', '', { old });
    t.after(app.stop);
    for (const [line, said] of [['NOTHING OF THE KIND', /"NOTHING OF THE KIND" 400 -/], ['x'.repeat(70_000), /"" 414 -/]]) {
      const socket = net.connect(Number(new URL(app.url).port), '127.0.0.1');
      socket.on('error', () => {}).write('GET /__but-why/overlay.js HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n');
      await new Promise((resolve) => socket.once('data', resolve));
      socket.end(`${line}\r\n\r\n`);
      await until(() => said.test(app.output.join('')), `${said} in ${app.output.join('')}`, 5_000);
    }
    assert.doesNotMatch(app.output.join(''), /GET/);
  });

  test('an app that has its way of writing a line on the object of the connection keeps it', async (t) => {
    const app = await start('django', 'object', { old });
    t.after(app.stop);
    await ask(app, between);
    const { requests } = await linesOf(app);
    assert.deepEqual(requests.filter((line) => !/ \/__but-why\//.test(line)), [...ITS, ['GET', '/last']].map(([method, address]) =>
      `own line: ${method} ${address} HTTP/1.1 ${{ '/missing': 404, '/last': 404, '/fails': 500 }[address] ?? 200}`));
  });

  test('a server that has only borrowed a method of Werkzeug is none of the tool: each request has its answer and its line', async (t) => {
    const [watched, plain] = await Promise.all([true, false].map((watch) => start('werkzeug', 'borrowed', { old, watch })));
    t.after(() => Promise.all([watched.stop(), plain.stop()]));
    for (const app of [watched, plain]) await ask(app, between);
    assert.deepEqual(await linesOf(watched), await linesOf(plain));
  });

  test('once the tool is off, the app answers all requests, and each has its line', async (t) => {
    for (const server of ['werkzeug', 'uvicorn', 'django']) {
      const [watched, plain] = await Promise.all([true, false].map((watch) => start(server, '', { old, watch })));
      t.after(() => Promise.all([watched.stop(), plain.stop()]));
      for (const app of [watched, plain]) await ask(app, [['GET', '/off'], ...between]);
      assert.deepEqual(await linesOf(watched), await linesOf(plain));
      await Promise.all([watched.stop(), plain.stop()]);
    }
  });

  test('when the tool cannot tell, the line stays and the request goes on', async (t) => {
    const side = path.join(folder, `broken-${old}`);
    await cp(pythonSide, side, { recursive: true });
    appendFileSync(path.join(side, '_but_why/logs.py'), "\n\ndef is_own(path):\n    raise RuntimeError('a mistake')\n\n\n_beginnings = None\n");
    for (const server of ['werkzeug', 'uvicorn', 'django']) {
      const app = await start(server, '', { old, side });
      t.after(app.stop);
      await ask(app, [...ITS, ...OWN]);
      for (const [method, address] of [...ITS, ...OWN]) await until(() => app.output.join('').includes(`${method} ${address}`), `${server} ${method} ${address}`);
      assert.doesNotMatch(app.output.join(''), /a mistake|Traceback/);
      await app.stop();
    }
  });
});
