import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { runScript, startApp, until } from './support/app.mjs';
import { startPostgres } from './support/postgres.mjs';

const fixture = 'test/fixtures/postgres-js-app.mjs';
const libraries = ['postgres', 'postgres-3', 'postgres-3 by require'];
let server;

before(async () => { server = await startPostgres(); });
after(() => server?.stop());

for (const [number, LIBRARY] of libraries.entries()) describe(LIBRARY, () => {
  const isOld = LIBRARY !== 'postgres';
  let env, app;

  before(async () => {
    const name = `shop${number}`;
    await server.sql(`create database ${name}`);
    env = { DATABASE_URL: Object.assign(new URL(server.url), { pathname: name }).href, LIBRARY };
    await runSql(`create table notes (id int primary key, name text); create table copied (id int, name text);
      create table people (person_id int primary key, coin_balance int, nick_name text); insert into people values (1, 5, 'one')`);
    app = await startApp([process.execPath, fixture], { env });
  });
  after(() => app?.stop());

  /** Opens a path and waits for all that the tool sends about it: `sql` and `tx` events in their order. `count`: how many, where some come after the answer. */
  async function visit(address, status = 200, count = 0) {
    const answer = await app.get(address);
    assert.equal(answer.status, status, answer.body);
    const isMine = (type) => (event) => event.t === type && event.id === answer.requestId;
    await until(() => app.events.some(isMine('response')), `the end of ${address}`);
    const start = app.events.findIndex(isMine('request')), end = app.events.findIndex(isMine('response'));
    const found = () => {
      const events = app.events.slice(start, count ? undefined : end);
      return { sql: events.filter((event) => event.t === 'sql' && event.requestId === answer.requestId), tx: events.filter((event) => event.t === 'tx') };
    };
    await until(() => !count || found().sql.length + found().tx.length >= count, `${count} events of ${address}`);
    return { ...answer, json: JSON.parse(answer.body), ...found() };
  }
  const states = (events) => events.map(({ state }) => state);
  const names = ({ fields }) => fields.map(({ name }) => name);

  test('the app sees the same with and without the tool', async () => {
    const run = async (options) => {
      await runSql('drop table if exists things; create table things (id int primary key, name text); delete from notes; drop publication if exists alltables; create publication alltables for all tables');
      return runScript('postgres-js-behaviour.mjs', { env, ...options });
    };
    const events = [];
    const watched = await run({ watch: true, events });
    const plain = await run({});
    for (const { unhandled } of [watched, plain]) unhandled.sort();            // a connection that ends at the same time as a query fails
    assert.deepEqual(watched, plain);
    assert.deepEqual([plain.unhandled.includes('column "nobody_handles_this" does not exist'), plain.unhandled.includes('column "nor_this" does not exist')], [true, true]);
    assert.deepEqual([plain['the same key again'].code, plain.cancelled.code], ['23505', '57014']);
    assert.match(plain['the same key again'].stack, /postgres-js-behaviour\.mjs/);
    const inserts = events.filter(({ text }) => /^insert into "?things/.test(text));
    assert.deepEqual(inserts.map(({ text }) => text).filter((text) => text.includes('never run')), [], 'what the app never runs does not run');
    assert.deepEqual(inserts.map(({ rowCount, error }) => rowCount ?? error?.code ?? 'several').join(' '),
      `1 1 1 1 1 2 1 1 1 1 5 5 1 several ${isOld ? '' : '1 '}23505 23505 23505 UNDEFINED_VALUE 08P01 1 1 1 1 1 23505 1 1 1`, 'each insert once');
    assert.ok(events.filter(({ t }) => t === 'sql').every(({ text }) => !/replication|publication|pg_type/i.test(text)), 'what the library asks for itself');
    // The folder of the old version has another name here, so its number cannot be read.
    assert.deepEqual(events.filter(({ t, name }) => t === 'watching' && name.startsWith('postgres')).map(({ name, known }) => [name, known]), [[isOld ? 'postgres.js' : 'postgres.js 4.4.0', true]]);
  });

  test('every way to run a query: its text and values as Postgres gets them, its rows, and the line where it was created', async () => {
    for (const way of ['tagged', 'unsafe', 'executed', 'returned', 'values', 'prepared', 'later', 'reserved']) {
      const { json, sql } = await visit(`/${way}?id=a`);
      assert.equal(json, 'a', way);
      assert.deepEqual(sql.map(({ text, params, rows, rowCount, error, site, via, tx }) => [text, params, rows, rowCount, error, site.line, via, tx]),
        [['select $1::text as id', ['a'], [['a']], 1, null, app.lineOf(way), null, null]], way);
    }
    const [file, fragments] = [await visit('/file?id=80'), await visit('/fragments?id=1')].map(({ sql }) => sql);
    assert.deepEqual(file.map(({ text, params, rows, site }) => [text.trim(), params, rows, site.line]), [['insert into notes values ($1, $2) returning name', [80, 'from a file'], [['from a file']], app.lineOf('file')]]);
    assert.deepEqual(fragments.map(({ text, params, rows, site }) => [text, params, rows, site.line]),
      [['update "people" set "coin_balance"=$1,"nick_name"=$2 where person_id = $3  returning "person_id","coin_balance"', [7, 'n', 1], [[1, 7]], app.lineOf('fragments')]]);
    assert.ok(file[0].fields[0].tableId > 0 && file[0].fields[0].columnId === 2);
  });

  test('a query runs for the request that awaits it, and one that nobody awaits is no query', async () => {
    const { sql } = await visit('/created');
    assert.deepEqual(sql.map(({ text, site }) => [text, site.line]), [['select id from notes', app.lineOf('created')]]);
    assert.deepEqual((await visit('/no-file', 500)).sql, []);
  });

  test('20 requests at once: every query keeps its line and its request, also inside a step, a transaction and a query at module level', async () => {
    for (const [way, ...marks] of [['tagged', 'tagged'], ['parts', 'parts'], ['each', 'each', 'inside each'], ['shared', 'shared'], ['later', 'later'], ['inBegin', 'in begin'], ['reserved', 'reserved']]) {
      const answers = await Promise.all(Array.from({ length: 20 }, (_, n) => app.get(`/${way}?id=u${n}`)));
      const mine = ({ requestId }) => app.events.filter((event) => event.t === 'sql' && event.requestId === requestId);
      await until(() => answers.every((answer) => mine(answer).length >= marks.length), `the queries of ${way}`);
      for (const answer of answers) {
        assert.equal(JSON.parse(answer.body), answer.id);
        const queries = mine(answer);
        assert.deepEqual(new Set(queries.map(({ site }) => site.line)), new Set(marks.map((mark) => app.lineOf(mark))), way);
        for (const { params, rows } of queries) assert.deepEqual([params[0], rows.every(([first]) => first === answer.id)], [answer.id, true], way);
      }
    }
  });

  test('rows that come in parts are one query with all of them, as they came', async () => {
    for (const way of ['cursor', 'stepped']) {
      const { json, sql } = await visit(`/${way}?id=c`, 200, way === 'cursor' ? 6 : 4);
      assert.equal(json, 'c');
      const [whole] = sql.filter(({ text }) => text.includes('generate_series'));
      assert.deepEqual([names(whole), whole.rows, whole.rowCount, whole.truncated, whole.site.line], [['id', 'n'], [1, 2, 3, 4, 5].map((n) => ['c', n]), 5, false, app.lineOf(way)]);
      const inside = sql.filter(({ text }) => text.endsWith('as inside'));
      assert.deepEqual([inside.length, new Set(inside.map(({ site }) => site.line))], [way === 'cursor' ? 5 : 3, new Set([app.lineOf(way === 'cursor' ? 'inside a cursor' : 'inside a step')])]);
      assert.ok(inside.every(({ at }) => at > whole.at), 'what a row leads to comes after it');
    }
    const { sql: each } = await visit('/each?id=e');
    assert.deepEqual([each.length, each[0].rows, each[0].rowCount, each[1].site.line], [4, [1, 2, 3].map((n) => ['e', n]), 3, app.lineOf('inside each')]);
    for (const { rows, rowCount, truncated } of (await visit('/many-parts')).sql) assert.deepEqual([rows.length, rows[199], rowCount, truncated], [200, [200], 1000, true]);
    // The app leaves after the first row. How many there are is not known.
    for (let i = 0; i < 2; i++) assert.deepEqual((await visit('/left', 200, 1)).sql.map((event) => [names(event), event.rows, event.rowCount, event.truncated]), [[['n'], [[1]], null, true]]);
    assert.equal((await visit('/thrown-in-a-step')).json, 'of the app');
  });

  test('10,000 rows: 200 are kept. A 5,000 character text is omitted, the row is not cut', async () => {
    const [many] = (await visit('/many')).sql, [long] = (await visit('/long')).sql;
    assert.deepEqual([many.rows.length, many.rows[199], many.rowCount, many.truncated], [200, [200], 10_000, true]);
    assert.deepEqual(long.rows, [[1, { omitted: true }, 'y'.repeat(2_000)]]);
  });

  test('secrets in lists, JSON and bytes are told beside the rows, all other values that are left out are not', async () => {
    await runSql(`create table safes (id int primary key, recovery_codes text[], backup_codes jsonb, api_keys varchar(20)[], config json, token_hash bytea, tags text[], token_age interval);
      insert into safes values (1, '{K7P2-1111,"Q9X4 2222"}', '["B1-SECRET"]', '{key-one-1}', '{"host":"mail.x","password":"horse-1"}', '\\xab01', '{red,blue}', '1 day')`);
    const { sql: [wrote, read], json } = await visit('/secrets');
    assert.deepEqual(json.recoveryCodes, ['K7P2-1111', 'Q9X4 2222']);
    assert.deepEqual([wrote.params, wrote.secrets, wrote.moreSecrets], [[2, ...Array(3).fill({ omitted: true })], ['WRIT-1111', 'WRIT-2222'], undefined]);
    assert.deepEqual(read.rows[0], [1, ...Array(7).fill({ omitted: true })]);
    assert.deepEqual([read.secrets, read.moreSecrets], [['K7P2-1111', 'Q9X4 2222', 'B1-SECRET', 'key-one-1', 'horse-1', 'ab01', 'qwE', 'WRIT-1111', 'WRIT-2222'], undefined]);
  });

  test('several statements in one text: no count, the last result, and the transaction in between', async () => {
    const { sql: [writes] } = await visit('/several-writes');
    assert.deepEqual([writes.rowCount, names(writes), writes.rows], [null, ['six'], [[6]]]);
    // Version 3 refuses a transaction that begins like this, although Postgres has done all of it.
    const { sql: [several], tx } = await visit('/several', isOld ? 500 : 200);
    assert.deepEqual([states(tx), several.tx, several.rows, several.error?.code ?? null], [['commit'], tx[0].tx, isOld ? [] : [[2, 3]], isOld ? 'UNSAFE_TRANSACTION' : null]);
  });

  test('what has no rows to tell of is no query, and raw values are not told', async () => {
    assert.deepEqual((await visit('/described')).sql, []);
    assert.deepEqual((await visit('/copy')).sql, []);
    assert.deepEqual((await visit('/raw')).sql[0].rows, [[{ omitted: true }, { omitted: true }]]);
  });

  if (!isOld) test('a cursor with its own resolve in postgres.js 4.0', async () => {
    const { sql } = await visit('/older-cursor');
    assert.deepEqual(sql.map(({ rows }) => rows), [[[1]]]);
  });

  if (!isOld) test('a batch: each query of it has its own line', async () => {
    const { sql } = await visit('/batch');
    assert.deepEqual(sql.map(({ params, rows, site }) => [params, rows, site.line]), [[[], [[20]], app.lineOf('first of the batch')], [['b'], [['b']], app.lineOf('second of the batch')]]);
    // Both are taken back together.
    assert.deepEqual((await visit('/broken-batch')).sql.map(({ error, site }) => [error.code, site.line]), [['23505', app.lineOf('good one')], ['23505', app.lineOf('bad one')]]);
  });

  test('every kind of value', async () => {
    const omitted = { omitted: true };
    const [{ rows: [types] }] = (await visit('/types')).sql, [{ params }] = (await visit('/params')).sql;
    assert.equal(Date.parse(types[6]), Date.UTC(2026, 11, 27, 9));
    assert.deepEqual(types.toSpliced(6, 1), [1, '2.50', '9007199254740993', true, null, 'NaN', omitted, omitted, omitted, omitted]);
    assert.equal(Date.parse(params[0]), Date.UTC(2026, 11, 27, 9));
    assert.deepEqual(params.slice(1), ['1152921504606846976', omitted, omitted, omitted, null, 2.5, omitted, true, omitted]);
  });

  test('a value that is sent as another text is told as that text, and a function of the app that fails for the tool harms nobody', async () => {
    const { json, sql: [own] } = await visit('/own-types');
    assert.equal(json.price, 1234);
    assert.equal(own.params[0], '12.34');
    assert.equal(own.rows[0][2], json.held);
    const { json: price, sql: [once] } = await visit('/once');
    assert.deepEqual([price, once.params], ['5', [isOld ? 5 : { omitted: true }]]);
    assert.equal((await visit('/tagged?id=still')).sql.length, 1);
  });

  test('names and rows that the app has changed on their way', async () => {
    const { json, sql: [, changed, inOrder] } = await visit('/transformed');
    assert.deepEqual(json, { personId: 9, coinBalance: 90, oneMore: 1, first: 9 });
    const old = ['personId', 'coinBalance', 'oneMore'];
    assert.deepEqual(changed.fields.map(({ name, codeName, columnId }) => [name, codeName, columnId]),
      ['person_id', 'coin_balance', 'one_more'].map((name, i) => [isOld ? old[i] : name, old[i], [1, 2, 0][i]]));
    assert.deepEqual([changed.rows, inOrder.rows], [[[9, 90, 1]], [[9]]]);
    const omitted = { omitted: true };
    assert.deepEqual((await visit('/changed-rows')).sql[0].rows, [[omitted, 10], [omitted, omitted]]);
  });

  test('two columns with one name: an object keeps the last, a row in order keeps both', async () => {
    const [[object], [inOrder]] = [(await visit('/same-names')).sql, (await visit('/same-names-in-order')).sql];
    assert.deepEqual([names(object), object.rows], [['name', 'id'], [['a', 2]]]);
    assert.deepEqual([names(inOrder), inOrder.rows], [['id', 'name', 'id'], [[1, 'a', 2]]]);
  });

  test('errors, from Postgres and from before it', async () => {
    const errorOf = async (address) => (await visit(address, 500)).sql.at(-1);
    assert.deepEqual((await errorOf('/fails')).error, { code: '42703', message: 'column "nope" does not exist' });
    const duplicate = await errorOf('/duplicate');
    assert.deepEqual([duplicate.error.code, duplicate.params, duplicate.rowCount, duplicate.rows], ['23505', [30, 'again'], null, []]);
    assert.equal((await errorOf('/undefined?id=1')).error.code, 'UNDEFINED_VALUE');
    assert.equal((await visit('/undefined-inside', 500)).sql.some(({ error }) => !error), false);
    assert.equal((await errorOf('/nowhere')).error.code, 'ECONNREFUSED');
  });

  test('forEach keeps only rows of the last result with its columns', async () => {
    const { json, sql: [event] } = await visit('/mixed');
    assert.deepEqual(event.rows, [[json[1].coin_balance]]);
    assert.deepEqual((await visit('/mixed?id=empty')).sql[0].rows, []);
  });

  test('the end of a transaction is reported correctly', async () => {
    const visits = [await visit('/commit'), await visit('/rollback'), await visit('/failed-commit'), await visit('/together'), await visit('/byHand'), await visit('/single')];
    assert.deepEqual(visits.flatMap(({ tx }) => states(tx)), ['commit', 'rollback', 'rollback', 'commit', 'commit', 'rollback']);
    for (const { sql, tx } of visits.slice(0, 4)) assert.deepEqual(new Set(sql.map((event) => event.tx)), new Set([tx[0].tx]));
    const { sql: byHand, tx: [end] } = visits[4];
    assert.deepEqual(byHand.map(({ text, tx }) => [text.split(' ').at(-1), tx]), [['nothing', end.tx], ['beside', null], ['after', null]]);
    assert.equal(new Set(visits.map(({ tx }) => tx[0].tx)).size, 6);
  });

  test('savepoints keep the transaction open, their names are as Postgres sees them', async () => {
    const { sql, tx } = await visit('/savepoints');
    assert.deepEqual(tx.map(({ state, savepoint }) => [state, savepoint]), [['savepoint', 's0'], ['rollback-to', 's0'], ['savepoint', 's1_My point'], ['commit', null]]);
    assert.equal(new Set([...tx, ...sql].map((event) => event.tx)).size, 1);
  });

  test('ends of transactions among other statements, and after an error', async () => {
    const { sql, tx } = await visit('/several-ends');
    assert.deepEqual(states(tx), ['rollback', 'commit', 'rollback', 'savepoint', 'rollback-to', 'commit']);
    assert.equal(sql.find(({ text }) => text.startsWith('select 1 as d')).tx, tx.at(-1).tx);
  });

  test('a prepared transaction ends when somebody says so', async () => {
    const { json, sql, tx } = await visit('/twoPhase');
    assert.equal(json, 'COMMIT PREPARED');
    assert.deepEqual(sql.map((event) => event.tx), [tx[0].tx, null]);
    assert.deepEqual(states(tx), ['commit']);
    assert.ok(tx[0].at > sql[1].at);
  });

  test('ten transactions at once over two connections are not mixed', async () => {
    const { sql, tx } = await visit('/atOnce?id=q');
    assert.deepEqual([states(tx), new Set(tx.map((event) => event.tx)).size], [Array(10).fill('commit'), 10]);
    for (const { tx: id } of tx) assert.deepEqual(new Set(sql.filter((event) => event.tx === id).map(({ params }) => params[0])).size, 1);
    assert.equal(sql.length, 20);
  });

  test('a lost connection takes its transaction back', async () => {
    const { sql, tx } = await visit('/lost', 200, 5);
    assert.deepEqual(states(tx), ['rollback']);
    assert.equal(sql.find(({ text }) => text.startsWith('insert')).tx, tx[0].tx);
    if (!isOld) assert.deepEqual([sql.at(-1).rows, sql.at(-1).tx], [[[1]], null]);
  });

  test('a connection with a search path of its own: known as well as Postgres knows it', async () => {
    const paths = (await visit('/search-path')).sql.filter(({ text }) => text.endsWith('as path'));
    assert.equal(paths.length, 9);
    for (const { rows: [[held]], ownPath = false } of paths) assert.equal(ownPath, held === 'a', held);
  });

  for (const by of ['query', 'begin', 'reserve']) test(`a connection that was opened by a ${by} of one request does not give that request to later queries`, async () => {
    await visit(`/open?id=${by}`);
    const { json, requestId } = await visit(`/tell?id=${by}`);
    assert.equal(json, `heard_by_${by}`);
    const told = app.events.find(({ text }) => text?.includes(json) && text.endsWith('as told'));
    assert.deepEqual([told.requestId, told.site.line], [null, app.lineOf('told')]);
    assert.ok(requestId);
  });

  test('a payload that was listened for', async () => {
    assert.deepEqual((await visit('/listen')).json, ['one']);
    const { site, rows } = await until(() => app.events.find(({ text }) => text?.endsWith('as when_heard')), 'the query in the listener');
    assert.deepEqual([site.line, rows], [app.lineOf('when heard'), [['one']]]);
  });

  for (const [TZ, offset] of [['Europe/Istanbul', '+03:00'], ['America/New_York', '-04:00'], ['UTC', '+00:00']]) test(`dates in ${TZ}: the text is what the column holds, however the app reads and sends them`, async () => {
    const events = [];
    const held = await runScript('postgres-js-dates.mjs', { watch: true, env: { ...env, TZ, PGTZ: TZ }, events });
    const queryOf = (how) => events.find(({ text }) => text?.endsWith(`-- ${how}`));
    const [day, time] = ['2026-07-27', 'T23:30:00.000'];
    const read = queryOf('by itself').rows[0];
    assert.deepEqual(read.slice(0, 2), [`${day}${time}${isOld ? offset : '+00:00'}`, `${day}T00:00:00.000+00:00`]);
    assert.equal(Date.parse(read[2]), Date.parse(`${day}${time}+09:00`));
    assert.deepEqual(queryOf('in UTC').rows[0].slice(0, 2), [`${day}${time}+00:00`, `${day}T00:00:00.000+00:00`]);
    for (const [how, [at, on]] of Object.entries(held)) for (const param of queryOf(how).params) assert.deepEqual([param.slice(0, 16).replace('T', ' '), param.slice(0, 10)], [at.slice(0, 16), on], how);
  });

  test('a failing hook leaves the app running', async () => {
    const broken = await startApp([process.execPath, fixture], { env });
    try {
      assert.deepEqual([(await broken.get('/failing-row')).body, broken.output.join('').match(/^but-why:.*not for you/gm).length], ['"fine"', 1]);
      for (const way of ['tagged', 'cursor', 'inBegin', 'reserved']) assert.equal((await broken.get(`/${way}?id=on`)).body, '"on"');
      assert.equal(broken.output.join('').match(/^but-why:/gm).length, 1);
    } finally {
      await broken.stop();
    }
  });

  test('nothing was said in the terminal', () => assert.deepEqual(app.output, []));

  /** On another connection than those of the app. */
  async function runSql(text) {
    const client = new pg.Client(env.DATABASE_URL);
    await client.connect();
    await client.query(text);
    await client.end();
  }
});
