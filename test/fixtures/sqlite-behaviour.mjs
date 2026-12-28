// Uses `better-sqlite3` in every way apps do and prints all they can see of it. The test compares a run with the tool to one without.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

const folder = mkdtempSync(path.join(os.tmpdir(), 'but-why-sqlite-'));
const seen = {}, logged = [];

const shown = (value) => JSON.parse(JSON.stringify(value === undefined ? 'undefined' : value, (_key, one) => (typeof one === 'bigint' ? `${one}n` : one === undefined ? 'undefined' : one)));
const shownError = (error) => ({ own: Object.getOwnPropertyNames(error), type: error.constructor.name, name: error.name, message: error.message, code: error.code,
  stack: error.stack.replaceAll(folder, 'folder').replace(/^.*[\\/]dist[\\/]preload[\\/].*$/gm, '    at the tool') });
/** What a step gives, or how it fails. */
const note = (name, step) => {
  try {
    seen[name] = shown(step());
  } catch (error) {
    seen[name] = shownError(error);
  }
};

class Mine extends Database {
  prepare(sql) {
    return super.prepare(`${sql} -- mine`);
  }
}

for (const [kind, db] of [['file', new Database(path.join(folder, 'a.db'))], ['memory', new Database(':memory:')], ['logged', new Database(':memory:', { verbose: (sql) => logged.push(sql) })],
  ['extended', new Mine(path.join(folder, 'b.db'))]]) {
  const say = (name, step) => note(`${kind}: ${name}`, step);
  say('exec', () => db.exec("create table t (id integer primary key, name text unique, n int); insert into t values (1, 'a', 10); insert into t values (2, 'b', 20)") === db);
  const insert = db.prepare('insert into t (name, n) values (?, ?)'), one = db.prepare('select * from t where id = ?'), open = one.iterate(1);
  say('own properties', () => [db, insert, one, Object.getPrototypeOf(one)].map((object) => [Object.getOwnPropertyNames(object), Object.getOwnPropertySymbols(object).length, Object.keys(object)]));
  say('methods', () => [Object.getPrototypeOf(one), Object.getPrototypeOf(db), Object.getPrototypeOf(open)].map((object) =>
    Object.entries(Object.getOwnPropertyDescriptors(object)).map(([name, { value, writable, enumerable, configurable }]) => [name, value?.name, value?.length, writable, enumerable, configurable, 'prototype' in Object(value)])));
  say('methods without their object', () => [[insert, 'run'], [one, 'get'], [one, 'iterate'], [one, 'pluck'], [open, 'next']].map(([object, name]) => {
    const { [name]: method } = object;
    try {
      return method();
    } catch (error) {
      return shownError(error);
    }
  }));
  say('locked by that iterator', () => insert.run('no', 1));
  say('not closed by then', () => db.close());
  open.return();
  say('closed', () => db.close() === db);
}
for (const file of ['c.db', ':memory:']) {
  const db = new Database(file === ':memory:' ? file : path.join(folder, file)), say = (name, step) => note(`${file}: ${name}`, step);
  db.exec('create table t (id integer primary key, name text unique, n int); create table other (t_id int references t (id) deferrable initially deferred, name text)');
  db.pragma('foreign_keys = on');
  const insert = db.prepare('insert into t (name, n) values (?, ?)'), one = db.prepare('select * from t where id = ?'), all = db.prepare('select t.*, o.name, 1 as x, n + 1 from t left join other o on o.t_id = t.id');

  say('statement', () => [insert, one].map((statement) => [statement.source, statement.reader, statement.readonly, statement.busy, statement.database === db, statement.constructor.name, String(statement)]));
  say('columns', () => all.columns());
  say('run', () => insert.run('a', 1));
  say('run with an array', () => insert.run(['b', 2]));
  say('run with null', () => insert.run(null, undefined));
  say('run with names', () => db.prepare('insert into t (name, n) values (@name, :n)').run({ name: 'c', n: 3, more: 4 }));
  say('run with names and places', () => db.prepare('insert into t (name, n) values (?, $n)').run('d', { n: 4 }));
  say('run with bigint', () => insert.run('e', 2n ** 62n));
  say('run with a buffer', () => insert.run(Buffer.from('ab'), 0.1));
  say('get', () => one.get(1));
  say('get nothing', () => one.get(99));
  say('all', () => all.all());
  say('modes', () => [all.pluck().all(), all.pluck(false).get(), all.expand().get(), all.raw().get(), all.raw(false).get(), all.safeIntegers().get(), all.expand().safeIntegers(false).get()]);
  say('chaining', () => [all.pluck() === all, one.bind(2) === one, one.get(), one.raw().get()]);
  say('bound twice', () => one.bind(1));
  say('bound and given', () => one.get(1));
  say('iterate', () => {
    const iterator = db.prepare('select id from t').iterate();
    return [Object.keys(iterator), iterator[Symbol.iterator]() === iterator, iterator.next(), [...iterator], iterator.next(), iterator.return()];
  });
  say('iterate and stop', () => {
    const names = [];
    for (const row of db.prepare('select * from t').iterate()) {
      names.push(row.name, one.get());
      if (names.length > 3) break;
    }
    return [names, insert.run('after it', 5)];
  });
  say('busy', () => {
    const iterator = db.prepare('select * from t').iterate();
    iterator.next();
    try {
      insert.run('busy', 1);
    } finally {
      iterator.return();
    }
  });
  say('the same key', () => insert.run('a', 1));
  say('no such table', () => db.prepare('select * from nope'));
  say('bad text', () => db.exec('selct 1'));
  say('not a text', () => db.prepare(5));
  say('several in prepare', () => db.prepare('select 1; select 2'));
  say('too few', () => insert.run('x'));
  say('too many', () => insert.run('x', 1, 2));
  say('no such name', () => db.prepare('select @a').get({ b: 1 }));
  say('a date', () => insert.run('x', new Date(0)));
  say('all of a write', () => insert.all('x', 1));
  say('returning', () => [db.prepare("insert into t (name) values ('r1'), ('r2') returning *").all(), db.prepare("insert into t (name) values ('r3') returning id").get(),
    db.prepare("update t set n = 7 where name like 'r%' returning id, n").get(), db.prepare("delete from t where name like 'r%' returning name").pluck().all()]);
  say('a function that throws', () => {
    db.function('fails', () => { throw new RangeError('of the app'); });
    return db.prepare('select fails()').get();
  });
  say('a function that asks', () => {
    db.function('asks', () => insert.run('inside', 1));
    return db.prepare('select asks()').get();
  });
  say('an aggregate', () => {
    db.aggregate('longest', { start: '', step: (longest, next) => (String(next).length > longest.length ? String(next) : longest) });
    return db.prepare('select longest(name) as name from t').get();
  });
  const count = db.prepare('select count(*) from t').pluck();
  const add = db.transaction((names, fail) => {
    for (const name of names) insert.run(name, db.inTransaction ? 1 : 0);
    if (fail) throw new Error('the app says no');
    return count.get();
  });
  for (const how of ['default', 'deferred', 'immediate', 'exclusive']) say(`transaction, ${how}`, () => [add[how]([`${how} 1`, `${how} 2`]), db.inTransaction]);
  say('transaction, failed', () => add(['f1'], true));
  say('transaction, the same key', () => add(['a']));
  say('transaction inside', () => db.transaction(() => {
    add(['i1']);
    try {
      add(['i2'], true);
    } catch { /* taken back */ }
    return [db.inTransaction, count.get()];
  })());
  say('transaction with a promise', () => db.transaction(async () => 1)());
  say('by hand', () => {
    db.exec('BEGIN');
    insert.run('h1', 1);
    db.prepare('savepoint A').run();
    insert.run('h2', 1);
    db.exec('rollback to a; release a');
    const inside = db.inTransaction;
    db.prepare('COMMIT').run();
    return [inside, db.inTransaction, count.get()];
  });
  say('a key that is missing at the end', () => db.transaction(() => db.prepare("insert into other values (999, 'x')").run())());
  say('after it', () => [db.inTransaction, count.get()]);
  say('pragma', () => [db.pragma('table_info(t)'), db.pragma('user_version', { simple: true }), db.pragma('user_version = 3')]);
  say('explain', () => typeof db.explain?.('select 1'));
  say('serialize', () => db.serialize().length > 0);
  say('a statement after a change of its table', () => [db.exec('alter table t add column more text') === db, db.prepare('select * from t').get()]);
  say('default', () => [db.defaultSafeIntegers() === db, db.prepare('select id from t').get(), db.unsafeMode() === db]);
  say('close', () => [db.close() === db, db.open]);
  say('closed', () => insert.run('x', 1));
  say('closed, prepare', () => db.prepare('select 1'));
}
seen.logged = logged;

const client = new Database(path.join(folder, 'd.db')), db = drizzle(client);
const things = sqliteTable('things', { id: integer().primaryKey(), name: text().notNull().unique(), done: integer({ mode: 'boolean' }), at: integer({ mode: 'timestamp' }) });
client.exec('create table things (id integer primary key, name text not null unique, done integer, at integer)');
const noteAsync = async (name, step) => {
  try {
    seen[name] = shown(await step());
  } catch (error) {
    seen[name] = { ...shownError(error), cause: error.cause && shownError(error.cause) };
  }
};
await noteAsync('drizzle: insert', () => db.insert(things).values({ name: 'a', done: true, at: new Date(1e12) }));
await noteAsync('drizzle: returning', () => db.insert(things).values([{ name: 'b' }, { name: 'c' }]).returning());
await noteAsync('drizzle: returning, one', async () => db.insert(things).values({ name: 'd' }).returning().get());
await noteAsync('drizzle: the same name', () => db.insert(things).values({ name: 'a' }));
await noteAsync('drizzle: the same name, at once', async () => db.insert(things).values({ name: 'a' }).run());
await noteAsync('drizzle: select', () => db.select().from(things).where(eq(things.id, 1)));
await noteAsync('drizzle: all, get, values, run', async () => [db.select().from(things).all(), db.select({ id: things.id }).from(things).get(), db.select().from(things).values(), db.update(things).set({ done: false }).run()]);
await noteAsync('drizzle: transaction', async () => db.transaction((tx) => {
  tx.insert(things).values({ name: 'e' }).run();
  try {
    tx.transaction((inner) => {
      inner.insert(things).values({ name: 'f' }).run();
      inner.rollback();
    });
  } catch { /* taken back */ }
  return tx.select().from(things).all().length;
}));
await noteAsync('drizzle: prepared', async () => {
  const prepared = db.select().from(things).where(eq(things.name, 'a')).prepare();
  return [prepared.all(), await prepared.execute(), prepared.get()];
});
client.close();
rmSync(folder, { recursive: true, maxRetries: 5 });
console.log(JSON.stringify(seen));
