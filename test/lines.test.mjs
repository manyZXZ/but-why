// Which line a query belongs to when a helper sends it.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { answerPage } from '../dist/collector/api.js';
import { Lines } from '../dist/collector/lines.js';
import { HistoryStore } from '../dist/collector/store.js';
import { startApp, until } from './support/app.mjs';
import { shownAs } from './support/history.mjs';
import { startPostgres } from './support/postgres.mjs';
import { world } from './support/world.mjs';

let postgres, app;

before(async () => {
  postgres = await startPostgres();
  await postgres.sql(`create table players (id text primary key, name text, coins integer not null);
    create table orders (id serial primary key, player_id text not null, price integer not null);
    insert into players select 'p' || n, 'Player ' || n, 100 from generate_series(0, 9) n;`);
  app = await startApp([process.execPath, 'app.mjs'], { cwd: fileURLToPath(new URL('fixtures/lines', import.meta.url)), env: { DATABASE_URL: postgres.url } });
});
after(async () => {
  await app?.stop();
  await postgres?.stop();
});

async function visit(route, id = 'p1', method = 'GET') {
  const { requestId, status, body } = await app.get(`/${route}?id=${id}`, { method });
  assert.equal(status, 200, body);
  await until(() => app.events.some((e) => e.t === 'response' && e.id === requestId), `the events of /${route}`);
  return requestId;
}

/** The history of everything the app has told so far. */
async function history() {
  await until(() => app.events.some((e) => e.t === 'catalog'), 'the catalog');
  const store = new HistoryStore();
  await store.add(app.events, 'run');
  await store.settled();
  return store;
}

const textOf = ({ file, line }) => `${file}:${line}`;
const at = (mark, file = 'app.mjs') => textOf(app.site(file, mark));

for (const name of ['query', 'timed', 'own', 'sql', 'one']) test(`${name}(): a query belongs to the line that called the helper`, async () => {
  const request = await visit(name), store = await history();
  assert.deepEqual(store.request(request).queries.map(textOf), [at(`${name} pays`), at(`${name} orders`), at(`${name} reads`)]);
  const [read] = store.reads([request]).filter(({ cell, fromWrite }) => cell.column === 'coins' && !fromWrite), [write] = store.writes(read.cell);
  assert.deepEqual([textOf(write.site), textOf(read.site)], [at(`${name} pays`), at(`${name} reads`)]);
});

test('a query that is built in place stays there, whatever it changes', async () => {
  const requests = [await visit('rename'), await visit('refill')], store = await history();
  assert.deepEqual(requests.map((id) => store.request(id).queries.map(textOf)), [[at('change', 'lib/players.mjs')], [at('change', 'lib/players.mjs')]]);
});

test('two queries in one line are no helper', async () => {
  const requests = [await visit('withOrders'), await visit('withoutOrders')], store = await history(), load = at('load', 'lib/players.mjs');
  assert.deepEqual(requests.map((id) => store.request(id).queries.map(textOf)), [[load, load], [load]]);
});

test('another line that reads the cell through the same helper is not the same line again: the first value is still found', async () => {
  const requestIds = [await visit('header', 'p7'), await visit('buy', 'p7', 'POST'), await visit('wallet', 'p7')];
  const sources = { store: await history(), root: () => null, readNow: async () => ({ stored: '70' }) };
  const { source } = await answerPage(sources, 'card', { requestIds, shown: shownAs('100', { origin: 'state' }), label: null, page: '/', lang: 'en' });
  assert.deepEqual([source.kind, source.read && textOf(source.read.site)], ['weak', at('header')]);
});

// ---- Without an app: `lib/db.ts:6` sends what the lines behind it ask for

const HELPER = 'lib/db.ts:6', PAGE = 'app/orders/page.tsx:9', ACTION = 'app/orders/actions.ts:14';
const READ = 'select id, status from orders where id = $1', WRITE = 'update orders set status = $1 where id = $2';
const orders = () => world({ orders: { id: 'int4!', status: 'text' }, users: { id: 'int4!', name: 'text' } });
const row = (status) => ({ table: 'orders', rows: [{ id: 12, status }] });
/** The lines that the history names for the queries of a request. */
async function linesOf(w, id) {
  await w.arrive();
  return w.store.request(id).queries.map(textOf);
}

test('a server action has rendered the page again, all through one helper: the old value is not stale', async () => {
  const act = () => orders().request('open', 'GET /orders/12').sql('open', [HELPER, PAGE], READ, [12], row('pending')).response('open')
    .request('ship', 'POST /orders/12', { click: 'Ship' }).sql('ship', [HELPER, ACTION], WRITE, ['shipped', 12], { rowCount: 1 });
  const said = (w) => w.response('ship').cause('pending', ['open', 'ship'], 'shipped', { origin: 'server' });
  assert.equal(await said(act()), `stale: ${ACTION}`, 'it did not render it');
  assert.equal(await said(act().sql('ship', [HELPER, PAGE], READ, [12], row('shipped'))), 'no');
});

test('what the history has already gets its line as soon as another kind of query comes through the helper', async () => {
  const w = orders().request('ship', 'POST /ship').sql('ship', [HELPER, ACTION], WRITE, ['shipped', 12], { rowCount: 1 });
  assert.deepEqual(await linesOf(w, 'ship'), [HELPER], 'nothing else came through it');
  const [write] = w.store.writes({ db: 'app:1', schema: 'public', table: 'orders', key: { id: '12' }, column: 'status' });
  w.request('open', 'GET /orders/12').sql('open', [HELPER, PAGE], READ, [12], row('shipped'));
  assert.deepEqual([await linesOf(w, 'open'), await linesOf(w, 'ship'), textOf(write.site)], [[PAGE], [ACTION], ACTION]);
});

test('every line that wrote in a request is told once, also when nobody knew yet that they share a helper', async () => {
  const NOTE = 'app/orders/notes.ts:3', w = orders().request('ship', 'POST /ship');
  for (const [place, id] of [[ACTION, 12], [NOTE, 13], [ACTION, 14]]) w.sql('ship', [HELPER, place], WRITE, ['shipped', id], { rowCount: 1 });
  const wrote = async () => {
    await w.arrive();
    return w.store.request('ship').wrote.map(({ table, site }) => [table.table, textOf(site)]);
  };
  assert.deepEqual(await wrote(), [['orders', HELPER]]);
  w.sql('ship', [HELPER, PAGE], READ, [12], row('shipped'));
  assert.deepEqual(await wrote(), [['orders', ACTION], ['orders', NOTE]]);
});

test('one table with other columns, and texts without a table: that makes no line a helper', async () => {
  const w = orders().request('open', 'GET /orders').request('more', 'GET /more');
  const texts = [READ, 'select status from orders', 'select id from archive.orders order by id limit $1'];
  const without = ['begin', 'set local lock_timeout = 100', 'select 1', "select set_config('app.user', $1, true)", 'commit', 'nonsense'];
  // Each from a line of its own: with a second kind the queries would belong to those.
  for (const [i, text] of texts.entries()) w.sql('open', [HELPER, `app/orders/page.tsx:${i + 1}`], text);
  for (const [i, text] of without.entries()) w.sql('more', [HELPER, `app/more/page.tsx:${i + 1}`], text);
  assert.deepEqual(new Set(await linesOf(w, 'open')), new Set([HELPER]));
});

test('Prisma: model and action are the kind. Raw SQL that the event does not show, and what Drizzle made of a query, are none', async () => {
  const lines = new Lines(), helper = { file: 'lib/repository.ts', line: 8, block: 'find', spot: '1' };
  const send = async (line, via, model, action) => {
    const stack = [helper, { file: 'app.ts', line, block: `${line}`, spot: '1' }];
    return (await lines.place({ t: 'objects', via, model, action, site: null, stack })).site;
  };
  const first = await send(1, 'prisma', 'User', 'findUnique');
  await send(2, 'prisma', 'User', 'findUnique');
  await send(3, 'prisma', null, 'queryRaw');
  await send(4, 'drizzle', 'orders', 'findMany');
  assert.deepEqual(first, { file: 'lib/repository.ts', line: 8 });
  await send(5, 'prisma', 'Order', 'findUnique');
  assert.deepEqual(first, { file: 'app.ts', line: 1 });
});

test('a line that sends several tables itself keeps its queries: they all come through whoever calls it', async () => {
  const LOOP = 'lib/clean.ts:7', texts = ['delete from orders', 'delete from users', 'delete from carts'];
  const w = orders().request('a', 'GET /a').request('b', 'GET /b');
  // Before the first `await` V8 names the place of the call, afterwards that of the `await` around it.
  for (const [i, text] of texts.entries()) w.sql('a', [LOOP, i ? 'app/a.ts:3@a await' : 'app/a.ts:4@a call'], text);
  assert.deepEqual(await linesOf(w, 'a'), [LOOP, LOOP, LOOP]);
  w.sql('b', [LOOP, 'app/b.ts:5@b call'], texts[0]).sql('b', [LOOP, 'app/b.ts:5@b await'], texts[1]).sql('b', [LOOP, 'app/b.ts:5@b await'], texts[2]);
  assert.deepEqual([await linesOf(w, 'a'), await linesOf(w, 'b')], [[LOOP, LOOP, LOOP], [LOOP, LOOP, LOOP]]);
});

test('a line that sends several tables, for somebody who does not wait: what V8 cannot tell the caller of proves nothing', async () => {
  const LOOP = 'lib/clean.ts:7', w = orders().request('a', 'GET /a');
  w.sql('a', [LOOP, 'app/a.ts:3@a'], 'delete from orders').sql('a', [LOOP], 'delete from users').sql('a', [LOOP], 'delete from carts');
  assert.deepEqual(await linesOf(w, 'a'), [LOOP, LOOP, LOOP]);
});

test('one function that reaches the same tables through several helpers: only what came through this one counts', async () => {
  const FIND = 'lib/repository.ts:3@find', LIST = 'lib/repository.ts:8@list', w = orders().request('a', 'GET /a').request('b', 'GET /b');
  w.sql('a', [FIND, 'app/a.ts:5@a'], READ).sql('a', [LIST, 'app/a.ts:5@a'], 'select name from users');
  w.sql('b', [FIND, 'app/b.ts:7@b'], 'select name from users').sql('b', [LIST, 'app/b.ts:7@b'], READ);
  assert.deepEqual([await linesOf(w, 'a'), await linesOf(w, 'b')], [['app/a.ts:5', 'app/a.ts:5'], ['app/b.ts:7', 'app/b.ts:7']]);
});

test('a helper on a helper, and one that only one function has used yet', async () => {
  const ONE = 'lib/one.ts:4', w = orders().request('a', 'GET /a').request('b', 'GET /b');
  w.sql('a', [HELPER, ONE, 'app/a.ts:3@a'], READ).sql('a', [HELPER, ONE, 'app/a.ts:4@a'], WRITE);
  assert.deepEqual(await linesOf(w, 'a'), [HELPER, HELPER], 'it could be a line that always sends both');
  w.sql('b', [HELPER, ONE, 'app/b.ts:5@b'], 'select name from users');
  assert.deepEqual([await linesOf(w, 'a'), await linesOf(w, 'b')], [[HELPER, HELPER], [HELPER]], 'both came through the other helper');
  w.sql('b', [HELPER, 'app/b.ts:6@b'], 'select id from carts');
  assert.deepEqual([await linesOf(w, 'a'), await linesOf(w, 'b')], [['app/a.ts:3', 'app/a.ts:4'], ['app/b.ts:5', 'app/b.ts:6']]);
});

test('after an edit a helper is still known in its new line, and another query in a line where one was makes no helper', async () => {
  const LIST = 'lib/queries.ts:11', SHOP = 'app/shop/page.tsx:3', HOME = 'app/page.tsx:5', w = orders().request('before', 'GET /').request('after', 'GET /');
  w.sql('before', [`${LIST}@1`, SHOP], READ).sql('after', [`${LIST}@2`, HOME], 'select name from users');
  assert.deepEqual([await linesOf(w, 'before'), await linesOf(w, 'after')], [[LIST], [LIST]]);
  w.sql('before', ['lib/db.ts:6@one', PAGE], READ).sql('before', ['lib/db.ts:6@one', ACTION], WRITE);
  w.request('later', 'GET /').sql('later', ['lib/db.ts:7@one', PAGE], READ);
  assert.deepEqual(await linesOf(w, 'later'), [PAGE]);
});

test('a query of which only the line is known keeps it: one object for one line', async () => {
  const lines = new Lines(), site = { file: 'a.ts', line: 1 };
  const placed = async (site) => (await lines.place({ t: 'sql', text: READ, site })).site;
  assert.deepEqual([await placed(site), await placed(null)], [site, null]);
  assert.equal(await placed({ ...site }), await placed({ ...site }));
});

test('10,000 stacks are kept, those that were used last, and a helper stays known', async () => {
  const lines = new Lines(), helper = { file: 'db.ts', line: 6, block: 'query', spot: '1' };
  const send = async (line, text = READ) => {
    const { site } = await lines.place({ t: 'sql', site: null, text, stack: [helper, { file: 'app.ts', line, block: `${line}`, spot: '1' }] });
    return site;
  };
  const [first, second] = [await send(1), await send(2, WRITE)];
  assert.deepEqual([first, second], [{ file: 'app.ts', line: 1 }, { file: 'app.ts', line: 2 }]);
  for (let line = 3; line <= 10_001; line++) await send(line);
  assert.notEqual(await send(1), first);
  assert.deepEqual(await send(1), first);
  assert.equal(await send(3), await send(3));
  assert.deepEqual([lines.stacks.size, lines.codes.size], [10_000, 20_001]);
});
