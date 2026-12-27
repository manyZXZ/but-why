import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { runScript, startApp, until } from './support/app.mjs';
import { startPostgres } from './support/postgres.mjs';

const agent = new http.Agent({ keepAlive: true });
let db;
let app;

before(async () => {
  db = await startPostgres();
  await db.sql('create table notes (name text)');
  app = await startApp([process.execPath, 'test/fixtures/http-events-app.mjs'], { env: { DATABASE_URL: db.url } });
});
after(async () => {
  agent.destroy();
  await app?.stop();
  await db?.stop();
});

/** Sends the head and the first half of a body. Its text is also the path. */
function begin(name) {
  const request = http.request(`${app.url}/${name}`, { method: 'POST', agent });
  request.write(name.slice(0, 2));
  return request;
}
async function finish(request) {
  const [answer] = await once(request.end(request.path.slice(3)), 'response');
  assert.equal(answer.statusCode, 200);
  await once(answer.resume(), 'end');
}
const idOf = (name) => app.events.find((event) => event.t === 'request' && event.path === `/${name}`)?.id;
/** The requests that wrote this text, once `count` writes of it are known. */
async function writersOf(text, count = 1) {
  const writes = () => app.events.filter((event) => event.t === 'sql' && event.params.includes(text));
  await until(() => writes().length >= count, `the writes of ${text}`);
  return writes().map((event) => event.requestId);
}

test('a write in the `end` event of a body belongs to the request, also on a connection that is used again', async () => {
  for (const name of ['first', 'second']) {
    await finish(begin(name));
    assert.deepEqual(await writersOf(name), [idOf(name)]);
  }
});

test('two bodies that arrive at the same time: each write belongs to its own request', async () => {
  const names = ['left', 'right'];
  const requests = names.map(begin);
  await until(() => names.every(idOf), 'both requests');
  await Promise.all(requests.map(finish));
  for (const name of names) assert.deepEqual(await writersOf(name), [idOf(name)]);
  assert.notEqual(idOf('left'), idOf('right'));
});

test('a write in the `close` event after a broken connection belongs to the request', async () => {
  const request = begin('broken').on('error', () => {});
  await until(() => idOf('broken'), 'the request');
  request.destroy();
  assert.deepEqual(await writersOf('br gone', 2), [idOf('broken'), idOf('broken')]);
});

test('a request is open until its answer or the end of its connection', async () => {
  assert.deepEqual(await runScript('http-open.mjs', { watch: true }),
    [[['/answered'], []], [['/waiting'], []], [['/half-a-body'], []], [['/first', '/behind-it'], []]]);
});
