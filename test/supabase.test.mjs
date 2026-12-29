import assert from 'node:assert/strict';
import test from 'node:test';
import { actionView, cardView } from '../dist/shared/sentences.js';
import { BASE, startSupabase } from './support/supabase.mjs';

// supabase-js asks the database from the page. The page tells the collector what it asked and what came back.

const ADA = { id: 1, name: 'Ada', coins: 50 }, BORA = { id: 2, name: 'Bora', coins: 40 };
const cellOf = ({ source }) => ({ kind: source.kind, ...(source.read && { table: source.read.cell.table, key: source.read.cell.key, column: source.read.cell.column, site: source.read.site }) });
const at = (file, line) => ({ file, line });
const causes = (card) => cardView(card, 'en').causes;

test('a value from supabase-js: table, column, row and line, and the page looks for the value now', async (t) => {
  const { sent, card, inAnswer } = await startSupabase(t);
  const load = await sent('GET players?select=id,name,coins&order=id', { json: [ADA, BORA], place: 'src/Players.jsx:12 load' });
  const found = await card('50', [inAnswer(load, 'coins', ADA)], { stored: 50 });
  assert.deepEqual(found.look, { base: BASE, schema: 'public', table: 'players', column: 'coins', key: { id: '1' } });
  assert.deepEqual(cellOf(found), { kind: 'strong', table: 'players', key: { id: '1' }, column: 'coins', site: at('src/Players.jsx', 12) });
  assert.deepEqual(found.now, { stored: '50' });
  assert.equal(found.requests[load].path, '/rest/v1/players');
  assert.match(found.prompt, /players\.coins, id = 1/);
  assert.match(found.prompt, /GET \/rest\/v1\/players, src\/Players\.jsx:12/);
});

test('names of the code, all columns, rows inside of rows and a single record', async (t) => {
  const { sent, card, inAnswer } = await startSupabase(t);
  const list = await sent('GET players?select=id,balance:coins,orders(id,total)', { json: [{ id: 1, balance: 77, orders: [{ id: 10, total: 12.5 }, { id: 11, total: 8 }] }, { id: 2, balance: 41, orders: [] }] });
  assert.deepEqual(cellOf(await card('77', [inAnswer(list, 'balance', { id: 1, balance: 77 })])).look, undefined);
  assert.deepEqual(cellOf(await card('77', [inAnswer(list, 'balance', { id: 1, balance: 77 })], { stored: 77 })), { kind: 'strong', table: 'players', key: { id: '1' }, column: 'coins', site: at('src/Players.jsx', 10) });
  assert.deepEqual(cellOf(await card('12.5', [inAnswer(list, 'total', { id: 10, total: 12.5 })], { stored: 12.5 })), { kind: 'strong', table: 'orders', key: { id: '10' }, column: 'total', site: at('src/Players.jsx', 10) });
  const one = await sent('GET players?select=*&id=eq.3', { json: { id: 3, name: 'Can', coins: 91 } });
  assert.deepEqual(cellOf(await card('91', [inAnswer(one, 'coins', { id: 3, name: 'Can', coins: 91 })], { stored: 91 })), { kind: 'strong', table: 'players', key: { id: '3' }, column: 'coins', site: at('src/Players.jsx', 10) });
  const spread = await sent('GET orders?select=id,...players(owner:name)', { json: [{ id: 10, owner: 'Zeynep' }] });
  assert.deepEqual(cellOf(await card('Zeynep', [inAnswer(spread, 'owner', { id: 10, owner: 'Zeynep' })])), { kind: 'weak', table: 'players', key: null, column: 'name', site: at('src/Players.jsx', 10) });
});

test('the row that the filter names, and a row that nothing names', async (t) => {
  const { sent, card, inAnswer } = await startSupabase(t);
  const one = await sent('GET players?select=coins&id=eq.1', { json: { coins: 63 } });
  assert.deepEqual(cellOf(await card('63', [inAnswer(one, 'coins', { coins: 63 })], { stored: 63 })).key, { id: '1' });
  const many = await sent('GET players?select=coins&name=eq.Ada', { json: [{ coins: 64 }] });
  const found = await card('64', [inAnswer(many, 'coins', { coins: 64 })]);
  assert.deepEqual([found.look, cellOf(found).key, found.now], [undefined, null, null], 'nobody can look for a row without its key');
  const some = await sent('GET players?select=coins&or=(id.eq.1,id.eq.2)&id=in.(1,2)&id=gt.0&id=not.eq.9', { json: [{ coins: 65 }] });
  assert.equal(cellOf(await card('65', [inAnswer(some, 'coins', { coins: 65 })])).key, null, 'these filters name no single row');
});

test('a relation that is named by its column says nothing about its table', async (t) => {
  const { sent, card, inAnswer } = await startSupabase(t);
  const list = await sent('GET orders?select=id,buyer:player_id(name),seller:players!orders_seller_fkey(id,name)', { json: [{ id: 10, buyer: { name: 'Umut' }, seller: { id: 4, name: 'Selin' } }] });
  const buyer = await card('Umut', [inAnswer(list, 'name', { name: 'Umut' })]);
  assert.equal(buyer.source.kind, 'missing');
  assert.ok(buyer.truncated, 'and the card says that it does not know all');
  assert.equal(cellOf(await card('Selin', [inAnswer(list, 'name', { id: 4, name: 'Selin' })], { stored: 'Selin' })).table, 'players');
});

test('who wrote the value: the button, the line, and the one before it', async (t) => {
  const { sent, card, inAnswer } = await startSupabase(t);
  await sent('GET players?select=id,coins', { json: [{ id: 1, coins: 50 }] });
  await sent('PATCH players?id=eq.1', { body: { coins: 150 }, range: '0-0/*', click: 'Daily reward', place: 'src/Players.jsx:20 daily' });
  const again = await sent('GET players?select=id,coins', { json: [{ id: 1, coins: 150 }] });
  const found = await card('150', [inAnswer(again, 'coins', { id: 1, coins: 150 })], { stored: 150 });
  assert.equal(found.writerSeen, true);
  assert.deepEqual([found.writes[0].site, found.requests[found.writes[0].requestId].label], [at('src/Players.jsx', 20), 'Daily reward']);
  assert.deepEqual([found.before.value, found.unseen, causes(found)], [50, 'no', []]);
});

test('a new row, one that an upsert changed, and rows that a write gives back', async (t) => {
  const { sent, card, inAnswer } = await startSupabase(t);
  const added = await sent('POST players?select=*', { status: 201, range: '*/*', body: { name: 'Can', coins: 3 }, json: { id: 7, name: 'Can', coins: 3 }, prefer: 'return=representation', click: 'New', place: 'src/Players.jsx:30 add' });
  const one = await card('Can', [inAnswer(added, 'name', { id: 7, name: 'Can', coins: 3 })], { stored: 'Can' });
  assert.deepEqual([cellOf(one).key, one.writes[0]?.site], [{ id: '7' }, at('src/Players.jsx', 30)]);
  await sent('POST players', { status: 201, range: '*/*', body: { id: 2, name: 'Bora', coins: 60 }, prefer: 'resolution=merge-duplicates', click: 'Upsert', place: 'src/Players.jsx:40 upsert' });
  const list = await sent('GET players?select=id,coins', { json: [{ id: 2, coins: 60 }] });
  const other = await card('60', [inAnswer(list, 'coins', { id: 2, coins: 60 })], { stored: 60 });
  assert.deepEqual([other.writerSeen, other.writes[0]?.site], [true, at('src/Players.jsx', 40)]);
});

test('an UPDATE that a rule of the database keeps out is not saved, and the card says so', async (t) => {
  const { sent, last } = await startSupabase(t);
  await sent('GET orders?select=id,status', { json: [{ id: 10, status: 'open' }] });
  await sent('PATCH orders?id=eq.10', { body: { status: 'paid' }, range: '*/*', click: 'Mark paid', place: 'src/orders.js:8 markPaid' });
  const action = await last();
  assert.deepEqual([action.diagnosis.kind, action.diagnosis.reason], ['not-saved', 'zero-rows']);
  const [cause] = actionView(action, 'en').causes;
  assert.match(cause.title, /Not saved: the write at src\/orders\.js:8 changed 0 rows/i);
  assert.match(cause.text.join(' '), /The row is there.*permission rule \(RLS\)/);
  assert.match(action.prompt, /permission rule \(RLS\)/);
  assert.match((await last('tr')).prompt, /izin kuralı \(RLS\)/);
});

test('an UPDATE of a row that nobody has seen: there may be none, or a rule hides it', async (t) => {
  const { sent, last } = await startSupabase(t);
  await sent('PATCH orders?id=eq.999', { body: { status: 'paid' }, range: '*/*', click: 'Mark paid' });
  const text = actionView(await last(), 'en').causes[0].text.join(' ');
  assert.match(text, /No row fits this filter, or a permission rule \(RLS\)/);
  assert.doesNotMatch(text, /The row is there/);
});

test('a DELETE never tells how many rows it took: what is still there tells it', async (t) => {
  const { sent, last, card, inAnswer } = await startSupabase(t);
  const list = await sent('GET orders?select=id,status', { json: [{ id: 10, status: 'open' }, { id: 11, status: 'sent' }] });
  await sent('DELETE orders?id=eq.10', { range: '*/*', left: 1, click: 'Remove', place: 'src/orders.js:15 remove' });
  assert.equal((await last()).diagnosis?.reason, 'zero-rows');
  await sent('DELETE orders?id=eq.11', { range: '*/*', left: 0, click: 'Remove 11', place: 'src/orders.js:15 remove' });
  assert.equal((await last()).diagnosis, null);
  const gone = await card('sent', [inAnswer(list, 'status', { id: 11, status: 'sent' })], { gone: true });
  assert.equal(gone.later[0]?.how, 'deleted');
  await sent('DELETE orders?status=eq.old', { range: '*/*', left: null, click: 'Clean', place: 'src/orders.js:20 clean' });
  assert.equal((await last()).diagnosis, null, 'nobody knows');
});

test('an error of the database is told, without the value in it', async (t) => {
  const { sent, last } = await startSupabase(t);
  await sent('POST orders', { status: 401, body: { player_id: 1, total: 5 }, click: 'Add', place: 'src/orders.js:25 add', json: { code: '42501', message: 'new row violates row-level security policy for table "orders"', details: null, hint: null } });
  const action = await last();
  assert.deepEqual([action.diagnosis.reason, action.request.status, action.request.errors[0].code, action.request.errors[0].write], ['error', 401, '42501', true]);
  assert.match(action.prompt, /row-level security policy for table "orders", src\/orders\.js:25|src\/orders\.js:25/);
  await sent('PATCH users?id=eq.1', { status: 400, body: { password: 'hunter2-secret' }, click: 'Password', json: { code: '22P02', message: 'invalid input syntax for type integer: "hunter2-secret"' } });
  assert.doesNotMatch(JSON.stringify(await last()), /hunter2/);
});

test('two buttons that read before either has written: the last one throws the other away', async (t) => {
  const { sent, card, inAnswer } = await startSupabase(t);
  const one = 'GET players?select=coins&id=eq.1';
  await sent(one, { json: { coins: 50 }, click: 'Buy', job: 'buy-1', place: 'src/Players.jsx:30 buy' });
  await sent(one, { json: { coins: 50 }, click: 'Daily', job: 'daily-1', place: 'src/Players.jsx:20 daily' });
  await sent('PATCH players?id=eq.1', { body: { coins: 150 }, range: '0-0/*', click: 'Daily', job: 'daily-1', place: 'src/Players.jsx:22 daily' });
  await sent('PATCH players?id=eq.1', { body: { coins: 20 }, range: '0-0/*', click: 'Buy', job: 'buy-1', place: 'src/Players.jsx:33 buy' });
  const load = await sent('GET players?select=id,coins', { json: [{ id: 1, coins: 20 }] });
  const found = await card('20', [inAnswer(load, 'coins', { id: 1, coins: 20 })], { stored: 20 });
  const [lost] = found.diagnoses;
  assert.deepEqual([lost?.kind, lost?.winner.site.line, lost?.overwritten.site.line, lost?.readBefore.value], ['lost-update', 33, 22, 50]);
  assert.match(causes(found)[0].text.join(' '), /"Buy".*50.*"Daily".*150/s);
});

test('no lost write: one button after the other, and one function that writes twice', async (t) => {
  const { sent, card, inAnswer } = await startSupabase(t);
  const one = 'GET players?select=coins&id=eq.1', patch = (coins, job, line) => sent('PATCH players?id=eq.1', { body: { coins }, range: '0-0/*', click: job, job, place: `src/Players.jsx:${line} ${job}` });
  await sent(one, { json: { coins: 50 }, click: 'daily', job: 'daily' });
  await patch(150, 'daily', 22);
  await sent(one, { json: { coins: 150 }, click: 'buy', job: 'buy' });
  await patch(120, 'buy', 33);
  await patch(110, 'buy', 35);
  const load = await sent('GET players?select=id,coins', { json: [{ id: 1, coins: 110 }] });
  assert.deepEqual((await card('110', [inAnswer(load, 'coins', { id: 1, coins: 110 })], { stored: 110 })).diagnoses, []);
});

test('a write that has read nothing by itself is not called a lost write', async (t) => {
  const { sent, card, inAnswer } = await startSupabase(t);
  await sent('GET players?select=id,coins', { json: [{ id: 1, coins: 50 }] });
  await sent('PATCH players?id=eq.1', { body: { coins: 150 }, range: '0-0/*', click: 'Daily', job: 'daily', place: 'src/Players.jsx:22 daily' });
  await sent('PATCH players?id=eq.1', { body: { coins: 60 }, range: '0-0/*', click: 'Set to 60', job: 'set', place: 'src/Players.jsx:40 set' });
  const load = await sent('GET players?select=id,coins', { json: [{ id: 1, coins: 60 }] });
  const found = await card('60', [inAnswer(load, 'coins', { id: 1, coins: 60 })], { stored: 60 });
  assert.deepEqual([found.diagnoses, found.writes.map(({ value }) => value)], [[], [60, 150]], 'the history shows both');
});

test('the screen is old: the page wrote the value and shows the one from before', async (t) => {
  const { sent, card, inAnswer } = await startSupabase(t);
  const load = await sent('GET players?select=id,name,coins', { json: [ADA, BORA] });
  await sent('PATCH players?id=eq.1', { body: { coins: 150 }, range: '0-0/*', click: 'Daily', place: 'src/Players.jsx:22 daily' });
  const found = await card('50', [inAnswer(load, 'coins', ADA)], { stored: 150 });
  assert.deepEqual([found.diagnoses[0]?.kind, found.diagnoses[0]?.writer?.site.line, found.now], ['stale', 22, { stored: '150' }]);
});

test('somebody else changed the row, a rule hides it, or the page could not look', async (t) => {
  const { sent, card, inAnswer } = await startSupabase(t);
  const load = await sent('GET players?select=id,name,coins', { json: [ADA] }), evidence = [inAnswer(load, 'coins', ADA)];
  const changed = await card('50', evidence, { stored: 99 });
  assert.deepEqual([changed.now, changed.unseen], [{ stored: '99' }, 'yes']);
  const gone = await card('50', evidence, { gone: true });
  assert.match(gone.prompt, /gone, or a permission rule \(RLS\) hides it/);
  assert.match((await card('50', evidence, { error: 'HTTP 401' })).prompt, /I could not read the current value/);
  for (const now of [{ stored: { a: 1 } }, 7, { nothing: 1 }]) assert.ok('error' in (await card('50', evidence, now)).now, JSON.stringify(now));
});

test('dates, true and false, and big numbers keep one form', async (t) => {
  const { sent, card, inAnswer } = await startSupabase(t);
  const row = { id: 5, done: false, total: 12.5, paid_at: '2026-12-29T10:00:00+00:00' };
  const load = await sent('GET orders?select=*', { json: [row] });
  await sent('PATCH orders?id=eq.5', { body: { done: true, paid_at: '2026-12-29T11:30:00.000Z', total: '20.50' }, range: '0-0/*', click: 'Pay' });
  const found = await card('false', [inAnswer(load, 'done', row)], { stored: true });
  assert.deepEqual([found.now, found.later[0].stored], [{ stored: 'true' }, 'true']);
  const again = await sent('GET orders?select=*', { json: [{ ...row, done: true, paid_at: '2026-12-29T11:30:00+00:00', total: 20.5 }] });
  const paid = await card('20.5', [inAnswer(again, 'total', { ...row, total: 20.5 })], { stored: 20.5 });
  assert.deepEqual([paid.writes[0]?.stored, paid.unseen], ['20.5', 'no']);
});

test('a function that sends every query: the line that called it counts', async (t) => {
  const { sent, card, inAnswer } = await startSupabase(t);
  const load = await sent('GET players?select=id,name', { json: [{ id: 1, name: 'Ada' }], place: 'src/db.js:3 table < src/Players.jsx:12 load' });
  await sent('GET orders?select=id,status', { json: [{ id: 10, status: 'open' }], place: 'src/db.js:3 table < src/orders.js:7 list' });
  assert.deepEqual(cellOf(await card('Ada', [inAnswer(load, 'name', { id: 1, name: 'Ada' })], { stored: 'Ada' })).site, at('src/Players.jsx', 12));
});

test('a line outside of the project is no line of the app', async (t) => {
  const { sent, card, inAnswer } = await startSupabase(t);
  const load = await sent('GET players?select=id,name', { json: [{ id: 1, name: 'Ada' }], place: '../../../etc/passwd:3 x < node_modules/lib/index.js:4 y < src/Players.jsx:12 load' });
  assert.deepEqual(cellOf(await card('Ada', [inAnswer(load, 'name', { id: 1, name: 'Ada' })], { stored: 'Ada' })).site, at('src/Players.jsx', 12));
});

test('a function of the database: nobody knows what it read or wrote, and the card does not say otherwise', async (t) => {
  const { sent, last, card, inAnswer } = await startSupabase(t);
  const add = await sent('POST rpc/add_coins', { status: 200, body: { player: 1, amount: 5 }, json: 55, click: 'Add 5', place: 'src/Players.jsx:50 add' });
  const action = await last();
  assert.equal(action.diagnosis, null);
  assert.match(action.line, /add_coins/);
  assert.doesNotMatch(action.line, /no write seen/);
  assert.equal((await card('55', [inAnswer(add, 'coins', { coins: 55 })])).source.kind, 'missing');
});

test('a value that nobody was seen to write: the function that was called in between, but no word that it wrote', async (t) => {
  const { sent, last, card, inAnswer } = await startSupabase(t), row = (coins) => ({ json: [{ id: 1, coins }], place: 'src/Players.jsx:12 load' });
  const ask = async (id, coins) => card(String(coins), [inAnswer(id, 'coins', { id: 1, coins })], { stored: coins });
  await sent('GET players?select=id,coins', row(50));
  await sent('PATCH players?id=eq.1', { body: { coins: 20 }, range: '0-0/*', click: 'Buy', place: 'src/Players.jsx:30 buy' });
  await sent('POST rpc/add_coins', { status: 200, body: { player: 1, amount: 5 }, json: 25, click: 'Bonus', place: 'src/Players.jsx:50 bonus' });
  const bonus = await last(), after = await ask(await sent('GET players?select=id,coins', row(25)), 25);
  assert.deepEqual([after.unseen, after.suspect.site.line, after.writes.map(({ value }) => value)], ['maybe', 50, [20]]);
  assert.match(after.prompt, /Current value: 25\. A database function was called here, and I do not see what it writes: src\/Players\.jsx:50/);
  assert.deepEqual([bonus.request.writes, bonus.request.tableWrites, bonus.request.wrote, bonus.diagnosis], [0, [], [], null], 'it may only have read');
  // One that only reads, by its method, and one that failed.
  await sent('GET rpc/level?player=1', { json: 3, place: 'src/Players.jsx:60 level' });
  await sent('POST rpc/add_coins', { status: 400, body: {}, json: { code: 'P0001', message: 'no' }, place: 'src/Players.jsx:61 bonus' });
  assert.equal((await ask(await sent('GET players?select=id,coins', row(31)), 31)).unseen, 'yes');
  // A value that a write explains is still that write's.
  await sent('PATCH players?id=eq.1', { body: { coins: 70 }, range: '0-0/*', place: 'src/Players.jsx:30 buy' });
  await sent('POST rpc/add_coins', { status: 200, body: {}, json: 70, place: 'src/Players.jsx:50 bonus' });
  const same = await ask(await sent('GET players?select=id,coins', row(70)), 70);
  assert.deepEqual([same.writes[0].value, same.writerSeen, same.unseen], [70, true, 'no']);
});

test('secrets stay hidden: in a column, in JSON, in a filter and in what is written', async (t) => {
  const { sent, card, last, inAnswer } = await startSupabase(t);
  const row = { id: 1, api_token: 'tok_abcdef123456', settings: { password: 'swordfish-99', theme: 'dark' } };
  const load = await sent('GET users?select=*&invite_token=eq.inv-778899', { json: [row] });
  const token = await card('tok_abcdef123456', [inAnswer(load, 'api_token', { id: 1, api_token: row.api_token })], { stored: 'tok_abcdef123456' });
  assert.equal(token.source.read.value, '•••');
  assert.doesNotMatch(JSON.stringify(token), /tok_abcdef/);
  for (const secret of ['swordfish-99', 'inv-778899']) assert.doesNotMatch(JSON.stringify(await card(secret, [])), new RegExp(secret));
  await sent('PATCH users?id=eq.1', { body: { password: 'new-pass-4711' }, range: '0-0/*', click: 'Save' });
  assert.doesNotMatch(JSON.stringify([await last(), await card('new-pass-4711', [])]), /new-pass|\b4711\b/);
});

test('secrets stay hidden where no column of the query names them: given to a function, asked inside of JSON or of another table, and in a long list', async (t) => {
  const { sent, card, last } = await startSupabase(t);
  const failed = (message) => ({ status: 400, json: { code: 'P0001', message } });
  const isHidden = async (secret, where) => {
    for (const told of [await last(), await card(secret, [])]) assert.doesNotMatch(JSON.stringify(told), new RegExp(secret), where);
  };
  await sent('POST rpc/sign_in', { body: { email: 'ada@example.com', password: 'hunter2-secret' }, click: 'Sign in', ...failed('wrong password hunter2-secret') });
  await isHidden('hunter2-secret', 'an argument of a function');
  await sent('POST rpc/sign_up', { body: { person: { name: 'Ada', password: 'inner-pass-31' } }, click: 'Sign up', ...failed('too weak: inner-pass-31') });
  await isHidden('inner-pass-31', 'inside of an argument');
  await sent('GET rpc/check_invite?invite_token=inv-778899', { click: 'Check', ...failed('no such invite inv-778899') });
  await isHidden('inv-778899', 'an argument in the address');
  await sent('POST rpc/invites?invite_token=eq.inv-445566', { body: {}, click: 'Find', ...failed('no such invite inv-445566') });
  await isHidden('inv-445566', 'a filter on what a function gives');
  await sent('PATCH users?settings->>password=eq.json-pass-12', { body: { name: 'Ada' }, click: 'Rename', ...failed('nobody with json-pass-12') });
  await isHidden('json-pass-12', 'a filter inside of JSON');
  await sent('PATCH users?sessions.api_token=in.(tok-aaa-111,"tok-bbb-222")', { body: { name: 'Ada' }, click: 'Rename 2', ...failed('neither tok-aaa-111 nor tok-bbb-222') });
  await isHidden('tok-aaa-111', 'a filter of another table');
  await isHidden('tok-bbb-222', 'the second one in its list');
  await sent('PATCH users?sessions.or=(api_token.eq.tok-ccc-333,id.eq.4)', { body: { name: 'Ada' }, click: 'Rename 3', ...failed('not tok-ccc-333') });
  await isHidden('tok-ccc-333', '`or` of another table');
  const many = Array.from({ length: 201 }, (_, i) => ({ id: i + 1, api_token: `tok-many-${i + 1000}` }));
  await sent('POST users', { body: many, sent: 450, click: 'Import', ...failed('twice: tok-many-1007') });
  await isHidden('tok-many-1007', 'one of more rows than are taken apart');
  await sent('POST users', { body: many, sent: 450, click: 'Import again', ...failed('twice: tok-many-9999') });
  assert.doesNotMatch(JSON.stringify(await last()), /tok-many-9999/, 'one of those that the page did not tell');
});

test('the terminal hears of it once there is a request, and not before', async (t) => {
  const { collector, post, sent } = await startSupabase(t), heard = [];
  collector.onWatching('run', ({ name, known }) => heard.push([name, known]));
  heard.length = 0;
  assert.deepEqual(await post('/api/supabase', { tab: 'tab', calls: [] }), { taken: 0 });
  assert.deepEqual(heard, []);
  await sent('GET players?select=*', { json: [{ id: 1, coins: 50 }] });
  assert.deepEqual(heard, [['supabase-js (browser)', true], ['library', true], ['other library', true]]);
  await sent('GET players?select=*', { json: [{ id: 1, coins: 50 }] });
  assert.equal(heard.length, 3);
});

test('a page can tell nothing but this: no request of the app, no other form, no end of rows', async (t) => {
  const { post, sent, card, inAnswer, collector } = await startSupabase(t);
  const good = { id: 'page-00000000-0000-4000-8000-000000000001', base: BASE, schema: 'public', table: 'players', rpc: false, method: 'GET', query: [['select', '*']], prefer: '', status: 200, range: null, body: null, json: [ADA], cut: false,
    at: Date.now(), done: Date.now(), clickId: null, label: null, job: null, left: null, places: [] };
  const taken = async (call) => (await post('/api/supabase', { tab: 'tab', calls: [call] })).taken;
  for (const wrong of [{ id: 'app-page' }, { id: 'page-1' }, { base: 'postgres://localhost/app' }, { base: 'javascript:1' }, { method: 'TRACE' }, { table: '' }, { table: 7 }, { status: 'x' }, { query: 'select' }, { query: [['a']] }, { at: 'now' }, { schema: null }]) {
    assert.equal(await taken({ ...good, ...wrong }), 0, JSON.stringify(wrong));
  }
  assert.deepEqual(await post('/api/supabase', { tab: 'tab', calls: 'x' }), { taken: 0 });
  assert.deepEqual(await post('/api/supabase', { tab: 7, calls: [good] }), { taken: 0 });
  assert.equal(await taken(good), 1);
  assert.equal(await taken(good), 0, 'one id counts once');
  assert.equal(collector.store.request('app-page').method, 'GET');
  // What comes from the future would hide everything after it.
  assert.equal(await taken({ ...good, id: 'page-00000000-0000-4000-8000-000000000002', method: 'PATCH', query: [['id', 'eq.1']], body: { coins: 1 }, range: '0-0/*', at: 9e15, done: 9e15 }), 1);
  assert.ok(collector.store.request('page-00000000-0000-4000-8000-000000000002').at <= Date.now());
  const many = await sent('GET items?select=id,name', { json: Array.from({ length: 1_000 }, (_, i) => ({ id: i, name: `item number ${i}` })) });
  assert.deepEqual(cellOf(await card('item number 150', [inAnswer(many, 'name', { id: 150, name: 'item number 150' })], { stored: 'item number 150' })).key, { id: '150' });
  assert.ok((await card('item number 950', [])).truncated);
});
