import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import { startCollector } from '../dist/collector/server.js';
import { HistoryStore } from '../dist/collector/store.js';
import { unpacked } from '../dist/shared/value.js';
import { startReceiver, watchedEnv } from './support/app.mjs';
import { noOldPython, noPython, python, pythonSide, runPython } from './support/python.mjs';
import { otherCatalog } from './support/truth.mjs';

const fixture = 'test/fixtures/python/sqlite_app.py', withDjango = 'test/fixtures/python/sqlite_django.py';
const lines = Object.fromEntries(await Promise.all([fixture, withDjango].map(async (file) => [file, (await readFile(file, 'utf8')).split('\n')])));
const lineOf = (mark, file = fixture) => {
  const line = lines[file].findIndex((text) => text.trimEnd().endsWith(`# ${mark}`)) + 1;
  assert.ok(line, `no "# ${mark}"`);
  return line;
};
const windows = process.platform === 'win32';

for (const [version, old, skip] of [['3.15', false, noPython], ['3.11', true, noOldPython]]) describe(`Python ${version}`, { skip }, () => {
  const events = [];
  let folder, seen;
  before(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), 'but-why-python-sqlite-'));
    seen = await runPython('python/sqlite_app.py', { old, watch: true, events, env: { FOLDER: folder } });
  });
  after(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));

  const all = (mark) => events.filter(({ t, site }) => t === 'sql' && site?.file === fixture && site.line === lineOf(mark));
  const at = (mark) => {
    const found = all(mark);
    assert.equal(found.length, 1, `one event of "${mark}"`);
    return found[0];
  };
  const of = (request) => events.slice(0, events.findIndex(({ t, id }) => t === 'response' && id === request)).filter((event) => event.requestId === request);
  /** What the transaction of this statement did, in the order of the events. */
  const txOf = (mark) => {
    const { tx } = at(mark);
    return tx && events.filter((event) => event.tx === tx).map(({ t, text, state, savepoint }) => (t === 'sql' ? text.match(/'(.*?)'/)[1] : savepoint ? `${state} ${savepoint}` : state));
  };

  test('the app sees the same with and without the tool', async () => {
    const heard = [], [watched, plain] = [await runPython('python/sqlite_behaviour.py', { old, watch: true, events: heard }), await runPython('python/sqlite_behaviour.py', { old })];
    assert.deepEqual(watched, plain);
    assert.equal(plain['insert: the same'].code, 'SQLITE_CONSTRAINT_UNIQUE');
    assert.match(plain['busy: commit'].text, /locked/);
    assert.match(plain.attributes[0][3], /^'sqlite3\.Connection' object has no attribute 'nothing'/);
    assert.deepEqual(plain['a class of the app: it ran once'], ['list', 'broken']);
    assert.ok(heard.filter(({ t }) => t === 'sql').length > 100);
    const unwatched = heard.filter(({ t, known }) => t === 'watching' && !known);
    assert.deepEqual(unwatched.map(({ name }) => name), ['sqlite3 :memory:'], 'the tool was on to the end');
  });

  test('every way to run a statement: its text, parameters, columns, rows and counts', () => {
    const shown = ({ params, names, fields, rows, rowCount, newId }) => ({ params, ...(names && { names }), fields: fields.map(({ name }) => name), rows, rowCount, ...(newId && { newId }) });
    assert.deepEqual(shown(at('insert')), { params: ['ways', 1], fields: [], rows: [], rowCount: 1, newId: '1' });
    assert.deepEqual(shown(at('two rows')), { params: ['two', 2, 'three', 1], fields: [], rows: [], rowCount: 2 });
    assert.deepEqual(shown(at('upsert')), { params: ['ways'], fields: [], rows: [], rowCount: 1 });
    assert.deepEqual(shown(at('fetchall')), { params: ['ways'], fields: ['id', 'name'], rows: [[1, 'ways']], rowCount: 1 });
    assert.deepEqual(shown(at('named')), { params: ['ways', 1], names: ['name', 'n'], fields: ['n'], rows: [[1]], rowCount: null });
    assert.deepEqual(shown(at('loop')), { params: [], fields: ['name'], rows: [['ways'], ['two'], ['three']], rowCount: 3 });
    assert.deepEqual(shown(at('fetchmany')), { params: [], fields: ['id'], rows: [[1], [2]], rowCount: null });
    assert.deepEqual(shown(at('returning')), { params: ['back'], fields: ['id', 'name'], rows: [[4, 'back']], rowCount: 1, newId: '4' });
    assert.deepEqual(shown(at('unread')), { params: ['unread'], fields: ['id'], rows: [], rowCount: null });
    assert.deepEqual(shown(at('update')), { params: [], fields: [], rows: [], rowCount: 2 });
    assert.deepEqual(shown(at('update none')), { params: [], fields: [], rows: [], rowCount: 0 });
    assert.deepEqual(shown(at('with')), { params: [], fields: [], rows: [], rowCount: null });
    assert.deepEqual(shown(at('never read')), { params: [], fields: ['count(*)'], rows: [], rowCount: null });
    const values = ['2026-01-02', '2026-01-02 03:04:05', { omitted: true, hex: '01' }, '1152921504606846976'];
    assert.deepEqual([at('values').params, at('values').rows], [values, [values]]);
    assert.deepEqual(seen.ways, [[[1, 'ways']], [1], [['ways'], ['two'], ['three']], [[1], [2]], [4, 'back']]);
    for (const event of of('ways').filter(({ t }) => t === 'sql')) {
      const { dialect, via, packed, error, truncated, unread, fields, text } = event;
      assert.deepEqual([dialect, via, packed, error, truncated, unread], ['sqlite', null, true, null, false, fields.length ? true : undefined], text);
      assert.match(event.db, /^sqlite:dükkân\.db:[0-9a-f]{16}$/);
    }
    assert.equal(at('insert').text, 'insert into notes (name, n) values (?, ?)');
  });

  test('what the app leaves unread is told when the cursor is used again or closed, at the latest at the end of the request', () => {
    const left = ['left', 'used again', 'closed'].map(at);
    assert.deepEqual(left.map(({ rows }) => rows), [[[1]], [[2], [3], [4]], [[3]]]);
    assert.ok(left.every(({ truncated, rowCount }) => !truncated && rowCount === null));
    assert.deepEqual(of('left').map(({ site }) => site.line).slice(0, 1), [lineOf('used again')]);
    assert.ok(of('left').includes(at('left')), 'it comes before the end of its request');
    assert.ok(at('left').at < at('used again').at, 'it is as old as its last row');
  });

  test('no more than 200 rows are told', () => {
    const counts = (mark) => [at(mark).rows.length, at(mark).truncated];
    assert.deepEqual(['200 rows', '201 rows', 'loop of 250', 'Row of 250'].map(counts), [[200, false], [200, true], [200, true], [200, true]]);
    assert.deepEqual([at('200 rows').rowCount, at('Row of 250').rows[199]], [200, [200]]);
    assert.deepEqual(seen.many, [250, [['x']]]);
  });

  test('executemany is one event for each set, as the app gave it', () => {
    assert.deepEqual(all('three sets').map(({ params, rowCount }) => [params, rowCount]), [[['a', 1], null], [['b', 2], null], [['c', 1], null]]);
    assert.deepEqual(all('the same dict').map(({ params, names }) => [params, names]), [0, 1, 2].map((n) => [[n], ['n']]));
    assert.deepEqual([all('201 sets').length, all('201 sets')[199].params], [200, [199]]);
    assert.deepEqual(events.filter(({ t }) => t === 'dropped'), [{ t: 'dropped', requestId: null }, { t: 'dropped', requestId: null }], 'of the 201 sets and of the 250 numbers');
    assert.deepEqual(all('wrong set').map(({ params, error }) => [params, error?.code ?? null]), [[[900, 1], null], [[900, 2], 'SQLITE_CONSTRAINT_PRIMARYKEY']]);
    assert.deepEqual(all('wrong generator').map(({ params, error }) => [params, error]), [[[1], null]]);
    assert.deepEqual(seen.sets, ['IntegrityError', 'ZeroDivisionError']);
  });

  test('the sets of an executemany say whether all together have changed as many rows as there are sets', () => {
    const even = (mark) => all(mark).map((event) => [event.rowCount, event.even ?? false]);
    assert.deepEqual(even('three sets'), [[null, true], [null, true], [null, true]]);
    assert.deepEqual(even('two found'), [[null, true], [null, true]]);
    assert.deepEqual(even('one found'), [[null, false], [null, false]]);
    assert.deepEqual(even('all found twice'), [[null, false], [null, false]]);
    assert.deepEqual(even('one set'), [[null, true]]);
    assert.ok(all('201 sets').every(({ even }) => even === true), 'the one that is not told has changed a row too');
    assert.deepEqual([...even('wrong set'), ...even('wrong generator')], [[null, false], [null, false], [null, false]], 'after an error nobody knows the sum');
  });

  test('a query whose rows are taken later also says when it ran', () => {
    const [before, read, back, between] = ['before it', 'taken late', 'returned late', 'in between'].map(at);
    assert.ok(before.at <= read.ranAt && read.ranAt <= back.ranAt && back.ranAt <= between.at, 'in the order of the code');
    assert.ok(between.at <= read.at && read.at <= back.at, '`at` is still the time of the last row');
    assert.deepEqual([read.rows, back.rows], [[[1, 50]], [[3], [4]]], 'what was there before the 90');
    assert.deepEqual([before, between].map((event) => 'ranAt' in event), [false, false], 'without rows `at` says it');
  });

  test('SQLite reads the first row when a query runs, and each other one when it is taken', () => {
    const between = at('in between').at;
    for (const mark of ['several taken late', 'taken one by one']) {
      const { rows, ranAt, at: last } = at(mark);
      assert.deepEqual(rows, [[1, 50], [2, 90]], mark);
      assert.ok(between < ranAt && ranAt <= last, `${mark}: the 90 was not there before it was written`);
    }
    assert.deepEqual(at('a loop that writes').rows, [[1, 90], [2, 90], [3, 1], [4, 1]]);
    assert.ok(at('a loop that writes').ranAt < all('in the loop')[0].at, 'each row was read before the app changed it');
    assert.deepEqual([at('closed before the fetch').rows, seen.slow_to_fetch[1]], [[], 'ProgrammingError']);
  });

  test('the history knows from it which row each set has changed, and when a write ran whose row was fetched later', async () => {
    const { db } = at('taken late');
    const catalog = otherCatalog('sqlite', { notes: 'id int8*!, name text, n int8', late: 'id int8*!, n int8' }, { t: 'catalog', db }), store = new HistoryStore();
    await store.add([catalog, ...events.filter((event) => event.t === 'tx' || event.t === 'sql' && event.db === db)], 'run');
    const cell = (table, id, column = 'n') => ({ db: catalog.identity, schema: 'main', table, key: { id: String(id) }, column, dialect: 'sqlite' });
    const writes = (one) => store.writes(one).map(({ stored, site, ranAt }) => [stored, lines[fixture][site.line - 1].split('# ').at(-1).trimEnd(), ranAt]);
    assert.deepEqual(writes(cell('notes', 900)), all('one set').concat(all('two found')[0]).map(({ at }, index) => ['7', ['one set', 'two found'][index], at]), 'no word of the sets of which one found nothing');
    assert.deepEqual(writes(cell('notes', 1))[0], ['8', 'two found', all('two found')[1].at]);

    const read = at('taken late'), [met] = store.reads([read.requestId]).filter(({ cell: { table, key, column }, fromWrite }) => table === 'late' && key?.id === '1' && column === 'n' && !fromWrite);
    assert.deepEqual([met.stored, met.at], ['50', read.ranAt], 'the 50 was read before the 90 was written');
    assert.deepEqual(writes(cell('late', 1)), [['97', 'in the loop', all('in the loop')[0].at], ['50', 'before it', at('before it').at]]);
    assert.deepEqual(writes(cell('late', 3)), [['8', 'in the loop', all('in the loop')[2].at], ['1', 'returned late', at('returned late').ranAt]], 'it ran before its row was fetched');
  });

  test('transactions: of `with`, of the connection, of a script and of the SQL', () => {
    assert.deepEqual(txOf('with con'), ['with', 'commit']);
    assert.deepEqual(txOf('with an error'), ['with an error', 'rollback']);
    assert.deepEqual(txOf('before commit'), ['commit', 'commit']);
    assert.deepEqual(txOf('before rollback'), ['rollback', 'rollback']);
    assert.deepEqual(txOf('before script'), ['script', 'commit']);
    assert.equal(at('script').tx, null);
    assert.deepEqual(txOf('script with its own'), ['own', 'commit']);
    assert.equal(at('alone').tx, null);
    assert.deepEqual(txOf('in begin'), ['one', 'savepoint halfway', 'two', 'rollback-to halfway', 'release halfway', 'commit']);
    assert.equal(at('in begin').tx, at('in savepoint').tx);
    assert.deepEqual(txOf('in a savepoint alone'), ['savepoint outer_one', 'three', 'release outer_one', 'commit']);
    assert.deepEqual(txOf('before the setting'), ['setting', 'commit']);
    assert.deepEqual(txOf('rolls back'), ['taken back', 'rollback']);
    assert.deepEqual(txOf('before close'), ['closed', 'rollback']);
    assert.deepEqual(txOf('forgotten'), ['forgotten', 'rollback']);
    assert.ok(events.every(({ t, text }) => t !== 'sql' || !/^\s*(?:begin|commit|savepoint|rollback|release)\b(?!;)/i.test(text)), 'such a word alone is no query');
  });

  test('transactions of a connection with `autocommit`', { skip: old && 'Python 3.12 has brought it' }, () => {
    const all = ['without autocommit', 'without autocommit again', 'until autocommit', 'with autocommit'].map(txOf);
    assert.deepEqual(all, [['first', 'commit'], ['second', 'rollback'], ['third', 'commit'], null]);
    const script = events.filter(({ t, site }) => t === 'sql' && site?.file === fixture && site.line === lineOf('script without autocommit')), [{ tx }] = script;
    assert.deepEqual([seen.autocommit, script.length], [[0, 1], 2]);
    const outside = events.filter(({ t, site }) => t === 'sql' && site?.file === fixture && site.line === lineOf('script outside of it'));
    assert.deepEqual(outside.map((event) => event.tx), [null, null], 'SQLite has thrown the connection out of its transaction before');
    assert.ok(tx && script.every((event) => event.tx === tx), 'such a connection is always in a transaction');
    assert.deepEqual(events.filter((event) => event.t === 'tx' && event.tx === tx).map(({ state }) => state), ['rollback']);
  });

  test('an error page shows no step of the tool around sqlite3', async () => {
    const options = { set: old ? 'django-old' : 'django', old, env: { PYTHONUTF8: '1' } };
    const plain = await runPython('python/sqlite_traces.py', options), watched = await runPython('python/sqlite_traces.py', { ...options, watch: true });
    const isOurs = ([file]) => /[\\/<]_?but_why[\\/]/.test(file);
    assert.deepEqual(Object.keys(watched), Object.keys(plain));
    assert.equal(Object.keys(plain).length, old ? 36 : 37);
    for (const [name, { page, python: all, error }] of Object.entries(watched)) {
      assert.deepEqual([name, page, error], [name, plain[name].page, plain[name].error]);
      assert.ok(all.some(isOurs), `${name}: the tool stands in between`);
      assert.deepEqual(all.filter((step) => !isOurs(step)), plain[name].python, name);
    }
  });

  test('errors have the names of SQLite', () => {
    const failed = (mark) => all(mark).filter(({ error }) => error).map(({ error, rows }) => [error.code, error.message, rows.length]);
    assert.deepEqual(failed('same key'), [['SQLITE_CONSTRAINT_PRIMARYKEY', 'UNIQUE constraint failed: notes.id', 0]]);
    assert.deepEqual(failed('not SQL'), [['SQLITE_ERROR', 'near "selec": syntax error', 0]]);
    assert.equal(failed('no value of SQLite')[0][0], null);
    assert.deepEqual(at('no value of SQLite').params, [{ omitted: true }]);
    assert.deepEqual(all('wrong script').map(({ error }) => error?.message ?? null), [null, 'no such table: nowhere']);
    assert.deepEqual(failed('fails later'), [['SQLITE_ERROR', 'user-defined function raised exception', 0]]);
    assert.deepEqual(seen.errors.slice(0, 2), ['IntegrityError', 'OperationalError']);
    assert.equal(seen.errors.at(-1), 'ProgrammingError');
    const [app, ...ours] = seen.frames;
    assert.equal(path.basename(app), 'sqlite_app.py');
    assert.deepEqual([...new Set(ours)], ['<but_why/sqlite.py, passed over like importlib._bootstrap>'], 'a traceback says whose these are');
  });

  test('a temporary table hides the real one from this connection alone', () => {
    const own = ['before temp', 'after temp', 'another table', 'other connection', 'after temp in quotes'].map((mark) => at(mark).ownPath);
    assert.deepEqual(own, [undefined, true, undefined, undefined, true]);
  });

  test('what an adapter of the app made is told', () => {
    const omitted = { omitted: true };
    assert.deepEqual(at('converted').rows, [[1, '1.50 TL', 'x', '2026-01-02'], [2, '2.50 TL', 'y', null]]);
    assert.deepEqual(at('converted alone').rows, [['1.50 TL']]);
    assert.deepEqual(at('own texts').rows, [[1, omitted]]);
    assert.deepEqual([at('adapted').params, at('adapted set').params], [['1.50 TL', 'x', '2026-01-02'], ['2.50 TL', 'y']]);
    assert.equal(seen.converted, "[(1, '1.50 TL', 'x', datetime.date(2026, 1, 2)), (2, '2.50 TL', 'y', None), ('1.50 TL',), (1, 'X')]");
  });

  test('a number or a date that a converter of the app reads is told as it stands in the table, and a text only if it is the same', () => {
    const omitted = { omitted: true };
    assert.deepEqual(at('numbers').rows, [[1, 1, 150, 1e100, '1.50', null]]);
    assert.deepEqual(at('days').rows, [['02.01.2026', '1767323045']]);
    assert.deepEqual(at('texts').rows, [['Tea', omitted, { omitted: true, hex: '546561' }]]);
    assert.deepEqual(at('no number there').rows, [[omitted, omitted]]);
    assert.deepEqual(at('in a Row').rows, [[1, omitted]]);
    const app = ["(1, 1, Decimal('1.5'), 1e+100, Decimal('1.50'), None)", "(datetime.date(2026, 1, 2), datetime.datetime(2026, 1, 2, 3, 4, 5, tzinfo=datetime.timezone.utc))", "('Tea', 'tea', b'Tea')",
      '(True, None)', "('hunter2', 4821, datetime.date(1990, 5, 1), b'abc')", "('a', 'a', 2, 2)", "[(1, '1'), 'ValueError']", "{'a': 1, 'b': 'hunter2'}"];
    assert.equal(seen.converters, `[${app.join(', ')}]`);
  });

  test('a converter that decrypts, gives an object or raises leaves a gap that the collector sees', () => {
    const omitted = { omitted: true };
    assert.deepEqual(at('sealed').rows, [[omitted, omitted, omitted, omitted]]);
    assert.deepEqual(at('thing').rows, [[omitted]]);
    assert.deepEqual(at('the same object').rows, [[omitted, omitted, 2, 2]], 'nobody can tell which of the two texts was sealed');
    assert.deepEqual([at('refused').rows, at('refused').rowCount], [[[1, '1']], null], 'a row that the app never got is not told');
  });

  test('dates and booleans of Django are told, and are no possible secrets', async () => {
    const run = (NAME, more) => runPython('python/sqlite_django.py', { set: old ? 'django-old' : 'django', old, env: { FOLDER: folder, NAME }, ...more });
    const heard = [], [watched, plain] = [await run('django.db', { watch: true, events: heard }), await run('plain.db')];
    assert.deepEqual(watched, plain);
    const told = (mark) => heard.find(({ t, site }) => t === 'sql' && site?.file === withDjango && site.line === lineOf(mark, withDjango));
    const byName = (event) => event.rows.map((row) => Object.fromEntries(row.map((value, i) => [event.fields[i].name, value])));
    const at = '2026-01-02 03:04:05', later = `${at}.678000`;
    const all = [{ id: 1, name: 'Ada', is_active: 1, born: '1990-05-01', joined: at, wakes: '07:30:00', has_password: 1, password_changed: later },
      { id: 2, name: 'Alan', is_active: 0, born: null, joined: at, wakes: null, has_password: 0, password_changed: null }];
    assert.deepEqual(byName(told('by the ORM')), all);
    assert.deepEqual(byName(told('by values')), all.map(({ is_active, born, joined, password_changed }) => ({ is_active, born, joined, password_changed })));
    assert.deepEqual(byName(told('of another app')), [{ stamp: '2026-01-02T03:04:05', flag: 1 }, { stamp: { omitted: true }, flag: { omitted: true } }]);
    assert.ok(told('in debug'));
    assert.ok(heard.every(({ text }) => !/quote/i.test(text ?? '')), 'the query of Django itself that only writes the last one down');
    for (const mark of ['by the ORM', 'by values']) {
      const event = told(mark), place = event.fields.findIndex(({ name }) => name === 'password_changed');
      assert.equal(unpacked(structuredClone(event)).moreSecrets, undefined);
      const gap = { ...structuredClone(event), rows: event.rows.map((row) => row.with(place, { omitted: true })) };
      assert.equal(unpacked(gap).moreSecrets, true, 'as it was when every date was left out');
    }
  });

  test('the collector hears of a database before its first query and after every change of its tables, and can ask there', () => {
    const isTold = ({ t, text }) => t === 'database' || t === 'sql' && /^(?:create|alter|insert into t)/.test(text);
    const told = events.filter((event) => isTold(event) && event.db.startsWith('sqlite:b.db:'));
    const [{ db, file }] = told, [other] = told.slice(-3);
    const shown = told.map((event) => (event.t === 'sql' ? event.text.split(' ')[0] : event.db === db ? 'one' : 'other'));
    assert.deepEqual(shown, ['one', 'create', 'one', 'insert', 'alter', 'one', 'other', 'create', 'other']);
    assert.deepEqual([path.basename(file), other.file, other.dialect, path.isAbsolute(file)], ['b.db', file, 'sqlite', true]);
    const [read, write, missing, endless] = seen.database;
    assert.deepEqual(read.rows, [[1, 1]], 'what was committed, while the app is in a transaction');
    assert.equal(write.error.code, 'SQLITE_READONLY');
    assert.match(missing.error.message, /^no such table/);
    assert.ok(endless.error, 'a question ends after 2 s');
    const shop = events.filter((event) => event.db === at('insert').db), made = shop.filter(({ t, text }) => t === 'sql' && /^create/.test(text));
    assert.equal(shop.filter(({ t }) => t === 'database').length, 1 + made.length, 'once at first, and after each change');
  });

  test('a database in memory and an old SQLite are not watched, and the terminal hears it once', () => {
    const named = events.filter(({ t, name }) => t === 'watching' && /sqlite/i.test(name));
    const expected = [['sqlite3 N', true], ['sqlite3 :memory:', false], ['SQLite 3.36.0', false]];
    assert.deepEqual(named.map(({ name, known }) => [name.replace(/^(sqlite3) [\d.]+$/, '$1 N'), known]), expected);
    assert.deepEqual([of('memory'), all('old')], [[], []]);
  });

  test('a driver that knows where a column comes from says so, and Postgres is the dialect that nobody names', () => {
    const { text, params, names, fields, unread, rows, rowCount, error, ...event } = events.find(({ db }) => db === 'another');
    assert.deepEqual([text, params, names, unread, rows, rowCount, error], ['select id, 1 from t where n = $1', [2], undefined, undefined, [[5, 1]], 1, null]);
    assert.deepEqual(fields, [{ name: 'id', codeName: null, tableId: 7, columnId: 1 }, { name: '?', codeName: null, tableId: 0, columnId: 0 }]);
    assert.ok(!('dialect' in event) && event.tx);
    assert.deepEqual(events.filter(({ tx }) => tx === event.tx).map(({ t, state }) => state ?? t), ['sql', 'commit']);
  });

  test('what SQLite takes back in the middle of many sets or of a script is told as taken back', () => {
    assert.deepEqual(seen.taken_back, [7, 8, 9, 10, 12, 13]);
    for (const mark of ['sets taken back', 'sets taken back by a trigger']) {
      const told = all(mark), [{ tx }] = told;
      assert.deepEqual(told.map(({ params, error }) => [params[0], error?.code ?? null]).slice(0, 2), [[1, null], [2, null]]);
      assert.ok(tx && told.length === 3 && told[2].error && told.every((event) => event.tx === tx), mark);
      assert.deepEqual(events.filter((event) => event.t === 'tx' && event.tx === tx).map(({ state }) => state), ['rollback']);
    }
    const script = all('script taken back');
    assert.deepEqual(script.map(({ tx, error }) => [tx, error?.code ?? null]), [[script[0].tx, null], [script[0].tx, 'SQLITE_CONSTRAINT_PRIMARYKEY']]);
    assert.deepEqual(events.filter(({ t, tx }) => t === 'tx' && tx === script[0].tx).map(({ state }) => state), ['rollback']);
    const unknown = all('script with a rollback');
    assert.ok(unknown.length === 2 && unknown[0].tx && unknown[0].tx === unknown[1].tx);
    assert.ok(!events.some(({ t, tx }) => t === 'tx' && tx === unknown[0].tx), 'how it ended nobody can tell');
    const saved = ['sets saved one by one', 'script saved in part', 'script saved and ended twice', 'script with nothing to end', 'sets saved on the way'];
    assert.deepEqual(saved.map((mark) => all(mark).map(({ tx }) => tx)), [[null, null], [null, null], [null, null], [null], [null, null, null]]);
    assert.deepEqual(endsOf('script saved and begun again'), ['', ''], 'one transaction is saved and one is not');
  });

  test('a script that saves what was open and then fails says nothing of how that transaction ended', { skip: old && 'Python 3.11 saves before every script' }, () => {
    const { tx, requestId } = at('open before a script'), script = all('script that saves it');
    assert.deepEqual([seen[requestId], tx !== null, script.length], [[1, 1, 0], true, 2]);
    assert.ok(!events.some((event) => event.t === 'tx' && event.tx === tx), 'it is saved, and the tool has seen only an error');
    assert.equal(at('after such a script').tx, null);
  });

  /** The end that is told of each transaction that the statements of this line ran in. Null: they ran in none, so they are saved at once. */
  const endsOf = (mark) => all(mark).map(({ tx }) => tx && events.filter((event) => event.t === 'tx' && event.tx === tx && /^(commit|rollback)$/.test(event.state)).map(({ state }) => state).join());

  test('an end that a script has hidden is not told, and never the one of the next transaction', { skip: old && 'Python 3.11 saves before every script' }, () => {
    assert.deepEqual(seen.ended_by_a_script, [971, 972, 973, 979, 980, 981, 982, 984, 986, 988]);
    const told = Object.fromEntries(['taken back by a script', 'script that takes it back', 'saved by a script', 'saved by the next one', 'script that begins again', 'after that script', 'before a script that stops',
      'script that stops', 'before a good script', 'good script', 'saved with a trigger', 'script with a trigger', 'saved by a release', 'script that releases it', 'released by a good script',
      'good script that releases it', 'released before a savepoint', 'script that begins with a savepoint', 'before a savepoint', 'script that goes back',
      'before a script that cannot begin', 'script that cannot begin'].map((mark) => [mark, endsOf(mark)]));
    assert.deepEqual(told, {
      'taken back by a script': [''], 'script that takes it back': ['', ''], 'saved by a script': ['commit'],
      'saved by the next one': [''], 'script that begins again': ['', ''], 'after that script': ['rollback'],
      'before a script that stops': ['rollback'], 'script that stops': ['rollback', 'rollback'],
      'before a good script': ['rollback'], 'good script': ['commit'],
      'saved with a trigger': [''], 'script with a trigger': ['', ''],
      'saved by a release': [''], 'script that releases it': ['', ''],
      'released by a good script': ['commit'], 'good script that releases it': ['rollback'],
      'released before a savepoint': [''], 'script that begins with a savepoint': ['rollback'],
      'before a savepoint': [''], 'script that goes back': ['', ''],
      'before a script that cannot begin': ['commit'], 'script that cannot begin': ['commit', 'commit'],
    });
  });

  test('of a script that is saved in one part and taken back in another nothing is told', () => {
    assert.deepEqual(seen.scripts, [990, 993, 996, 997, 998, 1000, 1007]);
    const told = Object.fromEntries(['script that begins in its middle', 'after such a begin', 'the same with an error', 'script taken back in part', 'script saved on two ways', 'script that is for nothing',
      'good script with a trigger', 'script that SQLite takes back', 'script that begins with nothing', 'script that begins twice', 'dump with an error', 'dump with an error at its end']
      .map((mark) => [mark, endsOf(mark)]));
    assert.deepEqual(told, {
      'script that begins in its middle': [''], 'after such a begin': ['rollback'], 'the same with an error': ['', ''],
      'script taken back in part': [''], 'script saved on two ways': ['commit'], 'script that is for nothing': ['rollback'],
      'good script with a trigger': [null], 'script that SQLite takes back': ['', ''],
      'script that begins with nothing': ['', ''], 'script that begins twice': ['rollback', 'rollback'],
      'dump with an error': ['rollback', 'rollback'], 'dump with an error at its end': [null, null],
    });
  });

  test('a cursor of the app is not asked for what belongs to the tool', () => {
    assert.deepEqual(seen.deaf_cursor, [[1, 2], null, [[3]], []]);
    assert.deepEqual(all('a cursor of the app').map(({ rows }) => rows), [[[1, 2]], [[3]]]);
  });

  test('rows are told once, all that the app has read, as they stand in the table', () => {
    assert.deepEqual(seen.results, [2, 3, 4, '2026-01-02 03:04:05.123000', ['hunter2'], [[0], [1]], [[[2], [3]], [[4], null]]]);
    const marks = ['with and select', 'by the library', 'texts later', 'two at once'];
    assert.deepEqual(Object.fromEntries(marks.map((mark) => [mark, at(mark).rows])), {
      'with and select': [[2, 'name 2'], [3, 'name 3'], [4, 'name 4']],
      'by the library': [['2026-01-02 03:04:05.123']],
      'texts later': [[{ omitted: true }]],
      'two at once': [[0], [1], [2], [3], [4]],
    });
    assert.equal(at('with and select').rowCount, 3);
  });

  test('of an error of the app only the kind is told', () => {
    assert.equal(seen.own_error, 'ValueError');
    assert.deepEqual(at('an error of the app').error, { code: null, message: 'ValueError' });
  });

  test('a script of 1 MB is read in no time', () => {
    const [length, seconds] = seen.large_script;
    assert.ok(length > 1_000_000 && seconds < 1, `${length} characters in ${seconds} s`);
  });

  test('a database that the tool has forgotten is offered again', () => {
    const { db } = at('before it was forgotten'), told = events.filter((event) => event.db === db);
    assert.deepEqual(told.map(({ t, text }) => text ?? t), ['database', 'select 1', 'database', 'select 2']);
  });

  test('a result that another thread finishes at the same moment is told once and harms nothing', () => {
    assert.deepEqual(seen.another_thread, [null, null]);
    const told = events.filter(({ db, tx, t }) => db === 'threads' || t === 'tx' && tx === events.find((event) => event.db === 'threads').tx);
    assert.deepEqual(told.map(({ text, state }) => state ?? text.slice(-15)), ['= 0 returning 0', '= 0 returning 1', '= 1 returning 0', '= 1 returning 1', 'commit']);
  });

  test('what an app does with its file right after it has closed it works as without the tool, also while a long question runs there', async () => {
    const heard = [], [watched, plain] = [await runPython('python/sqlite_closes.py', { old, watch: true, events: heard }), await runPython('python/sqlite_closes.py', { old })];
    assert.deepEqual(watched.seen, plain.seen);
    assert.deepEqual([watched.left, plain.left], [false, false]);
    assert.ok(Object.values(watched.waited).every((ms) => ms < 1000), JSON.stringify(watched.waited));
    for (const mode of ['delete', 'wal']) {
      assert.equal(watched.heard[`closed-${mode}`].error.code, 'SQLITE_CANTOPEN', 'it was asked once more, and then the file was gone');
      assert.deepEqual(watched.heard[`asked later-${mode} short`], { rows: [['kept']] });
    }
    assert.deepEqual(watched.heard['wrong thread-delete short'], { rows: [['kept']] }, 'the app still has it open');
    assert.ok(watched.heard['stopped too early'] < 1, `${watched.heard['stopped too early']} s`);
    assert.equal(watched.heard['written meanwhile'], 'SQLITE_BUSY', 'so the collector asks again');
    for (const code of ['SQLITE_BUSY', 'SQLITE_BUSY_RECOVERY', 'SQLITE_READONLY_ROLLBACK']) {
      assert.deepEqual([code, ...watched.heard[code]], [code, [[1]], ['SQLITE_BUSY', true, true]], 'only for a moment: the collector asks again by itself');
    }
    assert.deepEqual(watched.heard.SQLITE_READONLY, [['of SQLite', false, false], ['of SQLite', false, false]]);
    assert.deepEqual(watched.heard['turned off'], ['SQLITE_BUSY', false, false]);
    assert.deepEqual(watched.heard['locked meanwhile'], { rows: [[2]] }, 'it is asked again until the app has saved');
    const file = 'forgotten meanwhile';
    assert.deepEqual(plain.seen['forgotten-wal'].slice(0, 2), [['forgotten-wal'], [['kept']]]);
    assert.deepEqual(watched.heard[file], [[file, `${file}-shm`, `${file}-wal`], 'no such table: notes', [['kept']]], 'a question ran: what was saved last is in the log');
    assert.deepEqual(watched.heard[`${file}, later`], [[['kept']], [file]], 'the next connection of the app writes it into the file');
    assert.deepEqual(heard.filter(({ t, known }) => t === 'watching' && !known), [], 'the tool was on to the end');
  });

  test('an app can delete its file at any time after the close, while the real collector asks for the tables', async (t) => {
    const collector = await startCollector(), place = await mkdtemp(path.join(os.tmpdir(), 'but-why-python-sqlite-'));
    t.after(async () => { await collector.close(); await rm(place, { recursive: true, force: true, maxRetries: 5 }); });
    const env = { ...process.env, ...watchedEnv(collector, process.cwd()), PYTHONPATH: pythonSide, FOLDER: place };
    const { stdout, stderr } = await promisify(execFile)(await python('none', { old }), [path.resolve('test/fixtures/python/sqlite_deletes.py')], { env });
    const { asked, ...came } = JSON.parse(stdout);
    assert.deepEqual([came, stderr], [{ errors: [], left: [] }, '']);
    assert.ok(asked > 20, `${asked} questions`);
  });

  test('what SQLite does only while nobody else reads the file works as without the tool, also while a long question runs there', async () => {
    const heard = [], [watched, plain] = [await runPython('python/sqlite_alone.py', { old, watch: true, events: heard }), await runPython('python/sqlite_alone.py', { old })];
    assert.deepEqual(watched.seen, plain.seen);
    assert.ok(!Object.keys(plain.seen).some((name) => /locked|cannot/.test(JSON.stringify(plain.seen[name]))), 'nothing else is in its way');
    assert.deepEqual([watched.left, plain.left], [false, false]);
    assert.deepEqual(watched.heard, { answered: { rows: [[999999, 3]] } }, 'it was asked again after the write');
    assert.deepEqual([watched.held['the first look'], watched.held['the first look at a new journal']], [1, 3], 'the second counts twice: the pragma gives a row');
    const open = ['a long busy_timeout', 'insert in a transaction', 'insert with a transaction of Python', 'select', 'commit of nothing', 'begin immediate', 'insert, with a log',
      'commit, with a log', 'insert, usual'];
    assert.deepEqual(Object.keys(watched.held).filter((name) => !watched.held[name]), open, 'nobody else makes our questions wait');
    const outside = ['insert', 'update of no row', 'insert, a short timeout', 'insert returning', 'insert returning, half read',
      'insert returning, half read, then another query', 'create', 'alter', 'drop', 'vacuum', 'a pragma that writes', 'begin exclusive',
      'a transaction of Python that is exclusive', 'executemany', 'script', 'busy_timeout', 'busy_timeout in a script', 'journal_mode', 'journal_mode of main', 'journal_mode in a script',
      'journal_mode, to wal', 'a checkpoint', ...(old ? ['the timeout by its place'] : ['autocommit, insert']), 'the first look', 'the first look at a new journal'];
    const { closes, ...turns } = watched.turns;
    assert.deepEqual(Object.keys(turns).filter((name) => turns[name].includes(true)), outside, 'a late question gets no turn while the app has a lock on the file');
    for (const name of ['insert returning, half read', 'insert returning, half read, then another query']) {
      assert.deepEqual([turns[name].length > 1, turns[name].lastIndexOf(true)], [true, 0], `${name}: only before it begins`);
    }
    assert.deepEqual(closes, [true, false], 'neither does it at a close that ends a transaction');
    assert.deepEqual(heard.filter(({ t, known }) => t === 'watching' && !known), [], 'the tool was on to the end');
  });

  test('an app whose SQLite does not wait has none of its writes refused, while the real collector asks for the tables', async (t) => {
    const collector = await startCollector(), place = await mkdtemp(path.join(os.tmpdir(), 'but-why-python-sqlite-'));
    t.after(async () => { await collector.close(); await rm(place, { recursive: true, force: true, maxRetries: 5 }); });
    const env = { ...process.env, ...watchedEnv(collector, process.cwd()), PYTHONPATH: pythonSide, FOLDER: place };
    const { stdout, stderr } = await promisify(execFile)(await python('none', { old }), [path.resolve('test/fixtures/python/sqlite_short.py')], { env });
    const { asked, errors } = JSON.parse(stdout);
    assert.deepEqual([errors, stderr], [{ 'no timeout': [], busy_timeout: [], journal_mode: [], 'journal_mode, no timeout': [], 'a log, no timeout': [] }, '']);
    assert.ok(asked > 80, `${asked} questions`);
  });

  test('an app that never closes its file ends, wherever a thread of the tool was stopped', async (t) => {
    const collector = await startCollector(), place = await mkdtemp(path.join(os.tmpdir(), 'but-why-python-sqlite-')), program = await python('none', { old }), said = [];
    t.after(async () => { await collector.close(); await rm(place, { recursive: true, force: true, maxRetries: 5 }); });
    const env = { ...process.env, ...watchedEnv(collector, process.cwd()), PYTHONPATH: pythonSide };
    for (const how of ['held', 'clock', ...Array.from({ length: 40 }, (_, n) => String(n))]) {
      const app = promisify(execFile)(program, [path.resolve('test/fixtures/python/sqlite_ends.py'), path.join(place, `${said.length}.db`), how], { env, timeout: 15_000 });
      os.setPriority(app.child.pid, os.constants.priority.PRIORITY_LOW);
      said.push(await app.then(({ stderr }) => stderr, ({ killed, stderr }) => (killed ? `${how}: it never ended` : stderr)));
    }
    assert.deepEqual(said.filter(Boolean), []);
  });

  test('a connection that the app forgets holds nobody up, wherever Python lets go of it', async () => {
    const { stdout } = await promisify(execFile)(await python('none', { old }), [path.resolve('test/fixtures/python/sqlite_forgets.py')], { env: { ...process.env, ...watchedEnv({ url: 'http://127.0.0.1:9', token: 'x' }, process.cwd()), PYTHONPATH: pythonSide } });
    const { 'the users after forgotten': forgotten, 'the users after closed': closed, ...times } = JSON.parse(stdout);
    assert.deepEqual([forgotten, closed], [[1, { rows: [[0]] }], [1, { rows: [[0]] }]], 'it does not count as open any more');
    assert.ok(Object.values(times).every((time) => time < 0.5), JSON.stringify(times));
  });

  test('our questions get an answer while requests come quickly and each opens the file, and while the app writes without a pause', async () => {
    const came = await runPython('python/sqlite_requests.py', { old, watch: true });
    for (const [name, { value: [noValue, longestValue], long: [noLong, longest], errors, slowest }] of Object.entries(came)) {
      assert.deepEqual([noValue, noLong, errors], [[], [], []], name);
      assert.ok(longestValue < 1.5 && longest < 2.5, `${name}: a value after ${longestValue} s, a long question after ${longest} s`);
      assert.ok(slowest < 0.6, `${name}: a request took ${slowest} s`);
    }
  });

  test('the real collector gets the tables of an app that opens its file for each request', async (t) => {
    const collector = await startCollector(), place = await mkdtemp(path.join(os.tmpdir(), 'but-why-python-sqlite-')), code = `
import os, sqlite3, sys, time
for n in range(150):
    with sqlite3.connect(sys.argv[1]) as db:
        db.execute('create table if not exists notes (id integer primary key)')
        db.execute('select id from notes').fetchall()
    db.close()
    time.sleep(0.02)`;
    t.after(async () => { await collector.close(); await rm(place, { recursive: true, force: true, maxRetries: 5 }); });
    const env = { ...process.env, ...watchedEnv(collector, process.cwd()), PYTHONPATH: pythonSide };
    const ended = promisify(execFile)(await python('none', { old }), ['-c', code, path.join(place, 'shop.db')], { env }).then(() => 'the app has ended');
    const { store } = collector, add = store.add.bind(store), arrived = new Promise((resolve) => {
      store.add = (events, ...rest) => {
        for (const { t, columns } of events) if (t === 'catalog' && columns.length) resolve(columns.map(({ table, column }) => `${table}.${column}`));
        return add(events, ...rest);
      };
    });
    assert.deepEqual(await Promise.race([arrived, ended]), ['notes.id']);
    await ended;
  });

  test('a close that is broken off while it waits for a question leaves the file open', async () => {
    const code = `
import _thread, json, sqlite3, sys, time
from _but_why import asking
db = sqlite3.connect(sys.argv[1])
db.execute('pragma journal_mode = wal').fetchall()
db.execute('create table notes (id integer primary key)')
real = asking._leave
def broken(*args):
    _thread.interrupt_main()
    time.sleep(0.05)
    real(*args)
asking._leave = broken
try:
    db.close()
    sys.exit('not broken off')
except KeyboardInterrupt:
    asking._leave = real
began = time.monotonic()
answer = asking.answer({'id': '1', 'do': 'ask', 'db': next(iter(asking._sources)), 'sql': 'select count(*) from notes', 'params': [], 'keep': 0})
print(json.dumps([db.execute('select 1').fetchall(), answer, time.monotonic() - began < 1]))
db.close()`;
    const { stdout } = await promisify(execFile)(await python('none', { old }), ['-c', code, path.join(folder, 'broken off.db')], { env: { ...process.env, ...watchedEnv({ url: 'http://127.0.0.1:9', token: 'x' }, process.cwd()), PYTHONPATH: pythonSide } });
    assert.deepEqual(JSON.parse(stdout), [[[1]], { rows: [[0]] }, true]);
  });

  test('the tool hears of deleted files and yet keeps no module alive: Python ends as without it', { skip: old && 'Python 3.11 ends in another order with any module of the tool' }, async (t) => {
    const receiver = await startReceiver(), place = await mkdtemp(path.join(os.tmpdir(), 'but-why-python-sqlite-'));
    t.after(async () => { await receiver.stop(); await rm(place, { recursive: true, force: true, maxRetries: 5 }); });
    const code = `
import os, sqlite3, sys
class Last:
    def __del__(self, os=os, file=sys.argv[1] + ' too'):
        os.remove(file)
open(sys.argv[1] + ' too', 'w').close()
os.last = Last()
sqlite3.connect(sys.argv[1]).close()`;
    const said = [];
    for (const env of [{}, { ...watchedEnv(receiver, process.cwd()), PYTHONPATH: pythonSide }]) {
      const { stderr } = await promisify(execFile)(await python('none', { old }), ['-W', 'always', '-c', code, path.join(place, `${said.length}.db`)], { env: { ...process.env, ...env } });
      said.push(stderr.replace(/0x[0-9A-F]+/gi, '0x'));
    }
    assert.equal(said[1], said[0]);
  });

  test('a connection whose file was replaced is not watched any more', { skip: windows && 'Windows does not replace an open file' }, () => {
    assert.deepEqual([all('not replaced yet').length, all('replaced').length], [1, 0]);
  });
});
