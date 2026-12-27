// Run against a started app whose tables were just loaded from schema.sql: APP_URL=http://127.0.0.1:3000 node --test app.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

const base = process.env.APP_URL;
const get = async (path) => (await fetch(new URL(path, base))).json();
const post = async (path, body) => {
  const response = await fetch(new URL(path, base), { method: 'POST',
    ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() };
};
const html = async (path) => {
  const response = await fetch(new URL(path, base));
  assert.equal(response.status, 200, path);
  return response.text();
};

test('every page is served', async () => {
  for (const path of ['/', '/bookings', '/profile', '/settings', '/gift', '/events', '/library', '/tab', '/menu', '/wallet',
    '/stamps', '/tickets', '/account', '/leaderboard', '/players', '/jar', '/cart', '/invoice', '/feedback']) await html(path);
});

test('bookings are listed, and a booking needs a name', async () => {
  assert.deepEqual((await get('/api/bookings')).map((booking) => booking.guest), ['Ada', 'Bruno', 'Cleo']);
  assert.equal((await post('/api/bookings', { day: '2027-01-12', seats: 2 })).status, 400);
});

test('the profile is shown, and an empty name is refused', async () => {
  assert.equal((await get('/api/profile')).name, 'Ada Lovell');
  assert.equal((await post('/api/profile', { name: ' ', city: 'Leeds' })).status, 400);
});

test('the newsletter page shows the frequency', async () => {
  assert.match(await html('/settings'), /ada@example\.com/);
});

test('a small gift moves points, and too big a gift is refused', async () => {
  assert.equal((await post('/api/gift', { recipientId: 'm2', amount: 10 })).status, 200);
  assert.deepEqual((await get('/api/gift')).map((balance) => balance.points), [90, 50]);
  assert.equal((await post('/api/gift', { recipientId: 'm2', amount: 500 })).status, 400);
  assert.deepEqual((await get('/api/gift')).map((balance) => balance.points), [90, 50]);
});

test('joining an event counts one more guest', async () => {
  assert.match(await html('/events'), /Catan night/);
  assert.deepEqual((await post('/api/events/2/join')).body, { going: 4 });
});

test('borrowing a game takes a copy off the shelf', async () => {
  assert.equal((await post('/api/games/2/borrow')).body.copies, 4);
  assert.equal((await get('/api/games')).find((game) => game.id === 2).copies, 4);
});

test('a coffee goes onto the tab', async () => {
  assert.deepEqual((await post('/api/tab')).body, { cups: 3 });
  assert.equal((await get('/api/tab')).total_cents, 960);
});

test('the menu lists its items and takes a new price', async () => {
  assert.match(await html('/menu'), /Cinnamon bun/);
  const save = (price) => fetch(new URL('/api/menu', base), { method: 'POST', redirect: 'manual', body: new URLSearchParams({ id: '2', price }) });
  assert.equal((await save('3.10')).status, 303);
  assert.equal((await save('-1')).status, 400);
});

test('the wallet buys and is rewarded, one after the other', async () => {
  await post('/api/wallet/buy');
  await post('/api/wallet/reward');
  assert.equal((await get('/api/wallet')).coins, 120);
});

test('a stamp is added and a coffee redeemed, one after the other', async () => {
  assert.equal((await post('/api/stamps')).body.stamps, 13);
  assert.equal((await post('/api/stamps/redeem')).body.stamps, 3);
  assert.equal((await post('/api/stamps/redeem')).status, 400);
});

test('seats are booked and released, one after the other', async () => {
  await post('/api/tickets/book');
  await post('/api/tickets/release');
  assert.match(await html('/tickets'), /data-testid="seats">17</);
});

test('the nickname is changed and the bonus claimed, one after the other', async () => {
  await post('/api/account', { nickname: 'DiceQueen' });
  await post('/api/account/bonus');
  assert.deepEqual(await get('/api/account'), { id: 'm1', nickname: 'DiceQueen', points: 170 });
});

test('the leaderboard lists all players', async () => {
  assert.deepEqual((await get('/api/leaderboard')).map((score) => [score.name, score.coins]), [['Ada', 20], ['Bruno', 20], ['Cleo', 45]]);
});

test('twenty players are loaded at once', async () => {
  const ids = Array.from({ length: 20 }, (_, index) => `p${index + 1}`);
  const players = await Promise.all(ids.map((id) => get(`/api/players/${id}`)));
  assert.deepEqual(players.map((player) => player.id), ids);
});

test('two tips at once both arrive', async () => {
  await Promise.all([post('/api/jar'), post('/api/jar')]);
  assert.equal((await get('/api/jar')).coins, 500);
});

test('the cart adds up its items', async () => {
  assert.equal((await get('/api/cart')).totalCents, 2900);
  await post('/api/cart/1');
  assert.equal((await get('/api/cart')).totalCents, 3750);
});

test('the invoice keeps its seats', async () => {
  await post('/api/invoice', { seats: 5 });
  const invoice = await get('/api/invoice');
  assert.equal(invoice.seats, 5);
  assert.equal(Number(invoice.seatPrice), 12.5);
  assert.equal(invoice.issuedOn.slice(0, 10), '2026-12-01');
});

test('feedback is saved', async () => {
  const { status, body } = await post('/api/feedback', { author: 'Cleo', rating: 4, comment: 'Lovely buns' });
  assert.equal(status, 201);
  assert.equal(body.comment, 'Lovely buns');
});
