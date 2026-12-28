import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { HistoryStore } from '../dist/collector/store.js';
import { runScript, startApp, until } from './support/app.mjs';
import { noMysql, startMysql } from './support/mysql.mjs';

const file = 'test/fixtures/drizzle-mysql-app.mjs', omitted = { omitted: true };

describe('Drizzle on a real MySQL server', { skip: noMysql }, () => {
  let db, app;
  const fill = async () => {
    for (const text of ['drop table if exists users, orders', `create table users (user_id varchar(20) primary key, coin_balance int not null, is_admin tinyint(1) default 0, role enum('member', 'admin') default 'member',
      joined_at datetime(3), seen_at timestamp(3), born_on date, settings json, code varchar(20))`,
      'create table orders (id serial primary key, user_id varchar(20) not null, total decimal(10, 2) not null, is_paid tinyint(1) not null default 0)']) await db.sql(text);
    for (let n = 0; n < 25; n++) {
      await db.sql(`insert into users values ('u${n}', ${100 + n}, ${n % 2}, 'member', '2026-12-27 09:00:00.5', '2026-12-27 09:00:00.007', '2001-02-03', '{"theme": "dark"}', '<c>')`);
      await db.sql(`insert into orders (user_id, total, is_paid) values ('u${n}', 10.50, ${(n + 1) % 2})`);
    }
  };
  before(async () => {
    db = await startMysql({ options: ['--default-time-zone=+03:00'] });
    await fill();
    await db.sql('create database other');
    await db.sql("create table other.users (user_id varchar(20) primary key)");
    await db.sql("insert into other.users values ('of the other')");
    app = await startApp([process.execPath, file], { env: { MYSQL_URL: db.url } });
  });
  after(async () => {
    await app?.stop();
    await db?.stop();
  });

  async function visit(route, id = 'u3') {
    const { requestId, status, body } = await app.get(`/${route}?id=${id}`);
    assert.equal(status, 200, body);
    await until(() => app.events.some((event) => event.t === 'response' && event.id === requestId), `the events of /${route}`);
    const events = app.events.filter((event) => event.requestId === requestId), sql = events.filter(({ t }) => t === 'sql');
    return { requestId, answer: JSON.parse(body), sql, objects: events.filter(({ t }) => t === 'objects'), tx: app.events.filter(({ t, tx }) => t === 'tx' && sql.some((one) => one.tx === tx)) };
  }

  for (const name of ['awaited', 'returned', 'atOnce', 'shared', 'prepared', 'callbacks', 'signed', 'streamed', 'updated', 'inserted', 'deleted', 'raw', 'relational', 'extras']) {
    test(`${name}: 20 parallel requests keep their line and request`, async () => {
      const hits = await Promise.all(Array.from({ length: 20 }, (_, n) => visit(name, `u${n}`)));
      for (const [n, { sql }] of hits.entries()) {
        assert.equal(sql.length, 1);
        if (name !== 'shared') assert.ok(sql[0].params.some((value) => String(value).endsWith(`u${n}`)));
        assert.deepEqual(sql[0].site, { file, line: app.lineOf(name) });
        assert.equal(sql[0].via, name === 'raw' ? null : 'drizzle');
      }
    });
  }

  test('the names of the code, and what it makes of a number', async () => {
    const shown = ({ sql: [{ fields }] }) => fields.map(({ codeName, name, as }) => [codeName, name, as]);
    assert.deepEqual(shown(await visit('awaited')), [['id', 'user_id', undefined], ['coins', 'coin_balance', undefined], ['isAdmin', 'is_admin', 'flag'], ['role', 'role', undefined], ['joinedAt', 'joined_at', undefined],
      ['seenAt', 'seen_at', undefined], ['bornOn', 'born_on', undefined], ['settings', 'settings', undefined], ['code', 'code', undefined]]);
    assert.deepEqual(shown(await visit('joined')), [['admin', 'is_admin', 'flag'], ['at', 'seen_at', undefined], ['other', 'code', undefined], ['paid', 'is_paid', 'flag']]);
    assert.deepEqual(shown(await visit('prepared')).map(([name]) => name), ['who', 'balance']);
    assert.deepEqual(shown(await visit('raw')), [[null, 'id', undefined]]);
    assert.deepEqual(shown(await visit('extras')).map(([name, , as]) => [name, as]), [['id', undefined], ['isAdmin', 'flag'], ['twice', undefined]]);
    assert.deepEqual(shown(await visit('relational')).map(([name]) => name), ['id', 'coins', 'isAdmin', 'role', 'joinedAt', 'seenAt', 'bornOn', 'settings', 'code', 'orders']);
  });

  test('relational queries come as objects too, with the tables they belong to', async () => {
    const { objects: [event, ...others], sql: [query], answer } = await visit('relational');
    assert.deepEqual([others, event.db, event.model, event.action, event.site], [[], query.db, 'users', 'findFirst', query.site]);
    assert.deepEqual(event.result, { ...answer, settings: omitted, code: omitted });
    assert.deepEqual([answer.isAdmin, answer.orders[0].customer], [true, { coins: 103 }]);
    assert.deepEqual((await visit('extras')).objects.map(({ action, result }) => [action, result[0].id, result[0].isAdmin]), [['findMany', 'u3', true]]);
    assert.deepEqual((await visit('relational', 'nobody')).objects.map(({ result }) => result), [null]);
    const { models } = app.events.findLast(({ t }) => t === 'models');
    assert.deepEqual(models.users.fields.map(({ column, type }) => [column, type]), [['user_id', 'varchar(20)'], ['coin_balance', 'int'], ['is_admin', 'flag'], ['role', "enum('member','admin')"], ['joined_at', 'datetime(3)'],
      ['seen_at', 'timestamp(3)'], ['born_on', 'date'], ['settings', 'json'], ['code', 'json'], ['orders', 'orders']]);
  });

  test('a relational query after USE belongs to the other database', async () => {
    const { objects: [event], sql, answer } = await visit('other'), usual = (await visit('relational')).objects[0];
    assert.deepEqual([answer, event.result, event.db], [[{ id: 'of the other' }], answer, sql.find(({ text }) => text.includes('select')).db]);
    assert.deepEqual([usual.db, event.db].map((db) => /\/(\w+)$/.exec(db)[1]), ['shop', 'other']);
  });

  test('what was read, in the history: a cell is the same for both kinds of query', async () => {
    const { requestId } = await visit('awaited', 'u21'), other = await visit('relational', 'u21'), store = new HistoryStore();
    await until(() => app.events.some(({ t }) => t === 'catalog'), 'the catalog');
    await store.add(app.events, 'run');
    await store.settled();
    const read = (id) => Object.fromEntries(store.reads([id]).filter(({ cell }) => cell.table === 'users' && cell.key?.user_id === 'u21').map(({ codeName, stored }) => [codeName, stored]));
    const expected = { id: 'u21', coins: '121', isAdmin: '1', role: 'member', joinedAt: '2026-12-27 09:00:00.500', seenAt: '2026-12-27T06:00:00.007Z', bornOn: '2001-02-03' };
    assert.deepEqual(read(other.requestId), expected);
    // The value of the app is what its own converter made of this text. The query says only what the database gave.
    assert.deepEqual(read(requestId), { ...expected, code: '<c>' });
  });

  test('a transaction, and one inside of it that is taken back', async () => {
    const { sql, tx, answer } = await visit('transaction', 'u7');
    assert.deepEqual(answer, { coins: 107 });
    assert.deepEqual(sql[0].site, { file, line: app.lineOf('inside') });
    assert.deepEqual([new Set(sql.map((one) => one.tx)).size, sql.length], [1, 3]);
    assert.deepEqual(tx.map(({ state }) => state), ['savepoint', 'rollback-to', 'commit']);
    const settled = await visit('settled');
    assert.deepEqual([settled.answer, settled.sql.filter(({ text }) => text.startsWith('insert')).map(({ params, newId }) => [params, typeof newId]), settled.tx.map(({ state }) => state)], ['number', [[['settled', '2'], 'string']], ['commit']]);
  });

  test('errors keep the line of their query', async () => {
    const failures = (await visit('errors')).sql.filter(({ error }) => error);
    const linesOf = (code) => failures.filter(({ error }) => error.code === code).map(({ site }) => site?.line);
    assert.equal(failures.length, 6);
    assert.equal(linesOf('ER_DUP_ENTRY')[1], app.lineOf('broken'));
    assert.equal(linesOf('ER_BAD_FIELD_ERROR')[0], app.lineOf('unknown'));
    assert.ok(failures.every(({ site }) => site?.file === file));
  });

  test('a query that could not be built says nothing about the next one', async () => {
    const { sql } = await visit('leftOver');
    assert.deepEqual(sql.map(({ site, via }) => [site.line, via]), [[app.lineOf('leftOver'), null]]);
  });

  test('the app sees the same with and without the tool', async () => {
    const seen = [];
    for (const watch of [true, false]) {
      await fill();
      seen.push(await runScript('drizzle-mysql-app.mjs', { watch, env: { MYSQL_URL: db.url } }));
    }
    // The text that is added to Drizzle's own files moves what stands behind it in the same line.
    const [watched, plain] = seen.map((one) => JSON.parse(JSON.stringify(one).replaceAll(/((?:query-promise|select)\.js:\d+):\d+/g, '$1')));
    assert.deepEqual(watched, plain);
    assert.match(plain.errors[1].stack, /drizzle-mysql-app\.mjs/);
  });
});
