// A server with one path for each thing that `mysql.test.mjs` looks at. "// <name>" marks the line of a query.
// It needs the tables that the test makes.
import http from 'node:http';
import mysql from 'mysql2';

const uri = process.env.MYSQL_URL;
const core = mysql.createPool({ uri, connectionLimit: 4 }), pool = core.promise();
const single = mysql.createPool({ uri, connectionLimit: 1 });
const several = mysql.createPool({ uri, connectionLimit: 1, multipleStatements: true }).promise();
const inUtc = mysql.createPool({ uri, connectionLimit: 1 }).promise();
inUtc.on('connection', (connection) => { connection.query("set time_zone = '+00:00'"); }); // zone
const cluster = mysql.createPoolCluster({ removeNodeErrorCount: 5 });
cluster.add('good', { uri, connectionLimit: 1 });
cluster.add('gone', { uri: uri.replace(/:\d+\//, ':1/'), connectionLimit: 1 });
let shared;                                                  // one connection that the first request opens

/** A connection of its own for each test of a transaction. */
async function on(work, settings) {
  const connection = await mysql.createConnection({ uri, ...settings }).promise();
  try {
    return await work(connection);
  } finally {
    connection.destroy();
  }
}
/** Sends one text after the other, whatever comes back. */
const run = (texts, settings) => on(async (connection) => {
  for (const text of texts) await (Array.isArray(text) ? connection.query(...text) : connection.query(text)).catch(() => {});
}, settings);

const note = (id) => `insert into notes values (${id}, 'a') on duplicate key update name = 'a'`;
const transactions = {
  commit: ['begin', note(1), 'commit'],
  rollback: ['start transaction', note(2), 'rollback'],
  words: ['/* why */ START TRANSACTION -- so', note(1), '# done\n COMMIT WORK'],
  savepoints: ['begin', 'savepoint A', note(1), 'savepoint `b c`', note(2), 'rollback to savepoint a', 'release savepoint nothing', 'rollback work to A', 'release savepoint A', 'commit'],
  chain: ['begin', note(1), 'commit and chain', note(2), 'rollback and no chain', note(3)],
  again: ['begin', note(1), 'begin', note(2), 'rollback'],
  table: ['begin', note(1), 'create table if not exists made (id int)', note(2)],
  'failed table': ['begin', note(1), 'create table notes (id int)', note(2)],
  mistake: ['begin', note(1), 'create table (', 'insert into notes values (1, null)', 'commit'],
  temporary: ['begin', note(1), 'create temporary table own (id int)', 'commit'],
  'without autocommit': ['set autocommit = 0', 'select 1', 'select id from notes', note(1), 'commit', note(2), 'set autocommit = 1', note(3)],
  lost: ['begin', note(1)],
  procedure: ['begin', note(1), 'call ends()', note(2)],
};

const nested = (id) => new Promise((resolve, reject) => {
  single.query('select ? as `outer`', [id], (error) => { // outer
    if (error) return reject(error);
    single.execute('select ? as `inner`', [id], (problem, rows) => { // inner
      if (problem) return reject(problem);
      resolve(rows[0].inner);
    });
  });
});

const routes = {
  '/secrets': async () => {
    await pool.query('insert into safes set ?', { id: 2, recovery_codes: JSON.stringify(['WRIT-1111']), tags: JSON.stringify(['sent']), token_hash: Buffer.from('ab02', 'hex') });
    await pool.execute('update safes set config = ?, tags = ? where id = ?', [{ smtp: { password: 'WRIT-2222' } }, ['sent'], 2]);
    return (await pool.query('select id, recovery_codes, config, tags, token_hash, long_key as `long` from safes order by id'))[0][0];
  },
  ...Object.fromEntries(Object.entries(transactions).map(([name, texts]) => [`/transaction/${name.replaceAll(' ', '-')}`, () => run(texts)])),
  '/transaction/methods': () => on(async (connection) => {
    await connection.beginTransaction();
    await connection.execute(note(1));
    await connection.commit();
  }),
  '/transaction/reset': () => on(async (connection) => {
    await connection.beginTransaction();
    await connection.query(note(1));
    await connection.reset();
    await connection.query(note(2));
  }),
  '/transaction/deadlock': async () => {
    await on((one) => on(async (two) => {
      for (const each of [one, two]) await each.query('begin');
      await one.query("update notes set name = 'one' where id = 100");
      await two.query("update notes set name = 'two' where id = 101");
      const waiting = one.query("update notes set name = 'one' where id = 101").catch(() => {});
      await new Promise((resolve) => { setTimeout(resolve, 200); });
      await two.query("update notes set name = 'two' where id = 100").catch(() => {});
      await waiting;
      for (const each of [one, two]) await each.query("insert into notes values (rand() * 1e6 + 1000, 'after')");
      for (const each of [one, two]) await each.query('commit');
    }));
  },
  '/transaction/several': () => several.query("begin; insert into notes values (?, ?) on duplicate key update name = 'a;b'; commit; select ? as a; select 2 as b, 3 as c", [4, 'a;b', 'one']),
  '/transaction/several-failed': () => several.query("insert into notes values (?, 'x') on duplicate key update name = 'x'; begin; select ?, nope; commit", [5, 'one']).catch(() => {}),
  '/transaction/several-call': () => several.query("begin; insert into notes values (6, 'x') on duplicate key update name = 'x'; call two(); rollback"),
  '/databases': () => on(async (connection) => {
    const where = async () => (await connection.query('select database() as db, id from notes limit 1'))[0];
    await where();
    await connection.query('use other');
    await where();
    await connection.reset();
    await where();
    await connection.changeUser({ database: 'shop' });
    await where();
    await connection.query('select n.id, o.id as other from shop.notes n, `other`.notes o limit 1');
  }),
  '/values': async () => {
    const text = 'select ? as one';
    for (const value of [1, 1.5, true, null, 'a', 'x'.repeat(2_001), new Date(Date.UTC(2026, 11, 27, 9, 0, 0, 5)), 2n ** 60n, Buffer.from('a'), '2026-01-01 00:00:00+03:00']) {
      await pool.query(text, [value]);
      await pool.execute(text, [value]);
    }
  },
  '/expanded': async () => {
    await pool.query('select * from notes where id in (?) and name <> ?', [[1, 2, 3], '?']);
    await pool.query('select * from ?? where ?? = ? and "?" = \'?\' -- ?\n', ['notes', 'notes.id', 1]);
    await pool.query('update notes set ? where id = ?', [{ name: 'new', id: 7 }, 7]);
    await pool.query('insert into notes (id, name) values ? on duplicate key update name = values(name)', [[[7, 'a'], [8, mysql.raw('upper("b")')]]]);
    await pool.query({ sql: 'select * from notes where id = :id or name = :name or id = :id', values: { id: 1, name: 'a' }, namedPlaceholders: true });
    await pool.execute({ sql: 'select * from notes where id = :id or name = :name or id = :id', values: { id: 1, name: 'a' }, namedPlaceholders: true });
  },
  '/own-format': () => on((connection) => connection.query('select * from notes where id = {id}', { id: 5 }),
    { queryFormat(text, values) { return text.replace(/\{(\w+)\}/g, (_all, name) => this.escape(values[name])); } }),
  '/zone': () => on((connection) => connection.query('select ? as moment, moment as own from kinds', [new Date(Date.UTC(2026, 0, 1))]), { timezone: '+05:30' }),
  '/session-zone': async () => (await inUtc.query('select moment from kinds'))[0],
  '/kinds': async () => {
    await pool.query('select * from kinds');
    await pool.execute('select * from kinds');
  },
  '/counts': async () => {
    await pool.query("insert into counted (name) values ('a'), ('b')");
    for (const text of ["update counted set name = 'a' where id = 1", "update counted set name = 'a' where id = 99", "insert into counted (id, name) values (1, 'c') on duplicate key update name = 'c'",
      "insert into counted (id, name) values (1, 'c') on duplicate key update name = 'c'", "insert into counted (id, name) values (1, 'd'), (3, 'e') on duplicate key update name = values(name)",
      "replace into counted (id, name) values (1, 'f')", "insert ignore into counted (id, name) values (1, 'g'), (4, 'h')", 'delete from counted where id in (1, 99)', 'truncate table counted']) await pool.query(text);
  },
  '/origins': async () => {
    const texts = ['select id, name from notes', 'select n.id as no, upper(name) as big from notes n', 'select n.* from shop.notes as n join kinds on kinds.id = n.id', 'select id from (select name as id from notes) n',
      'with n as (select name as id from notes) select id from n', 'with notes as (select name as id from notes) select id from notes', 'select id from (select id from notes) notes', 'select id from merged', 'select id from grouped', 'select id from apart',
      'select a.id from apart a join notes on notes.id = 1', 'select max(id) as id from notes', 'select distinct name from notes', 'select id from notes union select id from kinds', 'select name, count(*) from notes group by name', 'call tell_names()',
      'select a.id, b.id as other from notes a left join notes b on b.id = a.id', 'select `n`.`id` from `notes` `n`', 'select x.id from notes x where exists (select 1 from merged x)'];
    for (const text of texts) await pool.query(text).catch(({ message }) => { throw new Error(`${text}: ${message}`); });
  },
  '/own-table': () => run(['create temporary table notes (id int, name varchar(9))', "insert into notes values (1, 'own')", 'select * from notes', 'select * from kinds']),
  '/many': async () => (await pool.query('with recursive n (n) as (select 1 union all select n + 1 from n where n < 900) select n from n'))[0].length,
  '/stream': async () => {
    let rows = 0;
    for await (const _ of core.query('with recursive n (n) as (select 1 union all select n + 1 from n where n < 900) select n from n').stream()) rows++; // stream
    return rows;
  },
  '/too-many': () => pool.query('insert into numbers values ?', [Array.from({ length: 33_000 }, (_, n) => [n, n])]),
  '/same-names': async () => {
    const text = "select 1 as id, 'a' as name, 2 as id";
    return [(await pool.query(text))[0], (await pool.query({ sql: text, rowsAsArray: true }))[0], (await pool.query({ sql: 'select n.id, k.id from notes n, kinds k limit 1', nestTables: true }))[0],
      (await pool.query({ sql: 'select n.id, k.id from notes n, kinds k limit 1', nestTables: '_' }))[0]];
  },
  '/nested': (id) => nested(id),
  '/promise': async (id) => (await pool.query('select ? as id', [id]))[0][0].id, // promise
  '/held': async (id) => {
    const connection = await pool.getConnection();
    try {
      return (await connection.execute('select ? as id', [id]))[0][0].id; // held
    } finally {
      connection.release();
    }
  },
  // The events of a query come from the socket, which belongs to the request that opened it.
  '/events': (id) => new Promise((resolve, reject) => {
    shared ??= mysql.createConnection(uri);
    shared.query('select ? as first', [id]).on('error', reject).on('end', () => { // first
      shared.query('select ? as second', [id], (error, rows) => (error ? reject(error) : resolve(rows[0].second))); // second
    });
  }),
  '/cluster': async (id) => (await cluster.promise?.().query('select ? as id', [id]) ?? await new Promise((resolve, reject) => {
    cluster.of('*', 'ORDER').query('select ? as id', [id], (error, rows) => (error ? reject(error) : resolve([rows]))); // cluster
  }))[0][0].id,
  '/cluster-retry': (id) => new Promise((resolve, reject) => {
    const retry = mysql.createPoolCluster({ canRetry: true, removeNodeErrorCount: 1 });
    retry.on('warn', () => {});
    retry.add('a', { uri: uri.replace(/:\d+\//, ':1/') });
    retry.add('b', { uri });
    retry.of('*', 'ORDER').query('select ? as id', [id], (error, rows) => { // retry
      retry.end();
      if (error) reject(error);
      else resolve(rows[0].id);
    });
  }),
  '/prepared': (id) => on(async (connection) => {
    const statement = await connection.prepare('select ? as id');
    const [rows] = await statement.execute([id]); // prepared
    return rows[0].id;
  }),
  // On a connection that another request has opened.
  '/after-callbacks': (id) => new Promise((resolve) => {
    single.getConnection((_error, one) => one.prepare('select 1', () => one.ping(() => one.query('select ? as id', [id], () => one.reset(() => one.query('select ? as id', [id], () => one.changeUser({}, () => { // called back
      one.query('select ? as id', [id], (_problem, rows) => { // called last
        one.release();
        resolve(rows[0].id);
      });
    })))))));
  }),
  // Without TLS `mysql2` sends no password for this user, and the server ends the connection at the next query.
  '/refused-user': () => on(async (connection) => [await connection.changeUser({ user: 'guarded', password: 'wrong' }).catch(({ code }) => code), await connection.query('select 1').catch(({ sqlState }) => sqlState)]),
  '/failing-value': async () => (await pool.query('select ? as value', [{ toSqlString() { throw new Error('not for you'); } }]).catch(({ message }) => message)),
};

http.createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://localhost');
  try {
    const answer = await routes[pathname](searchParams.get('id'));
    response.end(JSON.stringify(answer ?? null));
  } catch (error) {
    response.writeHead(500).end(String(error?.stack));
  }
}).listen(Number(process.env.PORT), 'localhost');
