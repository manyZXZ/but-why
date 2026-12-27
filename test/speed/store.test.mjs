import test from 'node:test';
import assert from 'node:assert/strict';
import { HistoryStore } from '../../dist/collector/store.js';

const COLUMNS = { id: 'text', name: 'text', price: 'numeric', stock: 'int4', created_at: 'timestamptz' };
const catalog = { t: 'catalog', db: 'local', identity: 'shop:5:1', name: 'shop', searchPath: ['public'], timeZone: null,
  columns: Object.entries(COLUMNS).map(([column, type], i) => ({ tableId: 20_000, schema: 'public', table: 'products', columnId: i + 1, column, type, primaryKey: column === 'id' })) };
const product = (i) => ({ id: `p${i}`, name: `Product ${i}`, price: `${i % 700}.${10 + (i % 90)}`, stock: i % 400,
  created_at: new Date(Date.UTC(2026, 0, 1) + (i % 360) * 86_400_000 + i * 61_000).toISOString() });
const page = (id, from) => [{ t: 'request', id, method: 'GET', path: '/products', at: 1 },
  { t: 'sql', via: null, db: 'local', tx: null, text: 'select * from products limit 20', params: [], requestId: id, site: { file: 'app/page.tsx', line: 3 }, at: 1,
    fields: Object.keys(COLUMNS).map((name, i) => ({ name, codeName: null, tableId: 20_000, columnId: i + 1 })), rowCount: 20, truncated: false, error: null,
    rows: Array.from({ length: 20 }, (_, i) => Object.values(product(from + i))) }];
const shown = (i) => {
  const { id, name, price, stock, created_at } = product(i);
  return [id, name, `$${price}`, String(stock), new Date(created_at).toLocaleString('en-US')];
};

test('300 texts against 100,000 cells: under 300 ms', async () => {
  const texts = Array.from({ length: 60 }, (_, i) => shown(i)).flat();
  const times = [];
  for (let round = 0; round < 5; round++) {
    const store = new HistoryStore();
    await store.add([catalog], 'run');
    for (let i = 0; i < 1_000; i++) await store.add(page(`r${i}`, (i * 20) % 12_000), 'run');
    const start = performance.now();
    const found = texts.map((text) => store.find(text, ['en-US', 'tr'], ['r0', 'r1', 'r2']));
    times.push(performance.now() - start);
    assert.ok(found.every(({ fed }) => fed.length > 0));
    assert.ok(found.some(({ older }) => older.length > 0));
  }
  const median = times.sort((a, b) => a - b)[2];
  assert.ok(median < 300, `${times.map(Math.round)} ms`);
});
