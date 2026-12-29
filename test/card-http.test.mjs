import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startCollector } from '../dist/collector/server.js';
import { shownAs } from './support/history.mjs';

const COLUMNS = { users: { id: 'text', email: 'text', coins: 'int4', level: 'int4', api_token: 'text' }, items: { id: 'int4', name: 'text', price: 'numeric' } };
const tableId = (table) => 20_000 + Object.keys(COLUMNS).indexOf(table);
const CATALOG = { t: 'catalog', db: 'local', identity: 'app:1', name: 'app', searchPath: ['public'], timeZone: null,
  columns: Object.entries(COLUMNS).flatMap(([table, columns]) => Object.entries(columns).map(([column, type], i) =>
    ({ tableId: tableId(table), schema: 'public', table, columnId: i + 1, column, type, primaryKey: column === 'id' }))) };

const MODELS = { t: 'models', db: 'local', models: { User: { schema: null, table: 'users',
  fields: Object.entries({ id: 'String', email: 'String', coins: 'Int', level: 'Int' }).map(([name, type]) => ({ name, column: name, kind: 'scalar', type, labels: null })) } } };

let clock = 1_000;
const siteOf = (place) => ({ file: place.slice(0, place.lastIndexOf(':')), line: Number(place.slice(place.lastIndexOf(':') + 1)) });
const request = (id, line) => ({ t: 'request', id, method: line.split(' ')[0], path: line.split(' ')[1], at: ++clock });
const response = (id, status = 200) => ({ t: 'response', id, status, at: ++clock });
const sql = (requestId, place, text, params, more) => ({ t: 'sql', via: null, db: 'local', tx: null, text, params, fields: [], rows: [], truncated: false, rowCount: 1, error: null,
  requestId, site: siteOf(place), at: ++clock, ...more });
/** A SELECT of one row: `row` by column. */
const select = (requestId, place, table, row, where = 'id = $1', params = [row.id]) => sql(requestId, place, `SELECT ${Object.keys(row)} FROM ${table} WHERE ${where}`, params, {
  fields: Object.keys(row).map((column) => ({ name: column, codeName: null, tableId: tableId(table), columnId: Object.keys(COLUMNS[table]).indexOf(column) + 1 })), rows: [Object.values(row)] });
const click = (requestId, clickId, label) => ({ t: 'initiator', tab: 'tab', requestId, clickId, label });
const inAnswer = (requestId, key, siblings) => ({ from: 'json', requestId, key, siblings, distance: 99, row: 'none', passed: false, asProp: false });

/** A real collector, an app that reports to it and answers its questions, and a page. `held`: what the app finds in the database. */
async function start(t, held) {
  const collector = await startCollector(), stop = new AbortController();
  let answering;
  t.after(async () => {
    stop.abort();
    await answering;
    await collector.close();
  });
  const headers = { authorization: `Bearer ${collector.token}`, 'content-type': 'application/json' };
  const app = { ...headers, 'x-but-why-run': 'run', 'x-but-why-root': encodeURIComponent(import.meta.dirname), 'x-but-why-process': randomUUID() };
  const post = (path, body, as) => fetch(collector.url + path, { method: 'POST', headers: as, body: JSON.stringify(body) });
  const report = async (...events) => assert.ok((await post('/events', events, app)).ok);
  const ask = async (name, body) => {
    const answer = await post(`/api/${name}`, body, headers), text = await answer.text();
    assert.equal(answer.status, 200);
    return text ? JSON.parse(text) : null;
  };

  await report(CATALOG);
  const commands = await fetch(`${collector.url}/commands`, { headers: app, signal: stop.signal });
  answering = (async () => {
    let rest = '';
    for await (const part of commands.body.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + part).split('\n');
      rest = lines.pop();
      for (const line of lines.filter((one) => one.trim())) await post('/answers', { id: JSON.parse(line).id, ...held.now }, app);
    }
  })().catch((error) => assert.equal(error.name, 'AbortError'));
  const card = (text, requestIds, evidence, more) => ask('card', { requestIds, shown: shownAs(text, { evidence }), label: null, page: '/profile', lang: 'en', ...more });
  return { report, ask, card };
}

const me = (id, coins) => [request(id, 'GET /api/me'), select(id, 'app/api/me/route.ts:6', 'users', { id: 'u1', coins }), response(id)];
const coinsOf = (id) => [inAnswer(id, 'coins', { id: 'u1' })];
const SET = 'UPDATE users SET coins = $1 WHERE id = $2';

/** Buy reads 50, the daily reward writes 150, buy writes 20. The page then reads 20. */
const buyAndDaily = () => [...me('me', 50), request('buy', 'POST /api/buy'), request('daily', 'POST /api/daily'),
  select('buy', 'app/api/buy/route.ts:24', 'users', { coins: 50 }, 'id = $1', ['u1']),
  select('daily', 'app/api/daily/route.ts:12', 'users', { coins: 50 }, 'id = $1', ['u1']),
  sql('daily', 'app/api/daily/route.ts:18', SET, [150, 'u1']), response('daily'),
  sql('buy', 'app/api/buy/route.ts:31', SET, [20, 'u1']), response('buy'), ...me('again', 20)];
const PAGE = ['me', 'buy', 'daily', 'again'];

test('two buttons at once: the card, the text for the AI and the last action', async (t) => {
  const { report, ask, card } = await start(t, { now: { value: '20' } });
  await report(...buyAndDaily());
  assert.equal(await ask('page', [click('buy', 'c1', 'Buy'), click('daily', 'c2', 'Daily reward')]), null);

  const tr = await card('20', PAGE, coinsOf('again'), { page: '/profile?tab=1', label: 'Paran', lang: 'tr' });
  assert.equal(tr.prompt, `Ekrandaki değer: 20 (sayfa /profile, "Paran" yazısının yanında)
Kaynak: users.coins, id = u1 (güçlü eşleşme)
Okundu: GET /api/me, app/api/me/route.ts:6
Geçmiş, yeniden eskiye:
  20   POST /api/buy    app/api/buy/route.ts:31    (50 okumuştu: route.ts:24)
  150  POST /api/daily  app/api/daily/route.ts:18
Olası sebep: kayıp yazma. /api/daily 150 yazdı, /api/buy bunu görmeden üstüne yazdı.
Görev: Önce bu sebebi koddan doğrula, sonra düzelt. İlgisiz koda dokunma.`);
  const en = await card('20', PAGE, coinsOf('again'), { label: 'Coins' });
  assert.equal(en.prompt, `Value on screen: 20 (page /profile, next to "Coins")
Source: users.coins, id = u1 (strong match)
Read: GET /api/me, app/api/me/route.ts:6
History, newest first:
  20   POST /api/buy    app/api/buy/route.ts:31    (had read 50: route.ts:24)
  150  POST /api/daily  app/api/daily/route.ts:18
Likely cause: lost write. /api/buy overwrote the 150 written by /api/daily without seeing it.
Task: First confirm this cause in the code, then fix it. Do not touch unrelated code.`);
  assert.deepEqual([en.unseen, en.requests.buy.label, en.requests.daily.label], ['no', 'Buy', 'Daily reward']);
  assert.equal((await ask('last', { tab: 'tab', page: '/profile', lang: 'en' })).line, '"Daily reward", POST /api/daily, 200, 1 write seen');
});

test('the other request committed after the read: still a lost write', async (t) => {
  const { report, card } = await start(t, { now: { value: '20' } });
  const tx = (state) => ({ t: 'tx', tx: 'tx1', state, savepoint: null, at: ++clock });
  await report(request('daily', 'POST /api/daily'), sql('daily', 'app/api/daily/route.ts:18', SET, [150, 'u1'], { tx: 'tx1' }),
    request('buy', 'POST /api/buy'), select('buy', 'app/api/buy/route.ts:24', 'users', { coins: 50 }, 'id = $1', ['u1']), tx('commit'), response('daily'),
    sql('buy', 'app/api/buy/route.ts:31', `${SET} RETURNING coins`, [20, 'u1'], { fields: [{ name: 'coins', codeName: null, tableId: tableId('users'), columnId: 3 }], rows: [[20]] }), response('buy'));
  const answered = await card('20', ['daily', 'buy'], coinsOf('buy'));
  assert.deepEqual([answered.read, answered.diagnoses.map(({ kind }) => kind)], [null, ['lost-update']]);
});

test('the same with the other write rolled back: nothing to say', async (t) => {
  const { report, card } = await start(t, { now: { value: '20' } });
  const [daily, buy] = ['daily', 'buy'];
  await report(request(daily, 'POST /api/daily'), request(buy, 'POST /api/buy'), select(buy, 'app/api/buy/route.ts:24', 'users', { coins: 50 }, 'id = $1', ['u1']),
    sql(daily, 'app/api/daily/route.ts:18', SET, [150, 'u1'], { tx: 'tx2' }), { t: 'tx', tx: 'tx2', state: 'rollback', savepoint: null, at: ++clock },
    sql(buy, 'app/api/buy/route.ts:31', SET, [20, 'u1']), ...me('again', 20));
  const { diagnoses, writes } = await card('20', ['daily', 'buy', 'again'], coinsOf('again'));
  assert.deepEqual([diagnoses, writes.length], [[], 1]);
});

test('the current value: a write by e-mail, one that nobody saw, a row that is gone', async (t) => {
  const held = { now: { value: '500' } }, { report, card } = await start(t, held);
  await report(...me('me', 50), request('gift', 'POST /api/gift'), sql('gift', 'app/api/gift/route.ts:12', 'UPDATE users SET coins = $1 WHERE email = $2', [500, 'a@example.com']), ...me('again', 500));
  const look = () => card('500', ['me', 'again'], coinsOf('again'));
  const lines = async () => (await look()).prompt.split('\n');
  assert.ok((await lines()).includes('Current value: 500. I saw a write to this table but do not know which row: app/api/gift/route.ts:12'));
  held.now = { value: '700' };
  assert.ok((await lines()).some((line) => line.startsWith('Likely cause: stale screen.') && line.includes('The current value is: 700; I did not see this change.')));
  held.now = { gone: true };
  assert.deepEqual([(await look()).now, (await look()).unseen], [{ gone: true }, 'yes']);
  held.now = { error: { code: '42501', message: 'permission denied for table users' } };
  assert.ok((await lines()).includes('I could not read the current value.'));
});

test('the current value: updateMany of Prisma', async (t) => {
  const { report, card } = await start(t, { now: { value: '500' } });
  const many = (id, data) => [request(id, `POST /api/${id}`), { t: 'objects', via: 'prisma', db: 'local', tx: null, model: 'User', action: 'updateMany', args: { where: { level: 1 }, data },
    result: { count: 3 }, truncated: false, error: null, requestId: id, site: siteOf(`app/api/${id}/route.ts:5`), at: ++clock }];
  await report(MODELS, ...me('me', 50), ...many('bonus', { coins: 500 }), ...many('reset', { level: 2 }), ...me('again', 500));
  const { prompt, suspect } = await card('500', ['me', 'again'], coinsOf('again'));
  assert.equal(suspect.requestId, 'bonus', 'the other one changed another column');
  assert.ok(prompt.includes('\nCurrent value: 500. I saw a write to this table but do not know which row: app/api/bonus/route.ts:5\n'));
});

test('a deleted item that the list still shows', async (t) => {
  const { report, ask, card } = await start(t, { now: { gone: true } });
  await report(request('list', 'GET /items'), select('list', 'app/items/page.tsx:9', 'items', { id: 1, name: 'Old mug', price: '12.50' }), response('list'),
    request('remove', 'DELETE /api/items/1'), sql('remove', 'app/api/items/[id]/route.ts:8', 'DELETE FROM items WHERE id = $1', ['1']), response('remove'));
  await ask('page', [click('remove', 'c1', 'Sil')]);
  const shown = await card('Old mug', ['list', 'remove'], [], { page: '/items' });
  assert.match(shown.prompt, /^Likely cause: stale screen\. The page read this value with GET \/items\. DELETE \/api\/items\/1 then deleted the row\. The screen still shows the old value\.$/m);
  assert.deepEqual(await ask('xray', { requestIds: ['list', 'remove'], items: [shownAs('Old mug'), shownAs('nothing'), shownAs('12.50')] }),
    [{ kind: 'weak', stale: true }, { kind: 'missing', stale: false }, { kind: 'weak', stale: true }]);
});

test('a total that SQL computed: its request and its line', async (t) => {
  const { report, card } = await start(t, { now: { value: null } });
  await report(request('sum', 'GET /api/total'), sql('sum', 'app/api/total/route.ts:9', 'SELECT sum(coins) AS total FROM users', [], { fields: [{ name: 'total', codeName: null, tableId: 0, columnId: 0 }], rows: [['412']] }), response('sum'));
  const { source, prompt } = await card('412', ['sum'], [inAnswer('sum', 'total', {})]);
  assert.equal(source.kind, 'computed');
  assert.match(prompt, /^Request: GET \/api\/total, app\/api\/total\/route\.ts:9$/m);
});

test('a request that saved nothing, and the requests of Next.js itself', async (t) => {
  const { report, ask } = await start(t, { now: { value: null } });
  const message = 'null value in column "name" of relation "items" violates not-null constraint';
  await report(request('save', 'POST /api/items'), sql('save', 'app/api/items/route.ts:14', 'INSERT INTO items (name) VALUES ($1)', [null], { rowCount: null, error: { code: '23502', message } }), response('save', 500),
    request('frames', 'POST /__nextjs_original-stack-frames'), response('frames'));
  await ask('page', [click('save', 'c1', 'Save')]);
  const { line, prompt } = await ask('last', { tab: 'tab', page: '/items', lang: 'tr' });
  assert.equal(line, '"Save", POST /api/items, 500, yazma görülmedi');
  assert.equal(prompt, `Son işlem: "Save", POST /api/items, 500 (sayfa /items)
Kayıt olmadı: istek 500 döndü, yazma görmedim.
Veritabanı hatası: ${message} (app/api/items/route.ts:14)
Görev: Önce bu sebebi koddan doğrula, sonra düzelt. İlgisiz koda dokunma.`);
  await report(request('retry', 'POST /api/items'), sql('retry', 'app/api/items/route.ts:14', 'INSERT INTO items (id, name) VALUES ($1, $2)', [7, 'Cup']), response('retry'));
  await ask('page', [click('retry', null, null)]);
  assert.equal((await ask('last', { tab: 'tab', page: '/items', lang: 'en' })).diagnosis, null, 'the second try saved it');
});

test('the page says where the value on screen lives', async (t) => {
  const { report, ask } = await start(t, { now: { value: '20' } });
  // The shop sells a small pack for 50. The user had 50 coins and bought something else; the answer of the POST went into the state.
  await report(...me('me', 50), request('buy', 'POST /api/buy'), sql('buy', 'app/api/buy/route.ts:31', SET, [20, 'u1']), response('buy'));
  await ask('page', [click('buy', 'c1', 'Buy')]);
  const requestIds = ['me', 'buy'], evidence = [inAnswer('me', 'coins', { id: 'u1', coins: 50 })];
  const say = async (origin) => {
    const shown = { text: '50', locales: ['en-US'], evidence, rowHints: ['small'], rival: false, literal: false, cut: false, origin };
    const [mark] = await ask('xray', { requestIds, items: [shown] }), { source, diagnoses } = await ask('card', { requestIds, shown, label: 'Small pack', page: '/shop', lang: 'en' });
    assert.deepEqual(mark, { kind: source.kind, stale: diagnoses.length > 0 }, 'the X-ray says the same');
    return `${source.kind}${mark.stale ? ', stale' : ''}`;
  };
  assert.equal(await say(null), 'weak', 'a fixed price');
  assert.equal(await say('state'), 'strong, stale');
  assert.equal(await say('server'), 'strong, stale');
  for (const unknown of [undefined, 'elsewhere', 0, { from: 'state' }]) assert.equal(await say(unknown), 'strong, stale', `${JSON.stringify(unknown)} says nothing`);
});

test('a secret never reaches the page', async (t) => {
  const { report, card } = await start(t, { now: { value: 'sk-live-00000000' } });
  await report(request('me', 'GET /api/me'), select('me', 'app/api/me/route.ts:6', 'users', { id: 'u1', api_token: 'sk-live-4f9a8b7c' }), response('me'));
  const shown = await card('sk-live-4f9a8b7c', ['me'], [inAnswer('me', 'api_token', { id: 'u1' })]);
  assert.deepEqual([shown.source.kind, shown.text, shown.now], ['strong', '•••', { stored: '•••' }]);
  assert.doesNotMatch(JSON.stringify(shown), /sk-live/);
});

test('an error in a question comes back as an error, not as a broken answer', async (t) => {
  const { ask } = await start(t, { now: { value: null } });
  assert.equal(typeof (await ask('nothing', {})).error, 'string');
});

test('a password in WHERE alone is hidden in the address and label', async (t) => {
  const { report, card } = await start(t, { now: { value: '50' } });
  const token = 'cedar-lamp';
  await report(request('me', `GET /api/${token}`), select('me', 'user.ts:4', 'users', { id: 'u1', coins: 50 }, 'api_token = $1', [token]), response('me'));
  const found = await card('50', ['me'], coinsOf('me'), { page: `/open/${token}`, label: `Open ${token}` });
  assert.equal(found.text, '50');
  assert.doesNotMatch(JSON.stringify(found), /cedar-lamp/);
});

test('a database error may quote a secret that was never read', async (t) => {
  const { report, ask } = await start(t, { now: { value: null } });
  for (const [dialect, code, message, reason] of [
    ['mysql', 'ER_DUP_ENTRY', "Duplicate entry 'red'fox' for key 'users.api_token'", 'Duplicate entry'],
    ['mysql', 'ER_PARSE_ERROR', "SQL syntax to use near ''redfox' where id=1' at line 1", 'SQL syntax'],
    ['mysql', 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', "Incorrect integer value: 'redfox' for column 'otp' at row 1", 'Incorrect integer'],
    ['sqlite', 'SQLITE_ERROR', 'near "\'redfox\'": syntax error', 'syntax error'],
    [undefined, '22P02', 'invalid input syntax for type integer: "redfox"', 'invalid input syntax'],
    ['mysql', 'ER_BAD_FIELD_ERROR', "Unknown column 'redfox' in 'field list'", 'Unknown column'],
    ['sqlite', 'SQLITE_ERROR', 'no such column: redfox', 'no such column'],
    [undefined, '42703', 'column "redfox" does not exist', 'does not exist'],
    [undefined, '42601', 'syntax error at or near "\'redfox\'"', 'syntax error'],
    // Those that no rule is made for. The first one quotes what another row holds, `where api_token = 0` is enough for that.
    ['mysql', 'ER_TRUNCATED_WRONG_VALUE', "Truncated incorrect DOUBLE value: 'redfox'", 'Truncated incorrect DOUBLE value: '],
    ['mysql', 'ER_TRUNCATED_WRONG_VALUE', "Incorrect datetime value: 'red'fox' for column 'at' at row 1", "' for column 'at' at row 1"],
    ['mysql', 'ER_WRONG_VALUE_FOR_TYPE', "Incorrect datetime value: 'redfox' for function str_to_date", "' for function str_to_date"],
    ['mysql', 'ER_DATA_OUT_OF_RANGE', "BIGINT value is out of range in '(9223372036854775807 + length('redfox'))'", 'BIGINT value is out of range in '],
    ['mysql', 'ER_DUP_ENTRY', "Doppelter Eintrag 'redfox' für Schlüssel 'users.api_token'", 'Doppelter Eintrag '],
    ['mysql', 'ER_SIGNAL_EXCEPTION', 'token redfox may not go', 'may not go'],
    ['sqlite', 'SQLITE_ERROR', 'unrecognized token: "\'redfox"', 'unrecognized token: '],
    ['sqlite', 'SQLITE_CONSTRAINT_TRIGGER', 'redfox is taken', 'is taken'],
    [undefined, '22007', 'invalid input syntax for type timestamp with time zone: "redfox"', 'invalid input syntax for type timestamp with time zone: '],
    [undefined, '22008', 'date/time field value out of range: "2026-99-99 redfox"', 'date/time field value out of range: '],
    [undefined, '22003', 'value "red"fox" is out of range for type smallint', ' is out of range for type smallint'],
    [undefined, '22P02', 'geçersiz girdi sözdizimi, tip integer; „redfox”', 'geçersiz girdi sözdizimi, tip integer; '],
    [undefined, '42601', 'unterminated quoted string at or near "\'redfox"', 'unterminated quoted string at or near '],
    [undefined, '42601', 'kapanmamış dize, "\'redfox', 'kapanmamış dize, '],
    [undefined, 'P0001', 'token redfox refused', ' refused'],
    [undefined, null, 'something else about "redfox"', 'something else about '],
  ]) {
    const id = `${code}${clock}`;
    await report(request(id, 'POST /save'), sql(id, 'save.ts:4', "UPDATE users SET api_token = 'redfox'", [], { dialect, error: { code, message }, rowCount: null }), response(id, 500));
    await ask('page', [click(id, id, 'Save')]);
    for (const lang of ['en', 'tr']) {
      const last = await ask('last', { tab: 'tab', page: '/', lang });
      assert.ok(last.prompt.includes(reason), last.prompt);
      assert.doesNotMatch(JSON.stringify(last), /red'?fox/);
    }
  }
});

test('the parameters of a statement that names a secret are hidden in a message without quotes', async (t) => {
  const { report, ask } = await start(t, { now: { value: null } });
  await report(request('p', 'POST /save'), sql('p', 'save.ts:4', 'UPDATE users SET api_token = $1, coins = $2 WHERE id = $3', ['redfox', 5, 'u1'], { error: { code: 'P0001', message: 'u1 may not have redfox, 5 are left' }, rowCount: null }), response('p', 500));
  await ask('page', [click('p', 'p', 'Save')]);
  assert.match((await ask('last', { tab: 'tab', page: '/', lang: 'en' })).prompt, /u1 may not have •••, 5 are left/);
});

test('an error that only names tables, columns and rules stays readable, also when the statement names a secret', async (t) => {
  const { report, ask } = await start(t, { now: { value: null } });
  for (const [dialect, code, message] of [
    [undefined, '23505', 'duplicate key value violates unique constraint "users_email_key"'],
    [undefined, '23502', 'null value in column "name" of relation "users" violates not-null constraint'],
    [undefined, '23503', 'insert or update on table "users" violates foreign key constraint "users_team_fkey"'],
    [undefined, '23514', 'new row for relation "users" violates check constraint "users_coins_check"'],
    [undefined, '42P01', 'relation "userz" does not exist'],
    [undefined, '42703', 'column "nmae" of relation "users" does not exist'],
    [undefined, '22001', 'value too long for type character varying(10)'],
    ['mysql', 'ER_BAD_NULL_ERROR', "Column 'name' cannot be null"],
    ['mysql', 'ER_DATA_TOO_LONG', "Data too long for column 'name' at row 1"],
    ['mysql', 'ER_WARN_DATA_OUT_OF_RANGE', "Out of range value for column 'coins' at row 1"],
    ['mysql', 'WARN_DATA_TRUNCATED', "Data truncated for column 'status' at row 1"],
    ['mysql', 'ER_CHECK_CONSTRAINT_VIOLATED', "Check constraint 'users_chk_1' is violated."],
    ['mysql', 'ER_NO_DEFAULT_FOR_FIELD', "Field 'id' doesn't have a default value"],
    ['mysql', 'ER_NO_SUCH_TABLE', "Table 'shop.userz' doesn't exist"],
    ['mysql', 'ER_NO_REFERENCED_ROW_2', 'Cannot add or update a child row: a foreign key constraint fails (`shop`.`users`, CONSTRAINT `users_ibfk_1` FOREIGN KEY (`r`) REFERENCES `teams` (`id`))'],
    ['mysql', 'ER_FT_MATCHING_KEY_NOT_FOUND', "Can't find FULLTEXT index matching the column list"],
    ['sqlite', 'SQLITE_CONSTRAINT_UNIQUE', 'UNIQUE constraint failed: users.email'],
    ['sqlite', 'SQLITE_CONSTRAINT_CHECK', "CHECK constraint failed: status <> 'bad'"],
  ]) {
    const id = `names${clock}`;
    await report(request(id, 'POST /save'), sql(id, 'save.ts:4', "UPDATE users SET api_token = 'redfox'", [], { dialect, error: { code, message }, rowCount: null }), response(id, 500));
    await ask('page', [click(id, id, 'Save')]);
    const { prompt } = await ask('last', { tab: 'tab', page: '/', lang: 'en' });
    assert.ok(prompt.includes(message), `${message}\n${prompt}`);
  }
});

test('what a database error says stays readable where the statement names no secret', async (t) => {
  const { report, ask } = await start(t, { now: { value: null } });
  for (const [dialect, code, text, message, told = message] of [
    ['mysql', 'ER_PARSE_ERROR', 'SELECT * FORM users', "right syntax to use near 'FORM users' at line 1"],
    ['mysql', 'ER_PARSE_ERROR', "SELECT * FORM users WHERE name = 'ann'", "right syntax to use near 'FORM users WHERE name = 'ann'' at line 1", "right syntax to use near 'FORM users WHERE name = "],
    ['mysql', 'ER_PARSE_ERROR', 'SELECT (1', "right syntax to use near '' at line 1"],
    ['sqlite', 'SQLITE_ERROR', 'SELECT * FORM users', 'near "FORM": syntax error'],
    [undefined, '42601', 'SELECT * FORM users', 'syntax error at or near "FORM"'],
    [undefined, '42601', "SELECT * FROM users WHERE name = 'ann' AND note = 'ann'", 'unterminated quoted string at or near "\'ann\'"', 'unterminated quoted string at or near "•••"'],
    [undefined, '42601', 'SELECT $$ann', 'unterminated dollar-quoted string at or near "$$\'ann\'"', 'unterminated dollar-quoted string at or near "•••"'],
    [undefined, '22007', 'UPDATE users SET at = $1', 'invalid input syntax for type timestamp: "yesterday"'],
    ['mysql', 'ER_DUP_ENTRY', 'INSERT INTO users (id, email) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = ?', "Duplicate entry 'ann@x.y' for key 'users.User_email_key'"],
    ['mysql', 'ER_BAD_FIELD_ERROR', 'UPDATE users SET nmae = ? WHERE `key` = ?', "Unknown column 'nmae' in 'field list'"],
  ]) {
    const id = `plain${clock}`;
    await report(request(id, 'POST /save'), sql(id, 'save.ts:4', text, [], { dialect, error: { code, message }, rowCount: null }), response(id, 500));
    await ask('page', [click(id, id, 'Save')]);
    const { prompt } = await ask('last', { tab: 'tab', page: '/', lang: 'en' });
    assert.ok(prompt.includes(told), `${told}\n${prompt}`);
    assert.doesNotMatch(prompt, /'ann'/);
  }
});

test('the number of a session in WHERE is no secret, it can also be a price', async (t) => {
  const { report, card } = await start(t, { now: { value: '500' } });
  await report(request('me', 'GET /api/me'), select('me', 'user.ts:4', 'users', { id: 'u1', coins: 500 }, 'session_id = $1', [500]), response('me'));
  assert.equal((await card('500', ['me'], coinsOf('me'))).text, '500');
});
