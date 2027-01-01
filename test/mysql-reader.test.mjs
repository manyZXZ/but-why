// What the tool asks a real MySQL server itself, and whether what it says about a value is what the server holds.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import mysql from 'mysql2/promise';
import { sqlCells } from '../dist/collector/cells.js';
import { storedText } from '../dist/collector/stored.js';
import { askMysql, readWithMysql } from '../dist/preload/mysql-reader.js';
import { readCell } from '../dist/preload/reader.js';
import { runScript, startApp, stopTree, until, watchedEnv } from './support/app.mjs';
import { startCollector } from './support/collector.mjs';
import { noMysql, startMysql } from './support/mysql.mjs';
import { allowed } from './support/speed.mjs';

describe('on a real server', { skip: noMysql, concurrency: 4 }, () => {
  let server, databases = 0;
  before(async () => { server = await startMysql({ options: ['--mysql-native-password=ON'] }); });
  after(async () => { await server?.stop(); });

  /** A database of its own, so that the tests can run side by side, and a user of its own who may only read and write in it. */
  async function database(t, texts = [], { user = `user${databases + 1}`, plugin = 'caching_sha2_password' } = {}) {
    const name = `shop${++databases}`, password = `for ${name} only`;
    await server.sql(`create database ${name}`);
    const admin = await mysql.createConnection({ uri: server.url.replace(/\w+$/, name) });
    t.after(() => admin.end());
    for (const text of ["create table users (id varchar(20) primary key, coins int not null)", "insert into users values ('u1', 50)", `create user ${user} identified with ${plugin} by '${password}'`,
      `grant select, insert, update, delete, trigger on \`${name}\`.* to ${user}`, ...texts]) await admin.query(text);
    const url = `mysql://${user}:${encodeURIComponent(password)}@127.0.0.1:${server.port}/${name}${plugin.startsWith('caching') ? `?ssl=${encodeURIComponent(JSON.stringify({ ca: server.ca }))}` : ''}`;
    const lines = async () => (await admin.query('select id from information_schema.processlist where user = ?', [user]))[0].length;
    return { name, url, user, lines, sql: async (text, params) => (await admin.query(text, params))[0] };
  }

  async function start(t, url, env = {}) {
    const collector = await startCollector(t);
    const app = await startApp(['node', 'test/fixtures/reader/mysql.mjs'], { env: { WAY: 'serve', MYSQL_URL: url, BUT_WHY_URL: collector.url, BUT_WHY_TOKEN: collector.token, ...env } });
    t.after(() => app.stop());
    const catalog = () => until(() => collector.events.find((event) => event.t === 'catalog'), 'the catalog');
    return { ...app, collector, catalog, read: async (cell) => {
      const { db, name } = await catalog();
      return collector.ask({ do: 'read', db, cell: { schema: name, table: 'users', key: { id: 'u1' }, column: 'coins', ...cell } });
    } };
  }

  /** The reader in this process, for a connection with these settings. */
  async function reader(t, { url, name }, settings = {}) {
    const connection = await mysql.createConnection({ uri: url, ...settings }), db = `${name} ${JSON.stringify(settings)}`;
    t.after(() => connection.destroy());
    readWithMysql(db, connection.connection, { database: name, zone: null });
    return (table, key, column) => readCell({ db: 'any', schema: name, table, key, column }, db);
  }

  test('a question that goes out as the server ends the kept connection is asked again over a new one', async (t) => {
    const { url } = await database(t);
    assert.deepEqual(await runScript('reader/mysql.mjs', { env: { WAY: 'lost', MYSQL_URL: url } }), [['killed', true], ['too quiet', true]]);
  });

  for (const [SETTINGS, ZONE, TZ] of [[{}, '', ''], [{ timezone: 'Z', supportBigNumbers: true, bigNumberStrings: true, decimalNumbers: true }, '+00:00', 'America/New_York'], [{ timezone: '+05:30', dateStrings: true }, '-03:30', 'UTC']])
    test(`every value of every type, ${JSON.stringify(SETTINGS)}, ${ZONE || 'the zone of the server'}: what is told is what the column holds`, async (t) => {
      const db = await database(t), collector = await startCollector(t);
      await db.sql(`grant create on ${db.name}.* to ${db.user}`);
      const child = spawn(process.execPath, ['test/fixtures/mysql-values.mjs'], { stdio: ['ignore', 'ignore', 'inherit'],
        env: { ...process.env, ...watchedEnv(collector, process.cwd()), MYSQL_URL: db.url, SETTINGS: JSON.stringify(SETTINGS), ZONE, ...(TZ && { TZ }) } });
      t.after(() => stopTree(child));
      const last = await until(() => collector.events.find(({ text }) => text?.includes("'done'")), 'the end', allowed(60_000));
      await collector.ask({ do: 'catalog', db: last.db });
      const catalog = collector.events.findLast((event) => event.t === 'catalog' && event.db === last.db);
      const columns = new Map(catalog.columns.filter(({ column }) => column === 'v').map((column) => [column.table, column])), held = new Map(), isInUtc = await mysql.createConnection({ uri: db.url, dateStrings: true });
      t.after(() => isInUtc.end());
      await isInUtc.query("set time_zone = '+00:00'");
      for (const [table, { type }] of columns) {
        const [rows] = await isInUtc.query({ sql: `select id, cast(v as char) from ${table}`, rowsAsArray: true });
        for (const [id, text] of rows) held.set(`${table} ${id}`, text === null ? null : storedText(type === 'timestamptz' ? `${text.replace(' ', 'T')}Z` : text, type));
      }
      let sure = 0;
      const wrong = [], events = collector.events.filter((event) => event.t === 'sql' && !event.error && /\bv\d+\b/.test(event.text)), asked = new Set();
      for (const event of events) {
        const { reads, writes } = await sqlCells(event, catalog);
        for (const { cell, stored } of [...reads, ...writes]) {
          const is = held.get(`${cell.table} ${cell.key?.id}`);
          if (cell.column !== 'v' || stored === undefined) continue;
          if (stored === is) sure++;
          else wrong.push(`${columns.get(cell.table).type} of ${cell.table}: ${event.params[1] ?? 'read'} told as ${stored}, is ${is}`);
          // And one of each type as the tool itself asks for it.
          if (asked.has(cell.table) || stored === null) continue;
          asked.add(cell.table);
          const answer = await collector.ask({ do: 'read', db: last.db, cell });
          assert.equal(storedText(answer.value, columns.get(cell.table).type), stored, `${JSON.stringify(cell)} ${JSON.stringify(answer)}`);
        }
      }
      assert.deepEqual(wrong.slice(0, 20), []);
      assert.ok(sure > 3_000, `only ${sure} were told`);
      assert.ok(asked.size > 25, `only ${asked.size} types were asked`);
    });

  test('a value that MySQL changes, or a number that it gives in steps, on a connection with settings of its own: only what is sure is told', async (t) => {
    const db = await database(t), collector = await startCollector(t);
    await db.sql('create table kept (id int primary key auto_increment, tiny tinyint, whole int unsigned, price decimal(5,2), name varchar(9), at datetime(3), moment timestamp(3) null)');
    const mode = (value) => `set session sql_mode = ${value}`, all = "300, -5, 12345.678, 'a', null, null", zone = "set time_zone = '-05:00'", when = "'2026-07-27 10:00:00'";
    const connections = [
      { texts: [`insert ignore into kept values (1, ${all})`, "insert ignore into kept values (2, 5, 5, 1.25, 'a', null, null)", "insert into kept values (3, 5, 5, 1.255, 'a', '2026-07-27T23:30:00.000+02:00', '2026-07-27T23:30:00.000+02:00')"] },
      { texts: [mode("''"), `insert into kept values (11, ${all})`, 'update kept set tiny = 300 where id = 11'] },
      { texts: [mode("(select replace(@@sql_mode, 'ONLY_FULL_GROUP_BY', ''))"), "insert into kept (id, tiny) values (21, 5)"] },
      { texts: [mode("'STRICT_TRANS_TABLES'"), "insert into kept (id, tiny) values (22, 5)"] },
      { texts: [mode("'STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES'"), "insert into kept (id, name) values (31, 'a\\\\b')"] },
      { texts: ['set @@auto_increment_increment = 10', "insert into kept (name) values ('b'), ('c')"] },
      { options: { charset: 'latin1_swedish_ci' }, texts: [["insert into kept (id, name) values (?, ?), (?, ?)", [4, 'ş', 5, 's']]] },
      { options: { flags: ['-SESSION_TRACK'] }, texts: [zone, `insert into kept (id, moment) values (1001, ${when})`] },
      { texts: [zone, `insert into kept (id, moment) values (1002, ${when})`] }];
    const child = spawn(process.execPath, ['test/fixtures/mysql-session.mjs'], { stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...process.env, ...watchedEnv(collector, process.cwd()), MYSQL_URL: db.url, CONNECTIONS: JSON.stringify(connections) } });
    t.after(() => stopTree(child));
    await until(() => collector.events.some(({ text }) => text?.includes("'the end'")), 'the end');
    const look = await mysql.createConnection({ uri: server.url.replace(/\w+$/, db.name), dateStrings: true });
    t.after(() => look.end());
    await look.query("set time_zone = '+00:00'");
    const held = new Map((await look.query('select * from kept'))[0].map((row) => [String(row.id), row])), sure = {}, wrong = [];
    for (const event of collector.events.filter(({ t, text, error }) => t === 'sql' && !error && /^(?:insert|update)/.test(text))) {
      const catalog = await until(() => collector.events.find((one) => one.t === 'catalog' && one.db === event.db), `the catalog of ${event.db}`);
      for (const { cell: { key, column }, stored } of (await sqlCells(event, catalog)).writes) {
        const row = held.get(key.id), { type } = catalog.columns.find((one) => one.table === 'kept' && one.column === column), is = row?.[column] ?? null;
        if (stored === undefined) continue;
        if (stored !== (is === null ? null : storedText(type === 'timestamptz' ? `${is.replace(' ', 'T')}Z` : is, type))) wrong.push([event.text, key, column, stored, row]);
        else if (stored !== null && column !== 'id') sure[`${key.id} ${column}`] = stored;
      }
    }
    assert.deepEqual(wrong, []);
    assert.deepEqual(sure, { '2 tiny': '5', '2 whole': '5', '2 price': '1.25', '2 name': 'a', '3 tiny': '5', '3 whole': '5', '3 price': '1.26', '3 name': 'a', '21 tiny': '5', '22 tiny': '5', '5 name': 's',
      '1001 moment': '2026-07-27T15:00:00.000Z', '1002 moment': '2026-07-27T15:00:00.000Z' });
  });

  test('letters that the character set of the connection lacks: neither a value nor a row is told by them', async (t) => {
    const db = await database(t), collector = await startCollector(t);
    await db.sql('create table letters (name varchar(9) collate utf8mb4_bin primary key, n int, note varchar(9))');
    await db.sql("insert into letters values ('?', 1, 'a'), ('ş', 2, 'ş'), ('x', 3, 'a😀'), ('ü', 4, 'ü')");
    const read = 'select * from letters order by n', write = [['update letters set note = ? where name = ?', ['ğ', 'x']], "update letters set note = 'ğ' where name = 'x'", "update letters set note = 'ok' where name = 'x'"];
    const connections = [{ options: { charset: 'utf8_general_ci' }, texts: [read] }, { options: { charset: 'latin1_swedish_ci' }, texts: [read, ...write] }, { texts: ['set names latin1', read, ...write, 'set names utf8mb4', write[0]] }];
    const child = spawn(process.execPath, ['test/fixtures/mysql-session.mjs'], { stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...process.env, ...watchedEnv(collector, process.cwd()), MYSQL_URL: db.url, CONNECTIONS: JSON.stringify(connections) } });
    t.after(() => stopTree(child));
    await until(() => collector.events.some(({ text }) => text?.includes("'the end'")), 'the end');
    const catalog = await until(() => collector.events.find((one) => one.t === 'catalog'), 'the catalog'), told = [];
    for (const event of collector.events.filter(({ t, text }) => t === 'sql' && text.includes('letters'))) {
      const { reads, writes } = await sqlCells(event, catalog);
      told.push([...reads, ...writes].filter(({ cell, stored }) => cell.column !== 'name' && stored !== undefined).map(({ cell, stored }) => `${cell.key?.name}.${cell.column} = ${stored}`).join(', '));
    }
    const latin = (x) => [`undefined.n = 1, undefined.note = a, undefined.n = 2, x.n = 3, ${x}ü.n = 4, ü.note = ü`, '', '', 'x.note = ok'];
    assert.deepEqual(told, ['undefined.n = 1, undefined.note = a, ş.n = 2, ş.note = ş, x.n = 3, ü.n = 4, ü.note = ü', ...latin(''), ...latin('x.note = ok, '), 'x.note = ğ']);
    assert.deepEqual(collector.events.find(({ params }) => params?.length === 2).params, ['ğ', 'x'], 'what the app sent is told as it was');
  });

  test('the catalog', async (t) => {
    const db = await database(t, ["create table `odd ``na.me` (id bigint unsigned primary key auto_increment, `Value` decimal(10,2) not null, half decimal(12,3) as (`Value` / 2) stored, note varchar(9) collate utf8mb4_bin, active tinyint(1), state enum('new', 'it''s, paid'), changed datetime default current_timestamp on update current_timestamp, at timestamp(3) null)",
      'create table pairs (a int, b char(3), c varchar(5) unique, tr varchar(5) collate utf8mb4_tr_0900_ai_ci, f float, primary key (b, a))', 'create table loose (id int)', 'create table partly (id int, secret int invisible)', 'create view shown as select id from users',
      'create trigger t1 before update on pairs for each row set new.c = 1', 'create trigger t2 after delete on pairs for each row set @a = 1', 'create trigger t3 before insert on pairs for each row set new.c = 1']);
    const { columns, ...rest } = await (await start(t, db.url).then(async (app) => { await app.get('/coins'); return app; })).catalog();
    const { db: name, identity, timeZone } = rest;
    assert.deepEqual([name, rest.name, rest.searchPath, rest.dialect], [`mysql://${db.user}@127.0.0.1:${server.port}/${db.name}`, db.name, [db.name], 'mysql']);
    assert.match(identity, /^[\da-f-]{36}:.+:\d+$/);
    assert.equal(typeof timeZone, 'string');
    const table = (one) => columns.filter((column) => column.table === one && column.schema === db.name).map(({ tableId: _, schema: _1, table: _2, columnId, view, triggered, ...column }) => ({ no: columnId, ...column }));
    const [plain, key] = [{ primaryKey: false, modifier: -1, generated: null }, { primaryKey: true, modifier: -1, generated: null }];
    assert.deepEqual(table('odd `na.me'), [{ no: 1, column: 'id', type: 'int8', ...key, auto: true, onlyKey: true }, { no: 2, column: 'Value', type: 'numeric', ...plain, modifier: (10 << 16 | 2) + 4, onlyKey: true },
      { no: 3, column: 'half', type: 'numeric', ...plain, modifier: (12 << 16 | 3) + 4, generated: ['Value'], onlyKey: true }, { no: 4, column: 'note', type: 'varchar', ...plain, modifier: 13, onlyKey: true }, { no: 5, column: 'active', type: 'int2', ...plain, onlyKey: true },
      { no: 6, column: 'state', type: 'enum', ...plain, labels: ['new', "it's, paid"], anyCase: true, onlyKey: true }, { no: 7, column: 'changed', type: 'timestamp', ...plain, modifier: 10, onUpdate: true, onlyKey: true }, { no: 8, column: 'at', type: 'timestamptz', ...plain, modifier: 13, onlyKey: true }]);
    assert.deepEqual(table('pairs').map(({ column, type, primaryKey, anyCase = false, onlyKey = false }) => [column, type, primaryKey, anyCase, onlyKey]),
      [['a', 'int4', true, false, false], ['b', 'bpchar', true, true, false], ['c', 'varchar', false, true, false], ['tr', 'citext', false, false, false], ['f', 'float', false, false, false]]);
    assert.deepEqual(['users', 'pairs', 'shown', 'loose'].map((one) => columns.find((column) => column.table === one && column.schema === db.name)).map(({ view, triggered, onlyKey = false }) => [view, triggered, onlyKey]),
      [[false, 0, true], [false, 4 + 16, false], [true, 0, false], [false, 0, false]]);
    assert.deepEqual(table('partly').map(({ column, hidden }) => [column, hidden]), [['id', undefined], ['secret', true]], 'what `select *` leaves out');
    assert.ok(columns.every(({ table, hidden }) => table === 'partly' || hidden === undefined));
    assert.ok(columns.every(({ schema }) => schema === db.name), 'only what this user may see');
  });

  test('finds a row by a key of any type, and says when there is none', async (t) => {
    const keys = { bigint: ['bigint unsigned', '18446744073709551614'], number: ['decimal(20,10)', '12345678.0123456789'], text: ['varchar(20)', "o'Brien \\ \"ü\" 😀"], exact: ['varchar(9) collate utf8mb4_bin', 'Aa'], fixed: ['char(9)', 'a b'], day: ['date', '2026-07-27'],
      at: ['datetime(6)', '2026-07-27 23:30:00.123456', '2026-07-27 23:30:00.123'], moment: ['timestamp(3)', '2026-07-27 23:30:00.120', null], clock: ['time(3)', '09:05:00.5'], year: ['year', '2026'], kind: ["enum('a', 'b')", 'b'], one: ['tinyint(1)', '1'] };
    const db = await database(t, Object.entries(keys).flatMap(([name, [type, value]]) => [`create table k_${name} (k ${type} primary key, v varchar(9))`, `insert into k_${name} values (${mysql.escape(value)}, '${name}')`]));
    await db.sql('create table pairs (a int, `b ``c` varchar(5), v json, primary key (a, `b ``c`))');
    await db.sql(`insert into pairs values (1, 'x', '{"a": 1}'), (1, 'y', null)`);
    const read = await reader(t, db);
    const [{ at }] = await db.sql('select unix_timestamp(k) as at from k_moment');
    for (const [name, [, value, asKept = value]] of Object.entries(keys)) assert.equal(await read(`k_${name}`, { k: asKept ?? new Date(Number(at) * 1_000).toISOString() }, 'v'), name);
    assert.equal(await read('pairs', { a: '1', 'b `c': 'x' }, 'v'), '{"a": 1}');
    assert.equal(await read('pairs', { a: '1', 'b `c': 'y' }, 'v'), null);
    assert.equal(await read('pairs', { a: '2', 'b `c': 'y' }, 'v'), undefined);
    assert.equal(await read('k_text', { k: 'nobody' }, 'v'), undefined);
    await assert.rejects(read('pairs', { a: '1' }, 'v'), /More than one row/);
    await assert.rejects(read('users', { coins: '50' }, 'id'), { code: '42703' });
    await assert.rejects(read('users', { id: 'u1' }, 'nothing'), { code: '42703' });
    await assert.rejects(read('nothing', { id: 'u1' }, 'coins'), /doesn't exist|not in the primary key/);
    await db.sql('alter table users add column stars int not null default 5');
    assert.equal(await read('users', { id: 'u1' }, 'stars'), '5', 'a column that is newer than the catalog');
  });

  test('whatever the app has set for its own connection', async (t) => {
    const db = await database(t, ["create table odd (id int primary key, big bigint, doc json, at datetime(3), name varchar(9))", `insert into odd values (1, 9007199254740993, '{"a":1}', '2026-07-27 23:30:00.5', 'x')`]);
    const settings = [{ typeCast: () => 'mine', dateStrings: false }, { typeCast: false, rowsAsArray: true }, { nestTables: true, namedPlaceholders: true }, { queryFormat: () => 'select broken' }, { multipleStatements: true, charset: 'latin1' }, { enableKeepAlive: false, disableEval: true }, { flags: ['-FOUND_ROWS'], maxPreparedStatements: 1 }];
    for (const one of settings) {
      const read = await reader(t, db, one);
      assert.deepEqual(await Promise.all(['big', 'doc', 'at', 'name'].map((column) => read('odd', { id: '1' }, column))), ['9007199254740993', '{"a": 1}', '2026-07-27 23:30:00.500', 'x'], JSON.stringify(one));
    }
  });

  for (const plugin of ['caching_sha2_password', 'mysql_native_password']) test(`a user with a password and few rights, ${plugin}`, async (t) => {
    const db = await database(t, [], { user: `few_${plugin.slice(0, 7)}`, plugin });
    await db.sql(`revoke all privileges, grant option from ${db.user}`);
    for (const text of [`grant select (id, coins) on ${db.name}.users to ${db.user}`, 'create table secrets (id int primary key, word varchar(9))',
      "create table notes (id int primary key auto_increment, name varchar(9) unique, big varchar(9) as (upper(name)), state enum('a'), at timestamp default current_timestamp on update current_timestamp)", `grant select, insert on ${db.name}.notes to ${db.user}`]) await db.sql(text);
    const app = await start(t, db.url), columns = async (from) => (await from.catalog()).columns.filter(({ schema }) => schema === db.name).map(({ tableId: _, ...column }) => column);
    assert.equal(JSON.parse((await app.get('/coins')).body), 50);
    const all = await start(t, server.url.replace(/\w+$/, db.name));
    await all.get('/coins');
    const seen = await columns(app), whole = await columns(all);
    assert.ok(whole.every(({ triggered }) => triggered === 0));
    // Whether there are triggers is hidden from this user, so what one could change is not known.
    assert.deepEqual(seen, whole.filter(({ table }) => table !== 'secrets').map((column) => ({ ...column, triggered: 4 + 16 })));
    assert.deepEqual(await app.read({}), { value: '50' });
    assert.match((await app.read({ table: 'secrets', key: { id: '1' }, column: 'word' })).error.message, /denied|not in the primary key/);
    assert.deepEqual(app.output, []);
  });

  test('two names of one server meet, and those of two servers do not', async (t) => {
    const db = await database(t), other = await startMysql();
    t.after(() => other.stop());
    const identities = await Promise.all([db.url, db.url.replace('127.0.0.1', 'localhost'), other.url].map(async (url) => {
      if (url === other.url) for (const text of ['create table users (id varchar(20) primary key, coins int)', "insert into users values ('u1', 1)"]) await other.sql(text);
      const app = await start(t, url);
      await app.get('/coins');
      return (await app.catalog()).identity;
    }));
    assert.equal(identities[0], identities[1]);
    assert.notEqual(identities[0], identities[2]);
  });

  test('reads the committed value while the app holds its only connection in a transaction', async (t) => {
    const db = await database(t), app = await start(t, db.url);
    await app.get('/coins');
    await app.catalog();
    await app.get('/hold');
    assert.equal(JSON.parse((await app.get('/coins')).body), 999);
    assert.deepEqual(await app.read({}), { value: '50' });
    await app.get('/release');
    await db.sql("update users set coins = 60 where id = 'u1'");
    assert.deepEqual(await app.read({}), { value: '60' });
    await until(async () => (await db.lines()) === 1, 'the end of our connection', allowed(3_000));
  });

  test('nothing is written, and a question has its time', async (t) => {
    const db = await database(t, ['create table slow (id int primary key, n int)', 'insert into slow values (1, 1)']), connection = await mysql.createConnection(db.url);
    t.after(() => connection.destroy());
    const ask = askMysql(connection.connection, db.name, false);
    await assert.rejects(ask('update users set coins = 0', []), /READ ONLY/);
    assert.deepEqual(await ask('select coins from users', []), [[50]]);
    const begin = performance.now();
    await assert.rejects(ask('select count(*) from information_schema.columns a, information_schema.columns b, information_schema.columns c, information_schema.columns d where a.column_name < b.column_name and c.column_name < d.column_name', []));
    // Somebody else locks the table.
    const locker = await mysql.createConnection(server.url.replace(/\w+$/, db.name));
    t.after(() => locker.destroy());
    await locker.query('lock tables slow write');
    await assert.rejects(ask('select n from slow', []));
    assert.ok(performance.now() - begin < allowed(6_500), `${performance.now() - begin} ms`);
    await locker.query('unlock tables');
    assert.deepEqual(await ask('select n from slow', []), [[1]]);
  });

  test('an app that stands still in a debugger does not keep a table locked', async (t) => {
    const db = await database(t);
    const child = spawn('node', ['test/fixtures/reader/mysql.mjs'], { env: { ...process.env, WAY: 'paused', MYSQL_URL: db.url }, stdio: 'ignore' });
    t.after(() => stopTree(child));
    await until(async () => (await db.lines()) === 2, 'the question of the reader');
    await db.sql('set session lock_wait_timeout = 6');
    await db.sql('alter table users add column stars int');
  });

  test('a short script ends soon, and its catalog arrives', async (t) => {
    const db = await database(t), collector = await startCollector(t);
    const { stdout, stderr } = await promisify(execFile)('node', ['test/fixtures/reader/mysql.mjs'], { env: { ...process.env, ...watchedEnv(collector, process.cwd()), WAY: 'script', MYSQL_URL: db.url } });
    assert.ok(Number(stdout) < allowed(5_000), stdout);
    assert.equal(stderr, '');
    const kinds = collector.events.map((event) => event.t);
    assert.ok(kinds.includes('sql'));
    assert.ok(kinds.includes('catalog') || Number(stdout) > 490, `it ended after ${stdout} ms without the catalog, and may stay 500`);
    await until(async () => (await db.lines()) === 0, 'the end of all connections', allowed(3_000));
  });

  // `localhost` has two addresses, and the first one may lead nowhere.
  for (const host of ['127.0.0.1', 'localhost']) test(`a server that never answers the tool does not hold up the end of a script: ${host}`, async (t) => {
    const db = await database(t), collector = await startCollector(t), sockets = [];
    const gate = net.createServer((client) => {
      sockets.push(client.on('error', () => {}));
      if (sockets.length === 1) client.pipe(net.connect(server.port, '127.0.0.1').on('error', () => {})).pipe(client);       // the app comes first
    }).listen(0, '127.0.0.1');
    await once(gate, 'listening');
    t.after(() => { gate.close(); for (const socket of sockets) socket.destroy(); });
    const { stdout } = await promisify(execFile)('node', ['test/fixtures/reader/mysql.mjs'], { env: { ...process.env, ...watchedEnv(collector, process.cwd()), WAY: 'script', MYSQL_URL: db.url.replace(`127.0.0.1:${server.port}`, `${host}:${gate.address().port}`) } });
    assert.ok(Number(stdout) < allowed(1_500), `${stdout} ms`);
    assert.equal(sockets.length, 2, 'the tool did ask');
  });

  test('a refused connection leaves the app alone, says so once and works later', async (t) => {
    const db = await database(t);
    await db.sql(`alter user ${db.user} with max_user_connections 1`);
    const app = await start(t, db.url);
    assert.equal(JSON.parse((await app.get('/coins')).body), 50);
    await until(() => app.output.length, 'the line in the terminal');
    assert.match(app.output.join(''), /^but-why: .*max_user_connections.*\n$/);
    await db.sql(`alter user ${db.user} with max_user_connections 0`);
    await until(async () => { await app.get('/coins'); return app.collector.events.some((event) => event.t === 'catalog'); }, 'the catalog', allowed(15_000));
    assert.equal(app.output.length, 1);
  });

  test('through a function that opens the socket: ours is another one', async (t) => {
    const db = await database(t), opened = [], { port } = server;
    const stream = () => { const socket = net.connect(port, '127.0.0.1'); opened.push(socket); return socket; };
    const read = await reader(t, { ...db, url: db.url.replace(`:${port}/`, ':1/') }, { stream });
    assert.equal(await read('users', { id: 'u1' }, 'coins'), '50');
    assert.equal(opened.length, 2);
    const one = net.connect(port, '127.0.0.1'), shared = await reader(t, { ...db, url: db.url.replace(`:${port}/`, ':1/') }, { stream: one, connectTimeout: 5_000 });
    await assert.rejects(shared('users', { id: 'u1' }, 'coins'));
    assert.ok(!one.destroyed);
  });
});
