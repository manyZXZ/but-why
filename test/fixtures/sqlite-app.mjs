// A server with one path for each thing that `sqlite.test.mjs` looks at. "// <name>" marks the line of a query.
import http from 'node:http';
import { setTimeout } from 'node:timers/promises';
import Database from 'better-sqlite3';

const db = new Database(process.env.DATABASE_FILE), memory = new Database(':memory:');
db.pragma('journal_mode = WAL');
db.exec(`create table if not exists notes (id integer primary key, name text unique, n int);
  create table if not exists parts (id integer primary key, note_id int references notes (id) deferrable initially deferred);
  create view if not exists named as select id, name as title from notes`);
memory.exec("create table things (id integer primary key, name text); insert into things values (1, 'here')");
db.pragma('foreign_keys = on');

const insert = db.prepare('insert into notes (name, n) values (?, ?)'), one = db.prepare('select id, name, n from notes where id = ?');
const save = (name, n) => insert.run(name, n); // save
const lazy = new Proxy({}, { get: (_target, name) => db[name] });          // opened at its first use, in many apps
const failed = (step) => {
  try {
    step();
    return 'no error';
  } catch ({ code, message }) {
    return code ?? message;
  }
};
let count = 0;
const fresh = () => `note ${++count}`;

const paths = {
  '/ways': () => {
    const id = save('ways', 1).lastInsertRowid;
    one.get(id); // get
    db.prepare('select n, name from notes where name = @name or name = $other').all({ name: 'ways', more: 1, other: 'x' }); // all
    db.prepare('select name from notes where id in (?, ?) and n = :n').get([id, 99], { n: 1 }); // mixed
    for (const _row of db.prepare('select id from notes where name = ?').iterate('ways')); // iterate
    db.prepare('select id as id, name as id from notes where id = ?').get(id); // twice
    db.prepare('select name from notes where id = ?').pluck().get(id); // pluck
    db.prepare('select n.id, n.name, n.n + 1 as id from notes n where id = ?').raw().get(id); // raw
    db.prepare('select n.id, 1 as id, p.id from notes n left join parts p on p.note_id = n.id where n.id = ?').expand().get(id); // expand
    db.prepare('select title from named where id = ?').bind(id).get(); // view
    db.prepare("select 9007199254740993 as big, x'00' as bytes, null as none, 1.5 as real").safeIntegers().get(); // values
    db.exec('update notes set n = 2 where id = 1; select 1'); // exec
    db.pragma('user_version'); // pragma
    memory.prepare('select * from things').get(); // memory
  },
  '/counts': () => {
    const a = fresh(), b = fresh(), c = fresh();
    save(a, 1);
    db.prepare('insert into notes (name) values (?), (?)').run(b, c);
    db.prepare('insert into notes (name) values (?) on conflict (name) do update set n = 5').run(a);
    db.prepare('update notes set n = 3 where name in (?, ?)').run(a, b);
    db.prepare('update notes set n = 3 where id = 0').run();
    db.prepare('insert into notes (name) values (?) returning id').get(fresh());
    db.prepare('update notes set n = 4 where id = 0 returning id').get();
    db.prepare('update notes set n = 4 where name in (?, ?) returning id').all(a, b);
    db.prepare('delete from notes where name in (?, ?)').run(a, b);
    db.prepare('insert into notes (name) values (?)').safeIntegers().run(fresh());
  },
  '/errors': () => [
    failed(() => save('ways', 1)),
    failed(() => db.prepare('insert into nothing values (?)')),
    failed(() => db.exec("insert into notes (name) values ('kept'); insert into notes (name) values ('kept')")),
    failed(() => db.exec('insert into nothing values (1)')),
    failed(() => insert.run('too few')),
  ],
  '/transactions': () => {
    db.transaction(() => save(fresh(), 1))();
    db.transaction(() => save(fresh(), 1)).immediate();
    failed(() => db.transaction(() => { save(fresh(), 1); throw new Error('no'); })());
    db.transaction(() => {
      save(fresh(), 1);
      failed(() => db.transaction(() => { save(fresh(), 1); throw new Error('no'); })());
      db.transaction(() => save(fresh(), 1))();
    })();
  },
  '/by-hand': () => {
    db.exec('BEGIN');
    save(fresh(), 1);
    db.exec('savepoint "My Point"');
    db.prepare('release `my point`').run();
    db.prepare('END').run();
    db.exec('begin; update notes set n = 1 where id = 1; commit; begin');
    db.exec('rollback');
    db.prepare('savepoint first').run();
    save(fresh(), 1);
    db.prepare('release first').run();
  },
  '/taken-back': () => {
    // At its COMMIT: SQLite refuses it and keeps the transaction. Then one that it ends by itself.
    db.exec('begin');
    db.prepare('insert into parts (note_id) values (999999)').run();
    const refused = failed(() => db.exec('commit'));
    const isOpen = db.inTransaction;
    db.exec('rollback; begin');
    save(fresh(), 1);
    const ended = failed(() => db.prepare("insert or rollback into notes (name) values ('ways')").run());
    return [refused, isOpen, ended, db.inTransaction];
  },
  '/closed': () => {
    const own = new Database(process.env.DATABASE_FILE);
    own.exec('begin');
    own.prepare('update notes set n = 9 where id = 1').run();
    own.close();
  },
  '/many': () => {
    const text = 'with recursive all_of (n) as (select 1 union all select n + 1 from all_of where n < 10000) select n, ? as text from all_of';
    let read = 0;
    for (const _row of db.prepare(text).iterate('x')) read++;
    return [db.prepare(text).all('y'.repeat(2_001)).length, read];
  },
  '/secrets': () => {
    db.exec('create table safes (id integer primary key, recovery_codes text, token_hash blob, data blob, private_key text)');
    db.prepare('insert into safes values (1, ?, ?, ?, null)').run('["K7P2-1111"]', Buffer.from('ab01', 'hex'), Buffer.from('some data'));
    db.prepare('update safes set private_key = :key, token_hash = :hash').run({ key: 'k'.repeat(5_000), hash: Buffer.from('ab02', 'hex') });
    return [db.prepare('select id, token_hash, data from safes').all().length, [...db.prepare('select id, private_key from safes').iterate()].length];
  },
  '/changed': () => {
    const all = db.prepare('select * from parts');
    db.prepare('insert into parts (id) values (null)').run();
    all.get();
    db.exec("alter table parts add column more text default 'm'");
    all.get(); // more
  },
  '/lazy': () => lazy.prepare('select name from notes where id = 1').get(), // lazy
  '/slow': async (id) => {
    one.get(1); // before
    await setTimeout(Number(id) % 7);
    save(`slow ${id}`, 1);
    await null;
    return db.prepare('select n, name from notes where name = ?').get(`slow ${id}`).name; // after
  },
};

http.createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://localhost');
  try {
    if (!paths[pathname]) return response.writeHead(404).end();
    response.end(JSON.stringify(await paths[pathname](searchParams.get('id')) ?? null));
  } catch (error) {
    response.writeHead(500).end(error.stack);
  }
}).listen(Number(process.env.PORT), 'localhost');
