// Run against a started app whose tables were just loaded from schema.sql: APP_URL=http://127.0.0.1:3000 node --test app.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

const base = process.env.APP_URL;
const get = async (path) => (await fetch(new URL(path, base))).json();
const post = async (path) => {
  const response = await fetch(new URL(path, base), { method: 'POST' });
  return { status: response.status, body: await response.json() };
};

test('the balance of a player is returned', async () => {
  assert.deepEqual(await get('/api/me?id=u2'), { id: 'u2', name: 'Player 2', coins: 50 });
});

test('buying costs 30 coins', async () => {
  assert.deepEqual(await post('/api/buy?id=u3'), { status: 200, body: { coins: 20 } });
  assert.equal((await get('/api/me?id=u3')).coins, 20);
});

test('the daily reward adds 100 coins', async () => {
  assert.deepEqual(await post('/api/daily?id=u4'), { status: 200, body: { coins: 150 } });
});

test('an unknown player is not found', async () => {
  assert.equal((await fetch(new URL('/api/me?id=nobody', base))).status, 404);
});

test('every page is served', async () => {
  for (const path of ['/client', '/server', '/players/2?size=5']) assert.equal((await fetch(new URL(path, base))).status, 200);
});
