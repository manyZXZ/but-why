// Uses `mysql2` in every way apps do and prints all they can see of it. The test compares a run with the tool to one without.
// It needs an empty table: things (id int primary key, name varchar(40)). MYSQL2: another version of the library.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';

const library = process.env.MYSQL2 ?? 'mysql2', require = createRequire(import.meta.url);
const mysql = require(library), promise = require(`${library}/promise`);
const uri = process.env.MYSQL_URL;
const seen = { rowsAfter: {}, unhandled: [] };
process.on('unhandledRejection', (error) => seen.unhandled.push(error.message));

const context = new AsyncLocalStorage();
context.run('start', () => {});

const pool = promise.createPool({ uri, connectionLimit: 3 }), core = pool.pool;
const connection = await promise.createConnection({ uri, multipleStatements: true }), plain = connection.connection;
const INSERT = 'insert into things values (?, ?)';

const typeOf = (value) => value?.constructor?.name;
const shown = (value) => (Array.isArray(value) ? value.map(shown) : typeOf(value) === 'ResultSetHeader' ? { ...value, type: 'ResultSetHeader' } : typeOf(value) === 'ColumnDefinition' ? value.name : value);
const shownError = (error) => ({ ...error, type: error.constructor.name, message: error.message, stack: error.stack });
const failed = (work) => work.then(() => 'no error', shownError);
/** The app's own places in a stack. Where the app is called back, and where the library throws at once, a line of the tool stands between them. */
const ownPlaces = ({ stack }) => stack.match(/mysql-behaviour\.mjs:\d+:\d+/g);

const withCallback = (run) => new Promise((resolve) => {
  let returned;                                              // older versions call back at once when there is no pool
  returned = run(function callback(...given) {
    const [error, rows, fields] = given;
    resolve({ returned: typeOf(returned), self: typeOf(this), given: given.length, error: error ? shownError(error) : String(error), rows: shown(rows), fields: shown(fields),
      made: ownPlaces(new Error('made in here')) });
  });
});
const withEvents = (run) => new Promise((resolve) => {
  const events = [], command = run(), keys = Object.keys(command).sort();
  for (const name of ['fields', 'result', 'error']) command.on(name, (...given) => events.push([name, ...given.map((one) => (one instanceof Error ? shownError(one) : shown(one)))]));
  command.on('end', () => resolve({ type: typeOf(command), keys, events }));
});

let id = 0;
/** A way to insert one row: shows what comes back, and how many rows there are after it. */
async function insert(name, run) {
  seen[name] = await run([++id, name]);
  seen.rowsAfter[name] = (await pool.query('select count(*) as n from things'))[0][0].n;
}

for (const how of ['query', 'execute']) {
  await insert(`${how}, promise`, async (values) => shown(await pool[how](INSERT, values)));
  await insert(`${how}, promise of a connection`, async (values) => shown(await connection[how](INSERT, values)));
  await insert(`${how}, callback`, (values) => withCallback((callback) => core[how](INSERT, values, callback)));
  await insert(`${how}, callback of a connection`, (values) => withCallback((callback) => plain[how](INSERT, values, callback)));
  await insert(`${how}, callback without values`, ([number]) => withCallback((callback) => core[how](`insert into things values (${number}, null)`, callback)));
  await insert(`${how}, object`, async (values) => shown(await pool[how]({ sql: INSERT, values })));
  await insert(`${how}, object and values`, async (values) => shown(await connection[how](Object.freeze({ sql: INSERT }), values)));
  await insert(`${how}, object with a callback`, (values) => withCallback((callback) => plain[how](Object.freeze({ sql: INSERT, values }), callback)));
  await insert(`${how}, names`, async ([number, name]) => shown(await connection[how]({ sql: 'insert into things (name, id) values (:name, :id)', values: { id: number, name }, namedPlaceholders: true })));
  await insert(`${how}, events`, (values) => withEvents(() => plain[how](INSERT, values)));
  await insert(`${how}, the same key again`, () => failed(pool[how](INSERT, [1, 'b'])));
  await insert(`${how}, the same key again, callback`, () => withCallback((callback) => core[how](INSERT, [1, 'b'], callback)));
  await insert(`${how}, the same key again, events`, () => withEvents(() => plain[how](INSERT, [1, 'b'])));
  await insert(`${how}, no such table`, () => failed(connection[how]('select * from nothing')));
  await insert(`${how}, a mistake`, () => withCallback((callback) => core[how]('selec 1', callback)));
  const select = 'select * from things where id < ? order by id';
  await insert(`${how}, rows`, async () => shown(await pool[how](select, [4])));
  await insert(`${how}, rows as arrays`, async () => shown(await pool[how]({ sql: select, rowsAsArray: true }, [4])));
  await insert(`${how}, rows in tables`, async () => shown(await connection[how]({ sql: select, nestTables: true }, [4])));
  await insert(`${how}, rows as events`, () => withEvents(() => plain[how](select, [4])));
  await insert(`${how}, no rows`, () => withEvents(() => plain[how](select, [0])));
  await insert(`${how}, a stream`, async () => {
    const rows = [];
    for await (const row of core[how === 'query' ? how : 'query'](select, [4]).stream({ highWaterMark: 1 })) rows.push(row);
    return rows;
  });
  seen[`${how}, wrong calls`] = [[null], [INSERT, how === 'query' ? 5 : { id: 1 }], [INSERT, [undefined, 1]]].map((args) => {
    try {
      return typeOf(plain[how](...args, () => {}));
    } catch (error) {
      return [error.constructor.name, error.message, ownPlaces(error)];
    }
  });
  await plain.promise().query('select 1');
}

const taken = { toString: () => 'mine' }, given = Object.freeze({ id: 900, name: 'an object' });
await insert('expanded', async () => [shown(await pool.query('insert into things set ?', given)), shown(await pool.query('insert into things (??) values ?', [['id', 'name'], [[901, 'a'], [902, mysql.raw('upper("b")')]]])),
  shown(await pool.query('select ?? from things where id in (?)', ['name', [900, 901, 902]])), given, String(taken)]);
await insert('several statements', async ([number]) => shown(await connection.query(`insert into things values (${number}, 'a'); select 1 as a, 2 as a; select 3 as b`)));
await insert('several statements as events', ([number]) => withEvents(() => plain.query(`insert into things values (${number}, 'a'); select 1 as a, 2 as a; select 3 as b`)));
await insert('several statements, one fails', async ([number]) => failed(connection.query(`insert into things values (${number}, 'a'); select nope; select 3 as b`)));
await insert('prepared by the app', async (values) => {
  const statement = await connection.prepare(INSERT);
  const results = [shown(await statement.execute(values)), await failed(statement.execute(values))];
  await statement.close();
  return results;
});
await insert('a statement with a callback', (values) => new Promise((resolve) => {
  plain.prepare(INSERT, (_error, statement) => withCallback((callback) => statement.execute(values, callback)).then(resolve));
}));

await insert('transaction', async (values) => {
  await connection.beginTransaction();
  await connection.query(INSERT, values);
  const outside = (await pool.query('select count(*) as n from things'))[0][0].n;
  return { outside, end: shown(await connection.commit()) };
});
await insert('transaction taken back', async (values) => {
  await connection.beginTransaction();
  await connection.query(INSERT, values);
  return shown(await connection.rollback());
});

const cluster = mysql.createPoolCluster();
cluster.add('one', { uri });
cluster.add('two', { uri });
await insert('cluster', (values) => withCallback((callback) => cluster.of('*').query(INSERT, values, callback)));
await insert('cluster, a connection', (values) => withCallback((callback) => cluster.getConnection('one', (_error, one) => one.query(INSERT, values, (...answer) => {
  one.release();
  callback(...answer);
}))));
// The error is made at once, so lines of the tool stand between the first places of the app and the others, and a stack keeps only ten lines.
await insert('cluster, nobody', async () => {
  const { error, made, ...rest } = await withCallback((callback) => cluster.of('three').query('select 1', callback));
  return { ...rest, error: [error.code, error.message, ownPlaces(error)[0]], made: made[0] };
});

const [rows] = await pool.query(`with recursive n (n) as (select 1 union all select n + 1 from n where n < 900) select n, concat('row ', n) as name from n`);
seen['900 rows'] = [rows.length, rows[0], rows[899]];

const nowhere = promise.createPool({ uri: uri.replace(/[^/]*$/, 'nowhere') });
seen['no such database'] = await failed(nowhere.getConnection());
seen['no such database, query'] = await failed(nowhere.query('select 1'));
seen['no such database, callback'] = await withCallback((callback) => nowhere.pool.query('select 1', callback));

// Nobody handles these two. The queries behind them end later on the same connection.
connection.query('select nobody_handles_this');
await connection.query('select 1').catch(() => {});
const [waiting] = [pool.query('select nor_this')];
await new Promise((resolve) => { process.once('unhandledRejection', resolve); });
seen['not handled'] = [waiting instanceof Promise, waiting.constructor.name];

// A pool with one connection: in which context the app's callbacks run is for the library to say.
const single = mysql.createPool({ uri, connectionLimit: 1 });
seen.contexts = await new Promise((resolve) => {
  const contexts = [];
  const note = (name) => contexts.push([name, context.getStore() ?? null, ownPlaces(new Error('made in here'))]);
  context.run('first', () => single.getConnection((_error, holder) => {
    note('connection');
    context.run('second', () => single.query('select 1', () => {
      note('query that waited');
      context.run('third', () => single.query('select 2', () => {
        note('query inside');
        resolve(contexts);
      }));
    }));
    holder.query('select 3', () => {
      note('query of the connection');
      context.run('fourth', () => holder.release());
    });
  }));
});

// An error that nobody listens to ends the app, as it does without the tool. Here it is caught at the last moment.
seen['an error without a listener'] = await new Promise((resolve) => {
  const alone = mysql.createConnection({ uri });
  process.once('uncaughtException', (error) => {
    alone.destroy();                                         // the library is stuck in the middle of the query
    resolve(shownError(error));
  });
  alone.query('select nobody_listens');
});

await connection.end();
cluster.end();
for (const each of [pool, nowhere, single.promise()]) await each.end();
process.stdout.write(JSON.stringify(seen));
