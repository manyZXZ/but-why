import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathOf, stepsOf } from '../dist/shared/docs.js';

test('a path to a field goes to text and back', () => {
  for (const [steps, path] of [[['coins'], 'coins'], [['settings', 'prefix'], 'settings.prefix'], [['items', { id: '66f0' }, 'count'], 'items[66f0].count'],
    [['tags', { at: 0 }], 'tags[#0]'], [['rows', { at: 12 }, { at: 3 }, 'x'], 'rows[#12][#3].x']]) {
    assert.equal(pathOf(steps), path);
    assert.deepEqual(stepsOf(path), steps);
  }
  for (const steps of [['a.b'], [''], ['a[0]'], ['items', { id: 'x]' }], ['items', { id: '#1' }]]) assert.equal(pathOf(steps), null);
});
