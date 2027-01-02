import assert from 'node:assert/strict';
import { exec } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PACKED, unpack } from '../dist/overlay/packed.js';

// The lists are what devalue 6.0.4 writes for these values.
const row = { id: 5, name: 'Bowl', stock: 5 }, plain = (value) => JSON.parse(JSON.stringify(value));

test('every kind of value of SvelteKit and Nuxt is opened, and what a page cannot show is nothing', () => {
  for (const [list, value] of [
    [[{ id: 1, name: 2, stock: 1 }, 5, 'Bowl'], row],
    [[['null', 'id', 1, 'name', 2, 'stock', 1], 5, 'Bowl'], row],
    [[[-7, 4, 1, 1, 3, 2], 7, { id: 3, name: 4, stock: 3 }, 5, 'Bowl'], [null, 7, null, row]],
    [[[1, -2, 2], 1, { id: 3, name: 4, stock: 3 }, 5, 'Bowl'], [1, null, row]],
    [[['Map', 1, 2, 5, 3], 'a', { id: 3, name: 4, stock: 3 }, 5, 'Bowl', 'stock'], ['a', row, 'stock', 5]],
    [[['Set', 1, 4], { id: 2, name: 3, stock: 2 }, 5, 'Bowl', 3], [row, 3]], [[['Set']], []],
    [[{ a: 1, b: 5, c: 6 }, ['Ref', 2], { id: 3, name: 4, stock: 3 }, 5, 'Bowl', ['ShallowRef', 3], ['ShallowReactive', 7], { stock: 3 }], { a: row, b: 5, c: { stock: 5 } }],
    [[{ a: -1, b: 1, c: -6, d: -3, e: -4, stock: 2 }, null, 5], { b: null, c: 0, d: null, e: null, stock: 5 }],
    [[{ at: 1, big: 2, url: 3, day: 4 }, ['Date', '1970-01-01T00:00:00.000Z'], ['BigInt', '12345678901234567890'], ['URL', 'http://a/b'], ['Temporal.PlainDate', '2026-12-28']],
      { at: '1970-01-01T00:00:00.000Z', big: '12345678901234567890', url: 'http://a/b', day: '2026-12-28' }],
    [[{ a: 1, b: 2, c: 4, d: 5, stock: 6 }, ['RegExp', 'a', 'g'], ['Uint8Array', 3], ['ArrayBuffer', 'AQID'], ['Uint8Array', 'AQID'], ['Object', 6], 5], { a: null, b: null, c: null, d: null, stock: 5 }],
    [[[1, 2], 'Date', 'x'], ['Date', 'x']],
  ]) assert.deepEqual(plain(unpack(list)), value, JSON.stringify(list));
  const circle = unpack([{ id: 1, self: 0, twin: 2 }, 7, { of: 0 }]);
  assert.deepEqual([circle.id, circle.self === circle, circle.twin.of === circle], [7, true, true]);
});

test('the parts of a page of SvelteKit stay apart, and a record in one of them is no row of a list', () => {
  const data = [{ stock: 1 }, 5];
  assert.deepEqual(plain(unpack({ type: 'data', nodes: [null, { type: 'data', data }, { type: 'skip' }, { type: 'error', error: { message: 'x' } }, { type: 'data', data }] })), { 'node 1': { stock: 5 }, 'node 4': { stock: 5 } });
});

test('what is not packed is never read as if it were', () => {
  for (const json of [{ type: 'redirect', location: '/' }, { message: 'Not found' }, { items: [1] }, { nodes: [{ data: [{ id: 1 }, 5] }] }]) assert.equal(unpack(json), json);
  const deep = [...Array.from({ length: 200_000 }, (_, i) => [i + 1]), 5];
  for (const list of [[{ id: 1, stock: 5 }], [{ stock: 1 }, { stock: 2 }], [{ price: 1.5 }, 5, 6], [{ name: 'Bowl' }, 5], [], [['Ref', 0]], [[-7, 9, '__proto__', 1], { a: 2 }, 5], deep]) assert.equal(unpack(list), undefined);
  assert.equal(unpack({ type: 'data', nodes: [{ type: 'data', data: [{ id: 9 }] }] }), undefined);
  unpack(JSON.parse('[{"__proto__":1},{"polluted":2},5]'));
  assert.equal({}.polluted, undefined);
  assert.deepEqual(Object.keys(unpack([[-7, 4294967295, 4294967294, 1], 5])), ['4294967294']);
});

test('the addresses of packed data, also behind a page that ends in .html', () => {
  for (const path of ['/__data.json', '/shop/__data.json', '/shop.html__data.json', '/_payload.json', '/shop/_payload.json']) assert.ok(PACKED.test(path), path);
  for (const path of ['/data.json', '/my__data.json', '/__data.json/x', '/my_payload.json']) assert.ok(!PACKED.test(path), path);
});

test('the npm package holds the Python side, and nothing that Python has written beside it', async (t) => {
  const repo = fileURLToPath(new URL('..', import.meta.url)), folder = `${repo}/dist/python/_but_why/__pycache__`, written = `${folder}/other.cpython-311.pyc`;
  mkdirSync(folder, { recursive: true });
  writeFileSync(written, '');
  t.after(() => rmSync(written));
  const { stdout } = await promisify(exec)('npm pack --dry-run --json --ignore-scripts --offline', { cwd: repo, maxBuffer: 1 << 26 });
  const files = JSON.parse(stdout)[0].files.map((file) => file.path), parts = readdirSync(`${repo}/src/python/_but_why`).filter((name) => name.endsWith('.py'));
  for (const file of ['sitecustomize.py', ...parts.map((name) => `_but_why/${name}`)]) assert.ok(files.includes(`dist/python/${file}`), file);
  assert.deepEqual(files.filter((file) => file.includes('__pycache__') || file.endsWith('.pyc')), []);
});
