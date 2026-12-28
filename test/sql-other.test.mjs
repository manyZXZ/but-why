import test from 'node:test';
import assert from 'node:assert/strict';
import { and, eq, sql } from 'drizzle-orm';
import * as my from 'drizzle-orm/mysql-core';
import { drizzle as mysqlDrizzle } from 'drizzle-orm/mysql-proxy';
import * as lite from 'drizzle-orm/sqlite-core';
import { drizzle as sqliteDrizzle } from 'drizzle-orm/sqlite-proxy';
import { readOther } from '../dist/collector/sql-other.js';

const refText = ({ schema, table }) => `${schema ? `${schema}.` : ''}${table}`;
const columnText = ({ schema, name, column }) => [schema, name, column].filter(Boolean).join('.');
function termText(term) {
  if (typeof term === 'string') return term === 'computed' ? '…' : term;
  if ('added' in term) return term.added < 0 ? `${term.added}` : `+${term.added}`;
  return 'excluded' in term ? `new.${term.excluded}${term.orKept ? '?' : ''}` : [JSON.stringify(term.value) ?? 'unknown', ...term.casts].join('::');
}
/** A statement in short. The tables that a result can show stand behind `from`, a name that is not the one of its table as `users u`. */
function short(statement) {
  const { verb, target, columns, lists, sets, conflict, asked, equalities, sources, tables, only, ifMissing, hasOwnNumber } = statement;
  const names = [...tables].map(([name, ref]) => (ref.table.toLowerCase() === name ? refText(ref) : `${refText(ref)} ${name}`));
  return [verb, target !== undefined && (target ? refText(target) : '?'), columns && `(${columns})`, lists && lists.map((list) => `[${list.map(termText).join(', ')}]`).join(' '), sets?.length && `set ${sets.map(({ column, term }) => `${column} ${termText(term)}`).join(', ')}`,
    conflict && `conflict(${conflict.on})${conflict.update ? ' update' : ''}${conflict.replaces ? ' replaces' : ''}`, verb === 'select' && `from ${sources.map((ref) => refText(ref) + (ref.mixed ? ' mixed' : '') + (ref.written ? ' written' : ''))}`,
    verb !== 'other' && names.join() !== (target ? [target] : sources).map(refText).join() && `names ${names.join() || 'none'}`, equalities.length && `where ${equalities.map((one) => `${columnText(one)} = ${termText(one.given)}`).join(', ')}`,
    asked?.length && asked.some(({ is }) => !is) && `not ${asked.filter(({ is }) => !is).map((one) => `${columnText(one)} = ${termText(one.given)}`).join(', ')}`,
    !only && names.length === 1 && 'only ?', ifMissing && 'if missing', hasOwnNumber && 'own number'].filter(Boolean).join(' ');
}
function told(dialect, text, params = [], names) {
  const query = readOther(text, params, dialect, names);
  return query && [...query.inWith.map((write) => `with ${short(write)}`), ...query.statements.map(short)].join('; ');
}

/** A line: the text, what the reader makes of it, the parameters and their names. */
function check(dialect, title, lines) {
  test(`${dialect}: ${title}`, () => {
    for (const [text, expected, params, names] of lines) assert.equal(told(dialect, text, params, names), expected, text);
  });
}
const both = (title, lines) => ['mysql', 'sqlite'].forEach((dialect) => check(dialect, title, lines));

both('the topmost ANDs of WHERE', [
  ['select * from users where id = 1', 'select from users where id = 1'],
  ['select * from users where (id = ? and (name = ?)) and coins > 3', 'select from users where id = 1, name = "a"', [1, 'a']],
  ['select * from users where id = 1 or name = ?', 'select from users', ['a']],
  ['select * from users where (id = 1 or name = ?) and coins = 5', 'select from users where coins = 5', ['a']],
  ['select * from users where not id = 1 and not (id = 2)', 'select from users'],
  ['select * from users where coins between 1 and 5 and id = 2', 'select from users where id = 2'],
  ['select * from users where coins between id = 3 and 5', 'select from users'],
  ['select * from users where case when id = 1 and name = 2 then 1 end and coins = 3', 'select from users where coins = 3'],
  ['select * from users where id in (?) and name in (?, ?)', 'select from users where id = 1', [1, 'a', 'b']],
  ['select * from users where id not in (1) and name is not null and coins <> 3', 'select from users'],
  ['select * from users where id = 1 = 0', 'select from users'],
  ['select * from users where id = 1 is null', 'select from users'],
  ['select * from users where id = 1 + 1 and coins = -5 and name = lower(?)', 'select from users where coins = -5', ['a']],
  ['select * from users where lower(id) = 1 and (id) = 2 and 3 = coins', 'select from users where id = 2, coins = 3'],
  ['select * from users where (team, id) = (?, ?)', 'select from users where team = 1, id = 2', [1, 2]],
  ['select * from users where (team, id) in ((?, ?))', 'select from users where team = 1, id = 2', [1, 2]],
  ['select * from users where exists (select 1 from items where id = 5) and id = (select max(id) from items)', 'select from users'],
  ['select * from users where id = 1 group by id having name = 2 order by coins = 3 limit 1', 'select from users where id = 1'],
  ['select * from users u join items as i on i.user_id = u.id and i.id = 7 where u.id = 1', 'select from users,items names users u,items i where u.id = 1'],
  ['select * from users, main.items where users.id = 1', 'select from users,main.items where users.id = 1'],
]);

both('what the result can hold', [
  ['select * from (select * from users where id = 1) s where s.id = 2', 'select from users names none where s.id = 2'],
  ['select * from users union all select * from items', 'select from users mixed,items mixed names none'],
  ['with w as (select * from users) select * from w', 'select from users names none'],
  ['with recursive w as (select id from users where id = 1 union all select u.id from users u join w on w.id = u.boss) select * from w', 'select from users mixed,users mixed names none'],
  ['select (select name from items where id = 3) from users where id = 1', 'select from users,items names users where id = 1'],
  ['select 1', 'select from '],
]);

both('INSERT', [
  ['insert into items (id, name) values (?, ?), (3, null)', 'insert items (id,name) [1, "Mug"] [3, null]', [1, 'Mug']],
  ['insert into items values (1, lower(?), 2 + 3, true)', 'insert items [1, …, …, 1]', ['a']],
  ['INSERT INTO `main`.`items` (`id`) VALUES (?);', 'insert main.items (id) [1]', [1]],
  ['insert into items (id, name) select id, ? from users where id = 1', 'insert items (id,name)', ['a']],
  ['insert into items (id) values ((select max(id) + 1 from items))', 'insert items (id) […]'],
  ['replace into items (id) values (1)', 'insert items (id) [1] conflict() replaces'],
]);

both('UPDATE and DELETE', [
  ['update items set n = n + ?, m = m - 1, o = coalesce(?, o), p = ifnull(?, p), q = r, s = 5 / 2 where id = ?', 'update items set n +2, m -1, o kept, p "x", q …, s … where id = 7', [2, null, 'x', 7]],
  ['update items set a = 1 + a, b = 5 - b, c = a + 1, d = -d, f = (?)', 'update items set a +1, b …, c …, d …, f 5', [5]],
  ['update items set a = case when id = 1 then 2 else a end, b = (select 1), c = b = 3', 'update items set a …, b …, c …'],
  ['update items set done = ? where id = ? and done <> ? and n != 3 and name is not null', 'update items set done 1 where id = 2 not done = 1, n = 3, name = null', [1, 2, 1]],
  ['delete from items', 'delete items'],
  ['delete from items where id = 5 and name is null', 'delete items where id = 5'],
]);

both('what is no read and no write', ['begin', 'COMMIT;', 'rollback', 'savepoint a', 'release savepoint a', 'create table t (id int, name text default \'insert into x\')', 'alter table t add column n int', 'drop table if exists t', 'create index i on t (n)', '', ' ; ;',
  '-- only a comment'].map((text) => [text, '']));

both('null for what it does not understand', ['select * from users where (id = 1', 'select * from users where id = 1)', "select 'abc", 'select `abc', 'update items set n = 1 whre id = 1', 'update items n = 1', 'insert items', 'insert into items (id) values 1',
  'delete items where', 'frobnicate items', 'update items set (n = 1', 'merge into items using x on 1 when matched then delete',
  'update items set n = 1 where id = 1 id = 2', 'insert into items (id) values (1) on something else'].map((text) => [text, null]));

check('mysql', 'its own signs', [
  ["select * from users where name = 'it\\'s' and id = \"a\\\"b\"", 'select from users where name = "it\'s", id = "a\\"b"'],
  ["select * from users where name = 'a''b' and note = \"a\"\"b\"", 'select from users where name = "a\'b", note = "a\\"b"'],
  ["select * from users where name = 'a' 'b'", 'select from users where name = "ab"'],
  ["select * from users where name = '\\n\\%\\\\'", 'select from users where name = "\\n\\\\%\\\\"'],
  ['select * from users where id = 1 # or 1 = 1\n and n = 2', 'select from users where id = 1, n = 2'],
  ['select * from users where id = 1 -- or 1\n and n = 2', 'select from users where id = 1, n = 2'],
  ['select * from users where n = 5--1', 'select from users'],
  ['select /*! straight_join */ * from users /*+ NO_INDEX */ where id = 1 /*!40000 and n = 2 */', 'select from users where id = 1, n = 2'],
  ['select * from users where id = 1 /*!99999 or 1 */', null],
  ['select * from users where id = 1 && n = 2', 'select from users where id = 1, n = 2'],
  ['select * from users where id = 1 || n = 2', 'select from users'],
  ['select * from users where id = 1 xor n = 2', 'select from users'],
  ['select * from users where id <=> ? and n <=> null', 'select from users where id = 1, n = null', [1]],
  ['select * from users where ! id = 1', 'select from users'],
  ['select * from users where id = _utf8mb4\'a\' and name = \'b\' collate utf8mb4_bin', 'select from users where id = "a"'],
  ['select * from users where id = 0x41 and n = 1e2 and m = .5', 'select from users where id = unknown, n = "1e2"::float8, m = ".5"'],
  ['select * from ?? where ?? = ?', 'select from users where id = 5', ['users', 'id', 5]],
  ['select * from users where id = :id and n = :n', 'select from users where id = 5, n = 6', [6, 5], ['n', 'id']],
  ['select * from users where id = @id', 'select from users'], ['select * from users /* where id = 1', null],
]);

check('mysql', 'its own statements', [
  ['insert into items set id = 1, name = ?', 'insert items (id,name) [1, "a"]', ['a']],
  ['insert ignore into items () values ()', 'insert items () [] conflict()'],
  ['update items set e = cast(? as char), f = cast(? as signed)', 'update items set e 5::text, f 6::int8', [5, 6]],
  ['insert into items (id, n) values row(1, default), row(2, 3)', 'insert items (id,n) [1, default] [2, 3]'],
  ['insert into items (id, n) values (1, 2) on duplicate key update n = values(n), m = m + values(m), o = ifnull(values(o), o)', 'insert items (id,n) [1, 2] set n new.n, m …, o new.o? conflict() update'],
  ['insert into items (id, n) values (1, 2) as new on duplicate key update n = new.n, m = items.m + 1', 'insert items (id,n) [1, 2] set n new.n, m +1 conflict() update'],
  ['insert into items (id, n) values (1, 2) as new(a, b) on duplicate key update n = b', 'insert items (id,n) [1, 2] set n new.n conflict() update'],
  ['insert into items (name) values (?) on duplicate key update id = last_insert_id(id), n = 1', 'insert items (name) ["a"] set id kept, n 1 conflict() update', ['a']],
  ['insert into items (name) values (?) on duplicate key update n = last_insert_id(5)', 'insert items (name) ["a"] set n … conflict() update own number', ['a']],
  ['update items i set i.n = 1 where i.id = 2 order by i.id limit 1', 'update items set n 1 names items i where i.id = 2'],
  ['update low_priority ignore items set n = 1', 'other items'],
  ['update items i, users u set i.n = 1, u.m = 2 where i.id = 3 and u.id = 4', 'update items set n 1 names items i,users u where i.id = 3, u.id = 4; update users set m 2 names items i,users u where i.id = 3, u.id = 4'],
  ['delete from items where id = 1 limit 1', 'delete items where id = 1'],
  ['delete i from items i left join users u on u.id = i.user_id where u.id is null', 'delete items names items i,users u'],
  ['delete from i, u using items i join users u on u.id = i.user_id', 'delete items names items i,users u; delete users names items i,users u'],
  ['truncate items', 'other items'], ['truncate table shop.items', 'other shop.items'], ['call pay(1, 2)', 'other ?'], ["load data infile 'x' into table items", 'other items'],
  ['set autocommit = 0', ''], ['start transaction with consistent snapshot', ''], ['show tables', ''], ['explain update items set n = 1', ''], ['use shop', ''], ['lock tables items write', ''], ['do sleep(1)', ''],
  ['select * from items where id = 1 for update skip locked', 'select from items where id = 1'],
  ['select * from items use index (a, b) where id = 1 limit 1, 2', 'select from items where id = 1'],
  ['set @a = 1; update items set n = 1 where id = 2; select * from items', 'update items set n 1 where id = 2; select from items'],
  ['create trigger t before insert on items for each row begin update users set n = 1; set new.n = 2; end', ''],
]);

check('sqlite', 'its own signs', [
  ['select * from [my users] where "id" = ? and `n` = 2 and [m] = 3', 'select from my users where id = 1, n = 2, m = 3', [1]],
  ['select * from users where name = \'a\\\' and "a""b" = \'it\'\'s\'', 'select from users where name = "a\\\\", a"b = "it\'s"'],
  ['select * from users where id = 1 -- or 1\n and n == 2 and m is ?', 'select from users where id = 1, n = 2, m = 3', [3]],
  ["select * from users where id || 'a' = 'b' and n = 1 || 2", 'select from users'],
  ['select * from users where id = ?2 and n = ?1', 'select from users where id = 5, n = 6', [6, 5], ['1', '2']],
  ['select * from users where id = :id and n = @n and m = $m and o = ?', 'select from users where id = 1, n = 2, m = 3, o = 4', [4, 3, 2, 1], ['', 'm', 'n', 'id']],
  ['select * from users where id = :id', 'select from users', [1]],
  ["select * from users where id = x'41' and n = 0x10 and m = 1_000", 'select from users where id = unknown, n = 16, m = 1000'],
  ['select * from users where id is not 5 and n isnull and m is distinct from 3', 'select from users'],
  ['select * from users where id = 5 collate nocase and n is not distinct from 4', 'select from users where n = 4'],
  ['# a', null], ['select * from users /* where id = 1', 'select from users'],
]);

check('sqlite', 'its own statements', [
  ['insert or ignore into items default values', 'insert items [] conflict()'],
  ['update items set e = cast(? as text), f = cast(? as integer), g = cast(? as real)', 'update items set e 5::text(), f 6::int8, g 7::float8', [5, 6, 7]],
  ['insert or replace into items (id) values (1) returning *', 'insert items (id) [1] conflict() replaces'],
  ['insert into items as t (id, n) values (1, 2) on conflict (id) where n > 0 do update set n = excluded.n, m = t.m + 1, (o, p) = (3, excluded.p) where t.n <> excluded.n returning id', 'insert items (id,n) [1, 2] set n new.n, m +1, o 3, p new.p conflict(id) update names items t'],
  ['insert into items (id) select 1 where true on conflict do nothing', 'insert items (id) conflict()'],
  ['insert into items (id) select 1 where not exists (select 1 from items where id = 1)', 'insert items (id) if missing'],
  ['insert into items (id) values (1) on conflict (id) do update set n = 1 on conflict (name) do update set n = 2', 'other items'],
  ['update or replace items set id = 1 where id = 2', 'other items'],
  ['update items set n = u.coins, m = 1 from users u where u.id = 3 and items.id = 4 returning *', 'update items set n …, m 1 names items,users u where u.id = 3, items.id = 4'],
  ['update main.items as i set n = 1 where i.id = 2 order by id limit 1', 'update main.items set n 1 names main.items i where i.id = 2'],
  ['with old as (select id from items) delete from items where id in (select id from old) and n = 1', 'delete items where n = 1'],
  ['pragma table_info(items)', ''], ["attach 'x.db' as x", ''], ['vacuum', ''], ['explain query plan delete from items', ''], ['begin immediate', ''], ['end', ''], ['analyze', ''], ['reindex', ''],
  ['create trigger t after insert on items begin update users set n = 1; delete from logs; end; delete from items', 'delete items'],
  ['select * from json_each(?) j join items i on i.id = j.value where i.id = 5', 'select from items names items i where i.id = 5 only ?', ['[1]']],
  ['with a as (insert into b values (1) returning *) select * from a', null],
]);

test('MySQL and SQLite as Drizzle writes them', async () => {
  const items = { id: 5, name: 'Mug', n: 1 };
  const m = my.mysqlTable('items', { id: my.int().primaryKey().autoincrement(), name: my.varchar({ length: 20 }), n: my.int() }), s = lite.sqliteTable('items', { id: lite.integer().primaryKey(), name: lite.text(), n: lite.integer() });
  const mysql = mysqlDrizzle(async () => ({ rows: [] })), sqlite = sqliteDrizzle(async () => ({ rows: [] }));
  const lines = (db, table, dialect) => [[db.select().from(table).where(and(eq(table.id, 5), eq(table.name, 'Mug'))).limit(1), 'select from items where id = 5, name = "Mug"'],
    [db.insert(table).values([items, { name: 'Cup' }]), `insert items (id,name,n) [5, "Mug", 1] [${dialect === 'mysql' ? 'default, "Cup", default' : 'null, "Cup", null'}]`],
    [db.update(table).set({ n: sql`${table.n} + ${2}`, name: null }).where(eq(table.id, 5)), 'update items set name null, n +2 where id = 5'], [db.delete(table).where(eq(table.id, 5)), 'delete items where id = 5'],
    [db.select({ n: table.n }).from(table).leftJoin(sql`users`, sql`1`).where(eq(table.id, 5)), 'select from items,users where items.id = 5']];
  for (const [db, table, dialect] of [[mysql, m, 'mysql'], [sqlite, s, 'sqlite']]) {
    for (const [query, expected] of lines(db, table, dialect)) {
      const { sql: text, params } = query.toSQL();
      assert.equal(told(dialect, text, params)?.replaceAll('items.', ''), expected.replaceAll('items.', ''), text);
    }
  }
  const upsert = mysql.insert(m).values(items).onDuplicateKeyUpdate({ set: { n: sql`values(${m.n})` } }).toSQL(), other = sqlite.insert(s).values(items).onConflictDoUpdate({ target: s.id, set: { n: sql`excluded.n` } }).returning().toSQL();
  assert.equal(told('mysql', upsert.sql, upsert.params), 'insert items (id,name,n) [5, "Mug", 1] set n new.n conflict() update');
  assert.equal(told('sqlite', other.sql, other.params), 'insert items (id,name,n) [5, "Mug", 1] set n new.n conflict(id) update');
});

test('a parameter that was not kept', () => {
  assert.equal(told('mysql', 'update items set doc = ? where id = ?', [{ omitted: true }]), 'update items set doc unknown');
});

/** The fastest of three: other tests run at the same time. */
const timeOf = (run) => Math.min(...[1, 2, 3].map(() => { const start = performance.now(); run(); return performance.now() - start; }));

test('100 KB with 1,000 rows take well under 50 ms', () => {
  for (const dialect of ['mysql', 'sqlite']) {
    const params = Array.from({ length: 6000 }, (_, index) => `value ${index}`);
    const marks = `insert into items (a, b, c, d, e, f) values ${Array.from({ length: 1000 }, () => '(?, ?, ?, ?, ?, ?)').join(', ')}`, texts = `insert into items (a, b, c, d) values ${Array.from({ length: 1000 }, (_, index) => `(${index}, 'it''s a text of a row ${index}', ${index}.5, 'another text, with (brackets) and -- more of the same')`).join(', ')}`;
    assert.ok(texts.length > 90_000);
    assert.equal(readOther(texts, [], dialect).statements[0].lists.length, 1000);
    for (const [text, given] of [[marks, params], [texts, []]]) assert.ok(timeOf(() => readOther(text, given, dialect)) < 40);
  }
});

test('no text takes long', () => {
  const many = (part, count = 20_000) => part.repeat(count), ctes = Array.from({ length: 60 }, (_, index) => `w${index + 1} as (select a.* from w${index} a, w${index} b)`);
  const texts = [many('('), many('select '), `select ${many('(')}1${many(')')}`, `select * from users where ${many('not ')}id = 1`, `select * from users where id = 1${many(' and id = 1')}`, `select * from users where id = 1${many(' or id = 1')}`,
    `select * from users where ${many('(id = 1 and ', 5000)}1${many(')', 5000)}`, `with w0 as (select * from users), ${ctes} select * from w60`, `select * from users${many(' union select * from users', 5000)}`, `select ${many('case when 1 then ')}`,
    `select ${many("'")}'`, many('/*'), many('-- a\n'), many('/* a */'), many(';'), `select * from ${many('a, ')}a`, `select * from a ${many('join a on 1 ', 10_000)}`, `update items set ${many('a = a + 1, ', 10_000)}a = 1`, many('select 1;'), `select ${many('- ')}1`,
    `select * from ${many('(select * from ', 5000)}a${many(')', 5000)}`, `select ${many('(select ', 200)}1${many(')', 200)}`, `insert into items ${many('(')}`, `delete from ${many('a.')}`, many('`'), many('"'), many('['), many('\\'), `select * from users where id = ${many('1 + ')}1`,
    many('with a as ('), many('begin '), many('create trigger t begin ', 5000), many('end; '), `select * from users where id in (${many('1, ')}1)`, `select * from users where ${many('id between 1 and ')}1`, `insert into items values (1) on duplicate key update ${many('a = values(a), ', 10_000)}a = 1`];
  for (const dialect of ['mysql', 'sqlite']) for (const text of texts) {
    const time = timeOf(() => readOther(text, [], dialect));
    assert.ok(time < 150, `${dialect}: ${time.toFixed()} ms for ${text.slice(0, 60)}`);
  }
});
