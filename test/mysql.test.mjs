import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { build } from 'esbuild';
import { isReadDirectly, statementsOf, temporaryTable, txWordOf } from '../dist/preload/mysql-text.js';
import { runScript, startApp, until } from './support/app.mjs';
import { noMysql, startMysql } from './support/mysql.mjs';

const fixture = 'test/fixtures/mysql-app.mjs', omitted = { omitted: true };

test('words of a transaction', () => {
  const words = { 'BEGIN': 'begin', 'begin work': 'begin', 'start transaction with consistent snapshot': 'begin', 'start replica': undefined, ' -- why\n COMMIT;': 'commit', '# so\ncommit': 'commit',
    '/*!50000 rollback */': 'rollback', '--commit': undefined, 'rollback work': 'rollback', 'release savepoint a': 'release', 'select 1': undefined, 'beginning': undefined, "update t set a = 'commit'": undefined };
  for (const [text, state] of Object.entries(words)) assert.equal(txWordOf(text)?.state, state, text);
  const names = { 'savepoint A': 'a', 'savepoint `My ``Point`': 'my `point', 'rollback to savepoint B;': 'b', 'rollback work to b': 'b', 'release savepoint `to`': 'to', 'commit': null };
  for (const [text, name] of Object.entries(names)) assert.equal(txWordOf(text).savepoint, name, text);
  assert.deepEqual(['commit and chain', 'commit and no chain', 'rollback work and chain no release'].map((text) => txWordOf(text).chain), [true, false, true]);
});

test('the statements of a text, each with its own parameters', () => {
  const text = "select ';' as \"a;\", `b;?` -- ; ?\n, ? /* ; ? */; # ;\n update t set a = 'it''s \\';?', b = ?;; -- the end\n";
  assert.deepEqual(statementsOf(text, [1, 2]), [{ text: "select ';' as \"a;\", `b;?` -- ; ?\n, ? /* ; ? */", params: [1] }, { text: "# ;\n update t set a = 'it''s \\';?', b = ?", params: [2] }]);
  assert.deepEqual(statementsOf(`insert into t values ('${'x\\\''.repeat(1_000_000)}'); select 1`, []).map((one) => one.text.length), [3_000_025, 8], 'a long text');
});

test('a table for this connection alone', () => {
  const names = { 'create temporary table A (id int)': 'a', 'create temporary table if not exists shop.`b c` select 1': 'b c', 'create table a (id int)': null, 'drop temporary table a': null };
  for (const [text, name] of Object.entries(names)) assert.equal(temporaryTable(text), name, text);
});

test('which table a statement reads itself', () => {
  const of = (table, orgTable = 'notes', schema = 'shop') => ({ schema, table, orgTable });
  const yes = [['select * from notes', of('notes')], ['select * from Notes AS n', of('n')], ['select * from `shop`.`notes` `n`', of('n')], ['select * from a, notes n where n.a = 1', of('n')],
    ['select * from other.notes n', of('n', 'notes', 'other')], ['select notes from notes order by notes', of('notes')], ['with a as (select 1) select * from notes', of('notes')], ['select * from notes n for update of n', of('n')]];
  const no = [['select * from (select name as id from notes) n', of('n')], ['select * from (select * from notes) as notes', of('notes')], ['with n as (select * from notes) select * from n', of('n')],
    ['with n (id) as (select name from notes) select * from n', of('n')], ['with recursive notes as (select 1) select * from notes', of('notes')], ['select * from apart', of('apart')], ['select * from apart notes', of('notes')],
    ['select * from apart n where exists (select 1 from notes n)', of('n')], ['select * from notes', of('notes', 'notes', 'other')], ['call tell_names()', of('notes')], ['select "notes n"', of('n')]];
  for (const [text, origin] of yes) assert.equal(isReadDirectly(text, origin, 'Shop'), true, text);
  for (const [text, origin] of no) assert.equal(isReadDirectly(text, origin, 'shop'), false, text);
});

describe('on a real server', { skip: noMysql }, () => {
  let db, app, env;
  before(async () => {
    db = await startMysql();
    env = { MYSQL_URL: db.url };
    for (const text of ['create table things (id int primary key, name varchar(40))', 'create table notes (id int primary key, name varchar(40))', "insert into notes values (100, 'c'), (101, 'd')",
      `create table kinds (id int primary key, tiny tinyint(1), small tinyint, big bigint unsigned, amount decimal(10,2), ratio double, single_ratio float, day date, at datetime(3), moment timestamp,
        clock time, y year, kind enum('a', 'b'), tags set('x', 'y'), doc json, bits bit(3), bytes varbinary(9), blob_ blob, place point, long_ text)`,
      `insert into kinds values (1, 1, 5, 9007199254740993, 2.50, 0.1, 0.1, '2026-07-27', '2026-07-27 23:30:00.5', '2026-07-27 23:30:00', '09:05:00', 2026, 'b', 'x,y', '"text"', 5, 'ab', 'ab', point(1, 2), repeat('x', 2001))`,
      'create table counted (id int primary key auto_increment, name varchar(9))', 'create table numbers (id int primary key, n int)', 'create view merged as select id, name from notes', 'create view grouped as select name as id from notes group by name', 'create algorithm = temptable view apart as select name as id from notes',
      'create database other', 'create table other.notes (id int primary key)', 'insert into other.notes values (1)', 'create procedure ends() begin rollback; end', 'create procedure two() begin select 1 as one; select 2 as two; end',
      'create procedure tell_names() begin select name as id from notes; end']) await db.sql(text);
    app = await startApp([process.execPath, fixture], { env });
  });
  after(async () => {
    await app?.stop();
    await db?.stop();
  });

  /** Opens a path and waits for all that the tool sends about it: `sql` and `tx` events in their order. */
  async function visit(address) {
    const answer = await app.get(address);
    assert.equal(answer.status, 200, answer.body);
    const isMine = (type) => (event) => event.t === type && event.id === answer.requestId;
    await until(() => app.events.some(isMine('response')), `the end of ${address}`);
    const events = app.events.slice(app.events.findIndex(isMine('request')), app.events.findIndex(isMine('response')));
    return { ...answer, sql: events.filter((event) => event.t === 'sql' && event.requestId === answer.requestId), events };
  }
  /** What happened, in one line: the first word of each statement and the end of each transaction, with a letter for the transaction. */
  async function story(address) {
    const { events } = await visit(address), letters = new Map();
    const letterOf = (tx) => letters.get(tx) ?? letters.set(tx, 'abcdef'[letters.size]).get(tx);
    return events.flatMap((event) => event.t === 'sql' ? [`${event.text.split(/\s/)[0]}${event.tx ? `:${letterOf(event.tx)}` : ''}${event.error ? '!' : ''}`]
      : event.t === 'tx' ? [`${event.state.toUpperCase()}${event.savepoint ? ` ${event.savepoint}` : ''}:${letterOf(event.tx)}`] : []).join(' ');
  }
  const fromOf = ({ fields }) => fields.map(({ from }) => from ? `${from.schema}.${from.table}.${from.column}` : null);

  test('the app sees the same with and without the tool', async () => {
    const run = async (options) => {
      await db.sql('truncate things');
      return runScript('mysql-behaviour.mjs', { env, ...options });
    };
    const events = [], watched = await run({ watch: true, events }), plain = await run({});
    assert.deepEqual(watched, plain);
    assert.equal(plain.unhandled.length, 2);
    assert.equal(plain['query, the same key again'].code, 'ER_DUP_ENTRY');
    assert.match(plain['query, the same key again'].stack, /mysql-behaviour\.mjs/);
    assert.deepEqual(plain.contexts.map(([name, store]) => [name, store]).length, 4);
    const inserts = events.filter(({ text }) => /^insert into things/.test(text));
    assert.equal(inserts.filter(({ error }) => !error).reduce((sum, { rowCount }) => sum + rowCount, 0), plain.rowsAfter.cluster + 2, 'each insert once');
    assert.deepEqual(events.filter(({ t }) => t === 'watching'), [{ t: 'watching', name: `mysql2 ${(await import('mysql2/package.json', { with: { type: 'json' } })).default.version}`, known: true }]);
  });

  for (const [name, expected] of Object.entries({
    commit: 'insert:a COMMIT:a', rollback: 'insert:a ROLLBACK:a', words: 'insert:a COMMIT:a', methods: 'insert:a COMMIT:a',
    savepoints: 'SAVEPOINT a:a insert:a SAVEPOINT b c:a insert:a ROLLBACK-TO a:a release:a! ROLLBACK-TO a:a RELEASE a:a COMMIT:a',
    chain: 'insert:a COMMIT:a insert:b ROLLBACK:b insert', again: 'insert:a COMMIT:a insert:b ROLLBACK:b',
    table: 'insert:a COMMIT:a create insert', 'failed-table': 'insert:a COMMIT:a create! insert', mistake: 'insert:a create:a! insert:a! COMMIT:a', temporary: 'insert:a create:a COMMIT:a',
    'without-autocommit': 'set select select:a insert:a COMMIT:a insert:b COMMIT:b set insert', procedure: 'insert:a call insert',
    several: 'insert:a COMMIT:a select select', 'several-failed': 'insert select:a!', 'several-call': 'begin;:a',
  })) test(`a transaction, ${name}`, async () => assert.equal(await story(`/transaction/${name}`), expected));

  test('a connection that is lost or made new takes its transaction back', async () => {
    const { events } = await visit('/transaction/lost');
    const { tx } = events.find(({ t }) => t === 'sql');
    await until(() => app.events.some((event) => event.t === 'tx' && event.tx === tx), 'the end of the transaction');
    assert.equal(app.events.find((event) => event.t === 'tx' && event.tx === tx).state, 'rollback');
    assert.equal(await story('/transaction/reset'), 'insert:a ROLLBACK:a insert');
  });

  test('a deadlock takes back all of the transaction that loses it', async () => {
    const { events } = await visit('/transaction/deadlock');
    const lost = events.find(({ error }) => error?.code === 'ER_LOCK_DEADLOCK'), [end] = events.filter((event) => event.t === 'tx' && event.tx === lost.tx);
    assert.equal(end.state, 'rollback');
    assert.deepEqual(events.filter(({ params, text }) => params && /after/.test(text)).map(({ tx }) => tx === null).sort(), [false, true]);
  });

  test('several statements in one text: an event for each, with its own values', async () => {
    const { sql } = await visit('/transaction/several');
    assert.deepEqual(sql.map(({ text, params, rows, rowCount }) => [text.slice(0, 22), params, rows, rowCount]), [['insert into notes value', [4, 'a;b'], [], 1], ['select ? as a', ['one'], [['one']], 1], ['select 2 as b, 3 as c', [], [[2, 3]], 1]].map(([text, ...rest]) => [text.slice(0, 22), ...rest]));
    const failed = (await visit('/transaction/several-failed')).sql;
    assert.deepEqual(failed.map(({ params, error, rowCount }) => [params, error?.code ?? null, rowCount]), [[[5], null, 1], [['one'], 'ER_BAD_FIELD_ERROR', null]]);
  });

  test('the database of a connection, also after it has changed', async () => {
    const { sql } = await visit('/databases');
    const place = `mysql://root@127.0.0.1:${db.port}`;
    assert.deepEqual(sql.map(({ db }) => db), ['shop', 'shop', 'other', 'other', 'shop', 'shop'].map((name) => `${place}/${name}`));
    assert.deepEqual(sql.filter(({ text }) => text.startsWith('select')).map(fromOf), [[null, 'shop.notes.id'], [null, 'other.notes.id'], [null, 'other.notes.id'], [null, 'shop.notes.id'], ['shop.notes.id', 'other.notes.id']]);
    assert.ok(sql.every(({ dialect, ownPath }) => dialect === 'mysql' && ownPath === undefined));
  });

  test('20 requests at once over few connections: every query keeps its line and its request, also in a callback, an event or a cluster', async () => {
    const lines = { nested: ['outer', 'inner'], promise: ['promise'], held: ['held'], events: ['first', 'second'], cluster: ['cluster'], 'cluster-retry': ['retry'], prepared: ['prepared'],
      'after-callbacks': ['called back', 'called back', 'called last'] };
    await Promise.all(Object.keys(lines).flatMap((name) => [0, 1, 2].map(async (n) => {
      const { body, sql } = await visit(`/${name}?id=${name}${n}`);
      assert.equal(JSON.parse(body), `${name}${n}`);
      assert.deepEqual(sql.map(({ site, params }) => [site, params]), lines[name].map((line) => [{ file: fixture, line: app.lineOf(line) }, [`${name}${n}`]]), name);
    })));
  });

  const { getTimezoneOffset } = Date.prototype;
  /** A clock time here, with the offset that it has here. */
  const local = (text) => {
    const offset = -getTimezoneOffset.call(new Date(text)), pad = (n) => String(Math.trunc(n)).padStart(2, '0');
    return `${text}${offset < 0 ? '-' : '+'}${pad(Math.abs(offset) / 60)}:${pad(Math.abs(offset) % 60)}`;
  };
  const clockOf = (iso) => new Date(Date.parse(iso) - getTimezoneOffset.call(new Date(iso)) * 60_000).toISOString().slice(0, -1);

  test('every kind of value the app sends', async () => {
    const { sql } = await visit('/values'), given = sql.map(({ params: [param] }) => param);
    const day = local(clockOf('2026-12-27T09:00:00.005Z'));
    assert.deepEqual(given.filter((_, i) => i % 2 === 0), [1, 1.5, 1, null, 'a', omitted, day, '1152921504606846976', omitted, omitted]);
    assert.deepEqual(given.filter((_, i) => i % 2), given.filter((_, i) => i % 2 === 0), 'the same with `execute`');
    const [zoned] = (await visit('/zone')).sql;
    assert.deepEqual([zoned.params, zoned.rows[0][1]], [['2026-01-01T05:30:00.000+05:30'], '2026-07-27T23:30:00.000+05:30']);
  });

  test('every kind of value the app gets', async () => {
    const { sql: [query, execute] } = await visit('/kinds');
    const rowOf = ({ fields, rows: [row] }) => Object.fromEntries(fields.map(({ name }, i) => [name, row[i]]));
    const expected = { id: 1, tiny: 1, small: 5, big: 9007199254740992, amount: '2.50', ratio: 0.1, single_ratio: 0.1, day: local('2026-07-27T00:00:00.000'), at: local('2026-07-27T23:30:00.500'), moment: local('2026-07-27T23:30:00.000'),
      clock: '09:05:00', y: 2026, kind: 'b', tags: 'x,y', doc: omitted, bits: omitted, bytes: omitted, blob_: omitted, place: omitted, long_: omitted };
    assert.deepEqual(rowOf(query), expected);
    assert.deepEqual(rowOf(execute), { ...expected, single_ratio: 0.10000000149011612 }, 'what the app sees, in every digit');
    assert.ok(fromOf(query).every((from, i) => from === `shop.kinds.${query.fields[i].name}`));
  });

  test('a time zone that the app sets for its connections belongs to the name', async () => {
    const { events, sql: [read] } = await visit('/session-zone');
    assert.match(read.db, /\/shop in \+00:00$/);
    const set = app.events.find(({ text }) => text?.startsWith('set time_zone'));
    assert.deepEqual([set.site.line, set.requestId], [app.lineOf('zone'), null]);
    await until(() => app.events.some((event) => event.t === 'catalog' && event.db === read.db), 'the catalog of that name');
    assert.equal(app.events.find((event) => event.t === 'catalog' && event.db === read.db).timeZone, 'UTC');
    assert.ok(events.length);
  });

  test('what `mysql2` puts into a text: a `?` for each value', async () => {
    const { sql } = await visit('/expanded');
    assert.deepEqual(sql.map(({ text, params }) => [text, params]), [
      ['select * from notes where id in (?, ?, ?) and name <> ?', [1, 2, 3, '?']],
      ['select * from `notes` where `notes`.`id` = ? and "?" = \'?\' -- ?\n', [1]],
      ['update notes set `name` = ?, `id` = ? where id = ?', ['new', 7, 7]],
      ['insert into notes (id, name) values (?, ?), (?, upper("b")) on duplicate key update name = values(name)', [7, 'a', 8]],
      ...[1, 2].map(() => ['select * from notes where id = ? or name = ? or id = ?', [1, 'a', 1]])]);
    assert.deepEqual((await visit('/own-format')).sql.map(({ text, params }) => [text, params]), [['select * from notes where id = 5', []]]);
    const { sql: [many] } = await visit('/too-many');
    assert.deepEqual([many.text, many.params, many.rowCount], ['insert into numbers values ?', [omitted], 33_000]);
  });

  test('secrets in JSON and bytes are told beside the rows, all other values that are left out are not', async () => {
    await db.sql('create table safes (id int primary key, recovery_codes json, config json, tags json, token_hash varbinary(9), long_key text)');
    await db.sql(`insert into safes values (1, '["K7P2-1111", "Q9X4 2222"]', '{"host": "mail.x", "password": "horse-1"}', '["red"]', x'ab01', repeat('k', 5000))`);
    const { sql: [first, second, read], body } = await visit('/secrets');
    assert.ok(body.includes('Q9X4 2222'));
    assert.deepEqual([first.params, first.secrets], [[2, '["WRIT-1111"]', '["sent"]', omitted], ['WRIT-1111', 'ab02', 'qwI']]);
    assert.deepEqual([second.params, second.secrets], [[omitted, omitted, 2], ['WRIT-2222']]);
    assert.deepEqual(read.rows[0], [1, ...Array(5).fill(omitted)]);
    assert.deepEqual([read.secrets, read.moreSecrets], [['K7P2-1111', 'Q9X4 2222', 'horse-1', 'ab01', 'qwE', 'WRIT-1111', 'WRIT-2222', 'ab02', 'qwI'], true], 'the long key has another name in the query');
  });

  test('how many rows stand as the statement says, and the number of a new one', async () => {
    const { sql } = await visit('/counts');
    assert.deepEqual(sql.map(({ rowCount, newId }) => [rowCount, newId ?? null]), [[2, '1'], [1, null], [0, null], [2, null], [1, null], [3, null], [2, '1'], [1, '4'], [1, null], [null, null]]);
  });

  test('where a column comes from, only if that is sure', async () => {
    const { sql } = await visit('/origins');
    const id = 'shop.notes.id', name = 'shop.notes.name';
    assert.deepEqual(sql.map(fromOf), [[id, name], [id, null], [id, name], [null], [null], [null], [null], ['shop.merged.id'], ['shop.grouped.id'], ['shop.apart.id'], ['shop.apart.id'], [null], [name], [null], [name, null], [null], [id, id], [id], [null]]);
  });

  test('a table for one connection alone is not the one that all others see', async () => {
    const { sql } = await visit('/own-table');
    assert.deepEqual(sql.map((event) => [event.ownPath ?? false, new Set(fromOf(event)).size]), [[false, 0], [true, 0], [true, 1], [false, 20]]);
    assert.deepEqual(fromOf(sql[2]), [null, null]);
  });

  test('900 rows: 200 are kept, also of a stream', async () => {
    for (const address of ['/many', '/stream']) {
      const { body, sql: [event] } = await visit(address);
      assert.deepEqual([body, event.rows.length, event.truncated, event.rowCount], ['900', 200, true, 900], address);
    }
  });

  test('two columns with one name: an object keeps the last, a row in order and rows in tables keep both', async () => {
    const { body, sql } = await visit('/same-names');
    assert.deepEqual(JSON.parse(body)[1], [[1, 'a', 2]]);
    assert.deepEqual(sql.map(({ fields, rows }) => [fields.map(({ name }) => name), rows[0].length]), [[['name', 'id'], 2], [['id', 'name', 'id'], 3], [['id', 'id'], 2], [['id', 'id'], 2]]);
    assert.ok(sql.flatMap(({ rows }) => rows[0]).every((value) => value !== null));
  });

  test('bundled into the app, as Next.js does it: the lines of the source', async () => {
    const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bw-bundled-'))), outfile = path.join(folder, 'app.cjs');
    await build({ entryPoints: [fixture], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node22', sourcemap: 'inline', logLevel: 'error' });
    const bundled = await startApp([process.execPath, outfile], { env });
    try {
      for (const name of ['promise', 'prepared', 'cluster', 'held']) {
        assert.equal(JSON.parse((await bundled.get(`/${name}?id=${name}`)).body), name);
        const { site, params, requestId } = await until(() => bundled.events.find((event) => event.t === 'sql' && event.params[0] === name), name);
        assert.equal(bundled.events.filter((event) => event.t === 'sql' && event.params[0] === name).length, 1, 'each query once');
        assert.deepEqual([site?.line, params, typeof requestId], [app.lineOf(name), [name], 'string']);
      }
    } finally {
      await bundled.stop();
      await rm(folder, { recursive: true, maxRetries: 10 });
    }
  });

  test('a user that the server refuses: the tool does not try that password too', async () => {
    await db.sql("create user guarded identified by 'right'");
    assert.deepEqual(JSON.parse((await visit('/refused-user')).body), ['PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED', '08S01']);
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    assert.deepEqual(app.output.join('').split('\n').filter((line) => line.startsWith('but-why:')), []);
  });

  test('a value that cannot be written: the app gets its error, and the tool goes on', async () => {
    assert.equal(JSON.parse((await visit('/failing-value')).body), 'not for you');
    assert.equal((await visit('/promise?id=1')).sql.length, 1);
    assert.deepEqual(app.output.join('').split('\n').filter((line) => line.startsWith('but-why:')), []);
  });
});
