import assert from 'node:assert/strict';
import test from 'node:test';
import { originalAt } from '../dist/shared/source-map.js';
import { allowed } from './support/speed.mjs';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const written = (value) => {
  let left = value < 0 ? -value * 2 + 1 : value * 2, text = '';
  do {
    const digit = left % 32;
    left = Math.floor(left / 32);
    text += LETTERS[left ? digit + 32 : digit];
  } while (left);
  return text;
};
/** `lines`: for every line of the script its places, each `[column, source, line, column]` from 0 on, or a column alone. */
function mapOf(lines, more = {}) {
  let last = [0, 0, 0];
  const mappings = lines.map((places) => {
    let from = 0;
    return places.map(([column, ...there]) => {
      const text = written(column - from) + there.map((value, i) => written(value - last[i])).join('');
      from = column;
      if (there.length) last = there;
      return text;
    }).join(',');
  }).join(';');
  return { mappings, sources: ['a.ts', 'b.ts'], ...more };
}

test('a place in the script and its place in the source', () => {
  const map = mapOf([[[0, 0, 0, 0], [10, 0, 0, 40]], [], [[4, 1, 99, 2], [20], [30, 0, 7, 3]]]);
  assert.deepEqual(originalAt(map, 1, 1), { source: 'a.ts', line: 1, column: 1 });
  assert.deepEqual(originalAt(map, 1, 11), { source: 'a.ts', line: 1, column: 41 });
  assert.deepEqual(originalAt(map, 3, 6), { source: 'b.ts', line: 100, column: 3 });
  assert.deepEqual(originalAt(map, 3, 1), { source: 'b.ts', line: 100, column: 3 }, 'before the first place of a line: that one');
  assert.deepEqual(originalAt(map, 3, 500), { source: 'a.ts', line: 8, column: 4 });
  assert.deepEqual(originalAt({ ...map, sourceRoot: '/src/' }, 1, 1).source, '/src/a.ts');
  assert.deepEqual([originalAt(map, 2, 1), originalAt(map, 4, 1), originalAt({}, 1, 1)], [null, null, null]);
});

test('a map that is broken in one line tells the lines before it', () => {
  const map = { mappings: 'AAAA;AACA;AA?A;AACA', sources: ['a.ts'] };
  assert.deepEqual([1, 2, 3, 4].map((line) => originalAt(map, line, 1)?.line ?? null), [1, 2, null, null]);
});

test('a map of several parts, as Turbopack makes them', () => {
  const map = { sections: [{ offset: { line: 0, column: 0 }, map: mapOf([[[0, 0, 0, 0]]]) }, { offset: { line: 5, column: 8 }, map: mapOf([[[0, 1, 1, 0]], [[0, 1, 2, 0]]]) }] };
  assert.deepEqual([originalAt(map, 1, 3), originalAt(map, 6, 9), originalAt(map, 7, 1)].map((one) => `${one.source}:${one.line}`), ['a.ts:1', 'b.ts:2', 'b.ts:3']);
});

test('many places in the map of a whole bundle: it is taken apart only once', () => {
  const map = mapOf(Array.from({ length: 50_000 }, (_, line) => [[0, 0, line, 0], [4, 0, line, 4], [9, 0, line, 9]])), start = performance.now();
  for (let i = 0; i < 2_000; i++) assert.equal(originalAt(map, 49_000 + (i % 1_000), 6).line, 49_000 + (i % 1_000));
  const took = performance.now() - start;
  assert.ok(took < allowed(1_500), `took ${Math.round(took)} ms`);    // it was about 20 000 when each place read the map from its beginning
});
