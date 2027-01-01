import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isSqlWrite } from '../dist/collector/cells.js';
import { readSql } from '../dist/collector/sql.js';
import { HistoryStore } from '../dist/collector/store.js';
import { unpacked } from '../dist/shared/value.js';
import { python as environment } from './support/python.mjs';

const { BUT_WHY_PYTHON, BUT_WHY_PYTHON_OLD } = process.env;
const pythons = [['the newest Python', BUT_WHY_PYTHON, 'BUT_WHY_PYTHON'], ['the oldest Python', BUT_WHY_PYTHON_OLD, 'BUT_WHY_PYTHON_OLD']]
  .map(([name, python, variable]) => ({ name, python, skip: python ? false : `no Python: set ${variable} to its program` }));
const folder = fileURLToPath(new URL('../src/python/_but_why', import.meta.url));
const run = (python, script, input) => JSON.parse(execFileSync(python, ['-I', '-c', `import json, sys\nsys.path.insert(0, sys.argv[1])\nimport sqltext\n${script}`, folder],
  { input: JSON.stringify(input), encoding: 'utf8' }));
const CALLS = `sys.stdout.write(json.dumps([getattr(sqltext, name)(*args) for name, *args in json.loads(sys.stdin.read())]))`;

const pg = (sql, params) => ['for_collector', sql, params, null], my = (sql, params) => ['for_collector', sql, params, 'mysql'], lite = (sql, params) => ['for_collector', sql, params, 'sqlite'];
/** The text and the parameters stay as they are, and nothing has a name. */
const kept = ([, sql, params]) => [sql, Array.isArray(params) ? params : Object.values(params), Object.values(params).map(() => null)];
const same = (call) => [call, kept(call)];
/** What the collector refuses to read, as it does a text that its parser does not know. A name stays where the text holds it. */
const REFUSED = '\n\\';
const refused = (call) => {
  const [, sql, params] = call, [, values] = kept(call);
  return [call, [sql + REFUSED, values, Array.isArray(params) ? values.map(() => null) : Object.keys(params).map((name) => (sql.includes(`%(${name})`) ? name : null))]];
};

const CASES = [
  [pg('select * from t where a = %s and b = %b and c = %t', [1, 2, 3]), ['select * from t where a = $1 and b = $2 and c = $3', [1, 2, 3], [null, null, null]]],
  [pg('select %(b)s, %(a)s, %(b)s', { a: 1, b: 2, unused: 3 }), ['select $1, $2, $1', [2, 1], [null, null]]],
  [my('select %(b)s, %(a)s, %(b)s', { a: 1, b: 2 }), ['select ?, ?, ?', [2, 1, 2], [null, null, null]]],
  [my('select * from t where a = %s', 'one'), ['select * from t where a = ?', ['one'], [null]]],
  [pg("select a %% 2, '50%%' -- 100%%\n from t where b = %s /* %% /* %% */ */", [1]), ["select a % 2, '50%' -- 100%\n from t where b = $1 /* % /* % */ */", [1], [null]]],
  [pg("select 5 %% 2, '%%'", []), ["select 5 % 2, '%'", [], []]],
  [pg("select 5 %% 2, '%s'", null), ["select 5 %% 2, '%s'", [], []]],
  [pg(`select data->>'a', tags ?| array['x'], tags @> $q$?$q$, "a?b", E'it\\'s ?', x::text from t where id = %s`, [1]),
    [`select data->>'a', tags ?| array['x'], tags @> $q$?$q$, "a?b", E'it\\'s ?', x::text from t where id = $1`, [1], [null]]],
  [my("select `a?`, 'it\\'s ?' # why?\n from t where id = %s", [1]), ["select `a?`, 'it\\'s ?' # why?\n from t where id = ?", [1], [null]]],
  // What cannot be read exactly stays as it is.
  [pg("select '%s', %s", ['a', 1]), ["select '%s', $1\n\\", [1, 'a'], [null, null]]], [pg('select 1 -- %s', ['a']), ['select 1 -- %s\n\\', ['a'], [null]]], refused(pg('select %s', [1, 2])), refused(pg('select %s, %s', [1])), refused(pg('select %d', [1])),
  refused(pg('select %(a)s', [1])), refused(pg('select %s', { a: 1 })), refused(pg('select %(a)s, %(b)s', { a: 1 })), refused(pg("select 'open, %s", [1])),
  refused(pg('select $1, %s', [1])), refused(my('select ?, %s', [1])), refused(my('select %t', [1])), refused(pg('select /* %s', [1])),
  [my("update t set password = '%(password)s' where id = %(id)s", { password: 'x', id: 1, other: 2 }), ["update t set password = '%(password)s' where id = ?\n\\", [1, 'x'], [null, null]]],
  [pg("update t set a = '%s', b = %s where c = '%s'", ['x', 'y', 5]), ["update t set a = '%s', b = $1 where c = '5'\n\\", ['y', 'x'], [null, null]]],
  // A digit right behind a place would become a part of it, or of its number.
  refused(pg('select 1 limit %s0', [5])), refused(my('select 1 limit %(n)s0', { n: 5 })), refused(pg('select %s0, %s', [5, 'a'])),
  // Inside of a text or a comment it is only a part of that text, as the driver writes it.
  [pg("select 1 where a = '%s0'", [5]), ["select 1 where a = '50'", [], []]], [my("select 1 where a = '%(n)s0' -- %(n)s1", { n: 5 }), ["select 1 where a = '50' -- 51", [], []]],
  [pg('update users set password = %s /* v%s2 */', ['hunter2secret', 'x']), ['update users set password = $1 /* v%s2 */\n\\', ['hunter2secret', 'x'], [null, null]]],
  // The value of a place that stays in its text comes behind the others: nothing reads it by its place, and the collector still knows it.
  ...[-5, true, 1.5, null].map((value) => [pg("select '%s'", [value]), ["select '%s'\n\\", [value], [null]]]), refused(pg("select '50%', %s", [1])),
  // A number in a quoted text is written there as the driver writes it: that is what the database gets.
  [pg("update products set price = '%s' where id = '%s'", [5, 1]), ["update products set price = '5' where id = '1'", [], []]],
  [my("update t set a = 'n %s%%', b = %s where c = \"%s\"", [5, 'x', -7]), ["update t set a = 'n 5%', b = ? where c = \"-7\"", ['x'], [null]]],
  [pg("select '%(a)s', %(b)s -- %(a)s", { a: 3, b: 'y' }), ["select '3', $1 -- 3", ['y'], [null]]],
  // sqlite3 takes the text as it is.
  [lite('select ?, ?1, :a', [1, 2]), ['select ?, ?1, :a', [1, 2], [null, null]]],
  [lite("select :b, @a, $c, :b, ':no', \"@no\", `$no`, [?no] -- :no\n /* ?no */", { a: 1, b: 2, c: 3 }),
    ["select :b, @a, $c, :b, ':no', \"@no\", `$no`, [?no] -- :no\n /* ?no */", [2, 1, 3], ['b', 'a', 'c']]],
  same(lite('select :a, :missing', { a: 1 })), same(lite('select ?, :a', { a: 1 })),
  [lite('select 1', null), ['select 1', [], []]],

  [['for_driver', "select $2::text, $1, $2, '$3' from t where a like '%x'", ['one', 'two'], '$'], ["select %s::text, %s, %s, '$3' from t where a like '%%x'", ['two', 'one', 'two']]],
  [['for_driver', "select '?' from t where a like '%VIEW%' and b = ? and c = ?", [1, 2], '?'], ["select '?' from t where a like '%%VIEW%%' and b = %s and c = %s", [1, 2]]],
  [['for_driver', "select * from t where a like '%x'", [], '$'], ["select * from t where a like '%x'", []]],

  ...['create table t (a int)', '  -- new\n ALTER TABLE t add b int', 'drop view v', '/* x */ Create index i on t (a)', 'select 1; drop table t', '# x\ncreate table t (a int)']
    .map((sql) => [['changes_tables', sql], true]),
  ...['select 1', "select 'x; drop table t'", 'insert into created values (1)', 'update t set a = 1 -- ; drop table t', ''].map((sql) => [['changes_tables', sql], false]),
];

/** What cannot be given through JSON. */
const OBJECTS = `
import sqlite3
from collections import UserList, defaultdict, deque
from datetime import date
from decimal import Decimal
U = getattr(sqltext, 'UNKNOWN', 'no UNKNOWN')

def show(value):
    if value is U:
        return '?'
    if isinstance(value, (list, tuple)):
        return [show(one) for one in value]
    return value if value is None or type(value) in (str, int, float, bool) else type(value).__name__ + ':' + str(value)

def call(name, *args):
    try:
        return show(getattr(sqltext, name)(*args))
    except BaseException as error:
        return 'raised ' + type(error).__name__

class Loud(str):
    def __getitem__(self, *a): raise SystemExit('called')
    find = replace = lower = __str__ = __contains__ = __getitem__

class Counting(dict):
    count = 0
    def __missing__(self, key):
        self.count += 1
        return self.count

made = defaultdict(lambda: 'made', a=1)
counting = Counting()
row = sqlite3.connect(':memory:')
row.row_factory = sqlite3.Row
row = row.execute('select 1, 2').fetchone()
results = {
    'defaultdict': call('for_collector', 'select %(a)s, %(b)s', made, None), 'made': sorted(made),
    'defaultdict mysql': call('for_collector', 'select %(a)s, %(b)s', made, 'mysql'),
    'defaultdict sqlite': call('for_collector', 'select :a, :b', made, 'sqlite'), 'made after': sorted(made),
    'counting': call('for_collector', 'insert into t values (:next)', counting, 'sqlite'), 'count': [counting.count, len(counting)],
    'str subclass': call('for_collector', Loud("select %s, '%%'"), [1], None), 'str subclass kept': call('for_collector', Loud('select %d'), [1], None),
    'str subclass changes': call('changes_tables', Loud('drop table t')), 'str subclass driver': call('for_driver', Loud('select $1'), [1], '$'),
    'bytes': call('for_collector', b'select %s', [1], None), 'bytes changes': call('changes_tables', b'drop table t'), 'none changes': call('changes_tables', None),
    'open quote': call('for_driver', "select $1, 'open", [1], '$'), 'past the end': call('for_driver', 'select $2', [1], '$'),
    'zero': call('for_driver', 'select $0', [1, 2], '$'), 'one mark more': call('for_driver', 'select ?, ?', [1], '?'),
    'row': call('for_collector', 'select ?, ?', row, 'sqlite'), 'deque': call('for_collector', 'select ?, ?', deque([1, 2]), 'sqlite'),
    'userlist': call('for_collector', 'select ?, ?2, ?, :a, :a', UserList([1, 2]), 'sqlite'),
    'userlist mysql': call('for_collector', 'select %s, %s', UserList([1, 2]), 'mysql'),
    'userlist postgres': call('for_collector', 'select %(a)s, %(b)s, %(a)s', UserList(), None),
    'decimal': call('for_collector', 'select %s', Decimal('1.5'), 'mysql'), 'date': call('for_collector', 'select %s', date(2026, 1, 2), 'mysql'),
    'in': call('for_collector', 'update t set a = %s where id IN %s', ['x', (1, 2)], None),
    'in mysql': call('for_collector', 'delete from t where id in %s and b = %s', [[1, 2], 3], 'mysql'),
    'in list postgres': call('for_collector', 'select 1 where id in %s', [[1, 2]], None),
    'in named': call('for_collector', 'select %(ids)s where a in %(ids)s or b in %(ids)s', {'ids': (1, 2)}, None),
    'values': call('for_collector', 'insert into t (a, b) values %s, %s', [(1, 2), (3, 4)], None),
    'in empty': call('for_collector', 'select 1 where id in %s', [()], None),
    'hash in text': call('changes_tables', "insert into t values ('a\\n# b'); drop table t"),
    'hash comment': call('changes_tables', 'select 1;\\n  # why\\ncreate table t (a int)'), 'hash in comment only': call('changes_tables', 'select 1\\n# ; drop table t'),
    'e string': call('for_collector', "select E'a''\\\\' x', %s", [1], None),
    'dollar in name': call('for_collector', 'select a$b$ from t where c = %s', [1], None),
    'dollar in sqlite name': call('for_collector', 'select a$b, price$usd$x from t where a = :a and b = $b', {'a': 1, 'b': 9}, 'sqlite'),
    'dollar in sqlite name, unknown': call('for_collector', 'update t set price$usd = ? where a = ?', UserList(), 'sqlite'),
    'decimal in text': call('for_collector', "select '%s', '%s'", [Decimal('1.50'), Decimal('1E+3')], None),
    'decimal in text mysql': call('for_collector', "select '%s'", [Decimal('-1.50')], 'mysql'),
    'far in': call('for_collector', 'select 1 where id in' + chr(10) + ' ' * 60 + '%s', [(1, 2)], None),
    'in and comments': call('for_collector', 'select 1 where id IN /* the ids of the very long list that was chosen */ -- here\\n %s', [(1, 2)], None),
    'in comment only': call('for_collector', 'select 1 where a = -- values in\\n %s', [(1, 2)], None),
    'named in comments': call('for_collector', 'select %s where a in /* x */ %s', ['in', (1,)], 'mysql'),
}
print(json.dumps(results))
`;

const OBJECT_RESULTS = {
  defaultdict: ['select %(a)s, %(b)s\n\\', [1], ['a']], made: ['a'], 'defaultdict mysql': ['select %(a)s, %(b)s\n\\', [1], ['a']], 'defaultdict sqlite': ['select :a, :b', [1], [null]], 'made after': ['a'],
  counting: ['insert into t values (:next)', [], []], count: [0, 0],
  'str subclass': ["select $1, '%'", [1], [null]], 'str subclass kept': ['select %d\n\\', [1], [null]], 'str subclass changes': true, 'str subclass driver': ['select %s', [1]],
  bytes: ["bytes:b'select %s'", [1], [null]], 'bytes changes': false, 'none changes': false,
  'open quote': 'raised ValueError', 'past the end': 'raised ValueError', zero: 'raised ValueError', 'one mark more': 'raised ValueError',
  row: ['select ?, ?', [1, 2], [null, null]], deque: ['select ?, ?', [1, 2], [null, null]],
  userlist: ['select ?, ?2, ?, :a, :a', ['?', '?', '?', '?'], [null, null, null, null]],
  'userlist mysql': ['select ?, ?', ['?', '?'], [null, null]], 'userlist postgres': ['select $1, $2, $1', ['?', '?'], [null, null]],
  decimal: ['select ?', ['Decimal:1.5'], [null]], date: ['select ?', ['date:2026-01-02'], [null]],
  in: ['update t set a = $1 where id IN ($2, $3)', ['x', 1, 2], [null, null, null]],
  'in mysql': ['delete from t where id in (?, ?) and b = ?', [1, 2, 3], [null, null, null]],
  'in list postgres': ['select 1 where id in $1', [[1, 2]], [null]],
  'in named': ['select $1 where a in ($2, $3) or b in ($2, $3)', [[1, 2], 1, 2], [null, null, null]],
  values: ['insert into t (a, b) values ($1, $2), ($3, $4)', [1, 2, 3, 4], [null, null, null, null]],
  'in empty': ['select 1 where id in %s\n\\', [[]], [null]],
  'hash in text': true, 'hash comment': true, 'hash in comment only': false,
  'e string': ["select E'a''\\' x', $1", [1], [null]],
  'dollar in name': ['select a$b$ from t where c = $1', [1], [null]],
  'dollar in sqlite name': ['select a$b, price$usd$x from t where a = :a and b = $b', [1, 9], ['a', 'b']],
  'dollar in sqlite name, unknown': ['update t set price$usd = ? where a = ?', ['?', '?'], [null, null]],
  'decimal in text': ["select '1.50', '%s'\n\\", ['Decimal:1E+3'], [null]],
  'decimal in text mysql': ["select '-1.50'", [], []],
  'far in': ['select 1 where id in\n' + ' '.repeat(60) + '($1, $2)', [1, 2], [null, null]],
  'in and comments': ['select 1 where id IN /* the ids of the very long list that was chosen */ -- here\n ($1, $2)', [1, 2], [null, null]],
  'in comment only': ['select 1 where a = -- values in\n $1', [[1, 2]], [null]],
  'named in comments': ['select ? where a in /* x */ (?)', ['in', 1], [null, null]],
};

/** The collector reads what it gets, and what it must not read it takes for a text of which it knows only how it begins. */
const REFUSALS = [
  ["update products set price = '%s' where id = '%s'", ['a', 'b']], ['update products set price = %s where id = %s', [1]], ['update products set price = %s -- %s', [5, 'x']],
  ['update products set price = %s /* it ends', [5]], ["update products set price = '%s", [5]], ['update products set price = %d', [5]],
];

/** What PyMySQL and psycopg would send, without a server. Null: they are not installed. */
const DRIVERS = `
if dialect == 'mysql':
    import pymysql
    connection = pymysql.connect(defer_connect=True)
    connection.server_status = 0
    sent = connection.cursor().mogrify
else:
    from psycopg.adapt import Transformer
    from psycopg._queries import PostgresQuery
    def sent(sql, params):
        query = PostgresQuery(Transformer())
        query.convert(sql, params)
        return [query.query.decode(), [None if one is None else bytes(one).decode() for one in query.params or []]]

results = []
for sql, params in json.loads(sys.stdin.read()):
    text, values, _ = sqltext.for_collector(sql, params, dialect)
    question, ordered = sqltext.for_driver(text, values, '?' if dialect else '$')
    results.append([text, sent(question, ordered or None), sent(sql, params)])
print(json.dumps(results))
`;

const SENT = [
  ['select * from t where a = %s and b like \'50%%\' and c = %s', ['x\'y', '2']],
  ['select %(a)s, %(b)s, %(a)s, 7 %% 2', { a: 'one', b: 'two' }],
  ['update t set a = %s -- 100%%\n where b = %s', ['1', null]],
  ["select 5 %% 2, '%%s'", []],
];

/** SQLite tells the text with the values in it: it must be the same for the call of the app and for the text and parameters of the collector. */
const SQLITE = `
import sqlite3
db = sqlite3.connect(':memory:')
seen = []
db.set_trace_callback(seen.append)
results = []
for sql, params in json.loads(sys.stdin.read()):
    db.execute(sql, params).fetchall()
    text, values, names = sqltext.for_collector(sql, params, 'sqlite')
    db.execute(text, dict(zip(names, values)) if isinstance(params, dict) else values).fetchall()
    results.append(seen[-2:])
print(json.dumps(results))
`;

for (const { name, python, skip } of pythons) {
  test(`texts of queries are read for the collector and written for a driver (${name})`, { skip }, () => {
    const results = run(python, CALLS, CASES.map(([call]) => call));
    for (const [i, [call, wanted]] of CASES.entries()) assert.deepEqual(results[i], wanted, JSON.stringify(call));
  });

  test(`objects of the app are read without calling them, and what cannot be read has a defined answer (${name})`, { skip }, () => {
    const results = run(python, OBJECTS, null);
    assert.deepEqual(results, OBJECT_RESULTS);
  });

  test(`a text that could not be converted is not read by the collector, and it is still known to write (${name})`, { skip }, async () => {
    for (const dialect of [null, 'mysql']) {
      const results = run(python, CALLS, REFUSALS.map(([sql, params]) => ['for_collector', sql, params, dialect]));
      for (const [i, [text, params]] of results.entries()) {
        const sent = { text, params, ...(dialect && { dialect }) };
        assert.equal(await readSql(sent), null, `${dialect}: ${REFUSALS[i][0]}`);
        assert.equal(await isSqlWrite(sent), true, `${dialect}: ${REFUSALS[i][0]}`);
      }
      const [[text, params]] = run(python, CALLS, [['for_collector', "update products set price = '%s' where id = '%s'", [5, 1], dialect]]);
      const { statements: [{ sets }] } = await readSql({ text, params, ...(dialect && { dialect }) });
      assert.deepEqual(sets.map(({ column, term }) => [column, term.value]), [['price', '5']]);
    }
  });

  test(`the collector still knows the secrets of a refused text with parameters by their place (${name})`, { skip }, async () => {
    const columns = ['id', 'password'].map((column, i) => ({ tableId: 20_000, table: 'users', columnId: i + 1, column, primaryKey: !i }));
    for (const dialect of [null, 'mysql']) {
      const [[text, params, names]] = run(python, CALLS, [['for_collector', "update users set password = %s /* by %s, %% */ where id = %s", ['hunter2secret', 'admin', 1], dialect]]);
      const [first, second] = dialect ? ['?', '?'] : ['$1', '$2'];
      assert.deepEqual([text, params, names], [`update users set password = ${first} /* by %s, % */ where id = ${second}\n\\`, ['hunter2secret', 1, 'admin'], [null, null, null]]);
      const more = dialect ? { dialect } : {}, schema = dialect ? 'shop' : 'public';
      assert.equal(await readSql({ text, params, ...more }), null);
      const store = new HistoryStore();
      await store.add([{ t: 'catalog', db: 'local', identity: 'shop:1', name: 'shop', searchPath: [schema], timeZone: null, ...more, columns: columns.map((one) => ({ ...one, schema, type: one.primaryKey ? 'int4' : 'text' })) },
        { t: 'request', id: 'r1', method: 'POST', path: '/', at: 1 },
        unpacked({ t: 'sql', via: null, db: 'local', tx: null, ...more, text, params, fields: [], rows: [], truncated: false, rowCount: 1, error: null, requestId: 'r1', site: null, at: 2, packed: true })], 'run1');
      assert.ok(store.secrets(['r1']).includes('hunter2secret'), `${dialect}: ${store.secrets(['r1'])}`);
    }
  });

  test(`a message of the database does not show the value of a place that stayed in its quoted text (${name})`, { skip }, async () => {
    const message = 'The password hunter2secret is too weak';
    for (const [dialect, sql, code] of [['mysql', 'update users set password = "%s" where id = %s', 'ER_SIGNAL_EXCEPTION'], [null, 'update users set password = $$%s$$ where id = %s', 'P0001']]) {
      const [[text, params]] = run(python, CALLS, [['for_collector', sql, ['hunter2secret', 1], dialect]]);
      assert.deepEqual([text, params], [`${sql.replace(/%s$/, dialect ? '?' : '$1')}\n\\`, [1, 'hunter2secret']]);
      const store = new HistoryStore();
      await store.add([{ t: 'request', id: 'r1', method: 'POST', path: '/', at: 1 },
        unpacked({ t: 'sql', via: null, db: 'local', tx: null, ...(dialect && { dialect }), text, params, fields: [], rows: [], truncated: false, rowCount: null, error: { code, message }, requestId: 'r1', site: null, at: 2, packed: true })], 'run1');
      const [shown] = store.request('r1').errors;
      assert.ok(shown.message.startsWith('The password ') && !shown.message.includes('hunter2'), `${dialect}: ${shown.message}`);
    }
  });

  test(`sqlite3 runs the text and the parameters of the collector as it runs those of the app (${name})`, { skip }, () => {
    const calls = [['select ?, ?', [1, 'x']], ['select ?2, ?1', [1, 2]], ['select :b, @a, $c, :b, \':no\'', { a: 1, b: 2, c: 'x', unused: 4 }], ["select '?', ? /* ? */", [3]]];
    for (const [i, [app, collector]] of run(python, SQLITE, calls).entries()) assert.equal(collector, app, calls[i][0]);
  });

  test(`PyMySQL sends the same for the text of the collector as for the text of the app (${name})`, { skip }, async () => {
    const results = run(await environment('flask-mysql', { old: python === BUT_WHY_PYTHON_OLD }), `dialect = 'mysql'\n${DRIVERS}`, SENT);
    for (const [i, [text, mine, theirs]] of results.entries()) assert.equal(mine, theirs, `${SENT[i][0]} -> ${text}`);
  });

  test(`psycopg makes the same of the text of the app as the collector gets, and sends the same values for both (${name})`, { skip }, async () => {
    const results = run(await environment('postgres', { old: python === BUT_WHY_PYTHON_OLD }), `dialect = None\n${DRIVERS}`, SENT);
    for (const [i, [text, [, mine], [theirText, theirs]]] of results.entries()) {
      const [sql, params] = SENT[i];
      assert.equal(text, theirText, sql);
      if (!sql.includes('%(')) assert.deepEqual(mine, theirs, `values: ${sql} ${JSON.stringify(params)}`);
    }
  });
}
