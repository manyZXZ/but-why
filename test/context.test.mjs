import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { test } from 'node:test';
import { bindContext, current, runInRequest, runWithCall } from '../dist/preload/context.js';

const nothing = { requestId: null, call: null, owner: null };
const call = { requestId: 'theirs', site: { file: 'a.ts', line: 3 } };

test('a request or a call inside a request: the outer one is back after it, also after an error', async () => {
  assert.deepEqual(current(), nothing);
  await runInRequest('outer', async () => {
    const outer = { ...nothing, requestId: 'outer' };
    assert.equal(runInRequest('inner', () => current().requestId), 'inner');
    assert.deepEqual(current(), outer);
    assert.throws(() => runWithCall(call, 'drizzle', () => {
      assert.deepEqual(current(), { requestId: 'theirs', call, owner: 'drizzle' });
      runInRequest('innermost', () => { throw new Error('mine'); });
    }), /^Error: mine$/);
    assert.deepEqual(current(), outer);

    const started = runWithCall(call, 'drizzle', async () => {
      await new Promise((resolve) => { setImmediate(resolve); });
      return current().owner;
    });
    assert.deepEqual(current(), outer);
    assert.equal(await started, 'drizzle', 'what was started inside goes on in it');
    assert.deepEqual(current(), outer);
    assert.deepEqual(runInRequest(null, current), nothing);
  });
  assert.deepEqual(current(), nothing);
});

test('a bound function runs in the context it was bound in, the caller keeps its own', () => {
  const steps = [];
  const bound = runWithCall(call, 'drizzle', () => bindContext(function (...args) {
    steps.push(current().owner);
    if (args.length === 0) throw new Error('mine');
    return [this, ...args];
  }, (args) => steps.push(args), () => steps.push('last')));
  runInRequest('later', () => {
    const self = {};
    const result = bound.call(self, 1, 2);
    assert.equal(result[0], self);
    assert.deepEqual(result.slice(1), [1, 2]);
    assert.throws(() => bound(), /^Error: mine$/);
    assert.deepEqual(current(), { ...nothing, requestId: 'later' });
  });
  assert.deepEqual(steps, [[1, 2], 'drizzle', 'last', [], 'drizzle', 'last']);
  assert.deepEqual(current(), nothing);
});

test('an error of the app has one line of the tool for each of them, and the app keeps the context of its own', () => {
  const app = new AsyncLocalStorage();
  for (const run of [(fn) => runInRequest('one', fn), (fn) => runWithCall(call, null, fn), (fn) => bindContext(fn)()]) {
    app.run('start', () => {
      const lines = run(function own() {
        app.enterWith('changed');
        return new Error('mine').stack.split('\n');
      });
      const from = lines.findIndex((line) => line.includes(' own ')) + 1;
      assert.match(lines[from], /preload[\\/]context\.js/);
      assert.match(lines[from + 1], /context\.test\.mjs/);
      assert.equal(app.getStore(), 'changed');
    });
  }
});
