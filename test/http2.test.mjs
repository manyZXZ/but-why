import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startApp, until } from './support/app.mjs';

test('an answer that comes over HTTP/2 names the request behind it too', async (t) => {
  const app = await startApp([process.execPath, 'test/fixtures/http2-app.mjs'], { env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } });
  t.after(app.stop);
  const { requestId, body } = await app.get('/');
  assert.equal(body, Number(process.versions.node.split('.')[0]) < 26 ? '1.1' : '2.0');
  await until(() => app.events.some((event) => event.t === 'response' && event.id === requestId), 'the events of the request');
  assert.deepEqual(app.events.filter((event) => event.t === 'child').map(({ parent, id }) => ({ parent, id })), [{ parent: requestId, id: 'inner' }]);
});
