import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { after, before, describe, test } from 'node:test';
import { startCollector as startRealCollector } from '../dist/collector/server.js';
import { sets } from '../scripts/python.mjs';
import { startReceiver, stopTree, until, watchedEnv } from './support/app.mjs';
import { startCollector } from './support/collector.mjs';
import { noMysql, startMysql } from './support/mysql.mjs';
import { noOldPython, noPython, python, pythonSide } from './support/python.mjs';
import { allowed } from './support/speed.mjs';

// PyMySQL and mysqlclient over a real MySQL server, with the newest Python and the oldest one.

const [fixture, outcomes, django, letters, traces, cards] = ['behaviour', 'outcomes', 'django', 'letters', 'traces', 'cards'].map((name) => `test/fixtures/python/mysql_${name}.py`);
const lines = (await readFile(fixture, 'utf8')).split('\n');
const lineOf = (mark) => {
  const line = lines.findIndex((text) => text.trimEnd().endsWith(`# ${mark}`)) + 1;
  assert.ok(line, `no "# ${mark}"`);
  return line;
};
const password = 'g3heim-Xy7', omitted = { omitted: true };

/** With the packages of their own set. As long as there is none, the Python that is named has to have both. */
const programOf = (old) => (sets.mysql ? python('mysql', { old }) : old ? process.env.BUT_WHY_PYTHON_OLD : process.env.BUT_WHY_PYTHON);

test('the sets of an executemany answer for the list of the app when the driver asks how long it is, or for one of them', { skip: noPython }, async () => {
  const code = 'import sys\nsys.path.append(sys.argv[1])\nfrom _but_why.mysql import _Many\nsets = _Many(None, None, None, "insert into t values (%s)", [(1,), (2,)])\nprint(len(sets), sets[1], sets[-1], bool(sets))';
  const child = spawn(process.env.BUT_WHY_PYTHON, ['-c', code, pythonSide]);
  let out = '';
  for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (part) => { out += part; });
  await once(child, 'close');
  assert.equal(out.trim(), '2 (2,) (2,) True');
});

describe('PyMySQL and mysqlclient', { skip: noPython || noMysql }, () => {
  let mysql;
  before(async () => {
    mysql = await startMysql();
    await mysql.sql(`create user 'anna'@'%' identified by '${password}'`);
    await mysql.sql("grant all on *.* to 'anna'@'%'");
    await mysql.sql("create user 'plain'@'%' identified by ''");
    await mysql.sql("grant all on *.* to 'plain'@'%'");
  });
  after(() => mysql?.stop());

  /** Runs the behaviour file, or what `args` say. `collector`: watched by it. `use`: what to do while the app stays, before it ends. */
  async function run(driver, { old, collector, env, use, args = [fixture] } = {}) {
    const watched = collector ? { ...watchedEnv(collector, process.cwd()), PYTHONPATH: pythonSide } : {};
    const child = spawn(await programOf(old), ['-X', 'utf8', ...args], { env: { ...process.env, DRIVER: driver, PORT: String(mysql.port), PASSWORD: password, ...(use && { STAY: '1' }), ...env, ...watched } });
    const said = { stdout: '', stderr: '' }, gone = once(child, 'close');
    let code;
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (part) => { said[name] += part; });
    try {
      if (use) {
        await until(() => child.exitCode !== null || said.stdout.includes('\n'), 'the end of the steps');
        await use(said.stdout);
      }
      child.stdin.end();
      [code] = await gone;
    } finally {
      await stopTree(child);
    }
    assert.equal(said.stderr, '');
    assert.equal(code, 0, `the app has died, its code is ${code}`);
    return JSON.parse(said.stdout);
  }

  for (const [driver, name] of [['pymysql', 'PyMySQL 1.2.4'], ['MySQLdb', 'mysqlclient 2.3.2']]) for (const [version, old, skip] of [['3.15', false, false], ['3.11', true, noOldPython]]) describe(`${name}, Python ${version}`, { skip }, () => {
    const isPure = driver === 'pymysql', events = [];
    let plain, seen, place;
    before(async () => {
      place = `python mysql://anna@127.0.0.1:${mysql.port}`;
      plain = await run(driver, { old });
      const collector = await startReceiver(events);
      try {
        seen = await run(driver, { old, collector });
      } finally {
        await collector.stop();
      }
    });

    const queries = () => events.filter(({ t }) => t === 'sql');
    const all = (mark) => {
      const line = lineOf(mark);
      return queries().filter(({ site, stack }) => [site, ...stack ?? []].some((place) => place?.file === fixture && place.line === line));
    };
    const at = (mark) => {
      const found = all(mark);
      assert.equal(found.length, 1, `one event of "${mark}"`);
      return found[0];
    };
    /** What the transaction of this statement did, in the order of the events. */
    const txOf = (mark) => {
      const { tx } = at(mark);
      return tx && events.filter((event) => event.tx === tx).map(({ t, text, state, savepoint }) => (t === 'sql' ? text.match(/'(.*?)'/)?.[1] ?? text : savepoint ? `${state} ${savepoint}` : state));
    };
    const fromOf = ({ fields }) => fields.map(({ from }) => (from ? `${from.schema}.${from.table}.${from.column}` : null));

    test('the app sees the same as without the tool: values, errors, warnings and the state of its cursors', () => {
      for (const step of Object.keys(plain)) assert.deepEqual(seen[step], plain[step], step);
      assert.deepEqual(events.filter(({ t }) => t === 'watching'), [{ t: 'watching', name, known: true }]);
    });

    test('a write: its text as the collector reads it, its values, the number of rows and of the first new one', () => {
      const shown = ({ text, params, rowCount, newId = null, warned = false }) => [text, params, rowCount, newId, warned];
      assert.deepEqual(shown(at('insert')), ['insert into notes (name, n) values (?, ?)', ['one', 1], 1, '1', false]);
      assert.deepEqual(shown(at('two rows')), ['insert into notes (name, n) values (?, ?), (?, ?)', ['two', 2, 'three', 1], 2, '2', false]);
      assert.deepEqual(shown(at('same value')), ['update notes set n = 1 where name = ?', ['one'], 1, null, false], 'the row stands as the statement says');
      assert.deepEqual(['update none', 'upsert of nothing', 'upsert', 'ignore', 'delete'].map((mark) => shown(at(mark)).slice(2)), [[0, null, false], [1, null, false], [2, null, false], [0, null, true], [1, null, false]]);
      assert.deepEqual([at('straight').rowCount, typeof at('straight').newId], [1, 'string'], 'over the connection itself');
      for (const event of [at('insert'), at('same value')]) {
        assert.deepEqual([event.dialect, event.via, event.packed, event.error, event.truncated, event.fields, event.rows, event.tx, event.unread], ['mysql', null, true, null, false, [], [], null, undefined]);
        assert.deepEqual(event.site, { file: fixture, line: event.stack[0].line });
      }
      assert.deepEqual(all('wrong count'), [], 'it never went out');
    });

    test('a read: its columns, its rows and where they come from', () => {
      const shown = ({ text, params, fields, rows, rowCount }) => [text, params, fields.map(({ name }) => name), rows, rowCount];
      assert.deepEqual(shown(at('named')), ['select id, name as title, n + 1 from notes where name = ?', ['one'], ['id', 'title', 'n + 1'], [[1, 'one', 3]], 1]);
      assert.deepEqual(shown(at('without values')), ["select name from notes where name like 'o%'", [], ['name'], [['one']], 1]);
      assert.deepEqual(shown(at('two signs')).slice(0, 2), ["select n from notes where name like 'o%' and id = ?", [1]]);
      assert.deepEqual(shown(at('list')), ['select id from notes where id in (?, ?) order by id', [1, 2], ['id'], [[1], [2]], 2]);
      assert.deepEqual(shown(at('no rows')).slice(2), [['id'], [], 0]);
      assert.deepEqual(shown(at('bytes')), ["select 'as bytes'", [], ['as bytes'], [['as bytes']], 1]);
      assert.deepEqual([at('250 rows').rows.length, at('250 rows').truncated, at('250 rows').rowCount], [200, true, 250]);
      assert.deepEqual(shown(at('dicts')).slice(2), [['id', 'name', 'id'], [[1, 'one', 1]], 1]);
      if (isPure) assert.deepEqual(shown(at('one value')).slice(0, 2), ['select ?', ['alone']]);
      const places = [['named', ['app.notes.id', 'app.notes.name', null]], ['dicts', ['app.notes.id', 'app.notes.name', 'app.notes.id']], ['back', ['app.notes.id', 'other.notes.id']], ['subquery', [null]]];
      for (const [mark, from] of places) assert.deepEqual([fromOf(at(mark)), at(mark).unread], isPure ? [from, undefined] : [from.map(() => null), true], mark);
    });

    test('a cursor that does not store its rows is left alone, its writes are told', () => {
      assert.deepEqual(all('not stored'), []);
      assert.deepEqual([at('insert not stored').rowCount, at('after it').rows], [1, [[1]]]);
    });

    test('values as MySQL gets and gives them', () => {
      assert.deepEqual(at('values').params, [1, 1.5, '1.50', null, 'ş', { omitted: true, hex: '017f' }, '2026-01-02', '-01:59:59.999995', '03:04:05', '1152921504606846976', omitted]);
      assert.deepEqual(at('kinds').rows, [['2026-07-27 23:30:00.500000', '2026-07-27', '-26:03:04.50', { omitted: true, was: { host: 'a', list: [1] } }, { omitted: true, was: ['alone'] }, { omitted: true, hex: '01ff' }, '2.50',
        '1152921504606846976', { omitted: true, hex: '05' }, 0.1]]);
      assert.deepEqual(at('zone is dropped').params, ['2026-01-02 03:04:05.678000'], 'the driver does not send it');
      assert.deepEqual(at('text with a zone').params, [omitted], 'MySQL moves it into the zone of the session');
    });

    test('what a converter of the app has made is not told', () => {
      assert.deepEqual([at('own converters').params, at('own converters').rows], [[omitted], [[omitted, omitted, '3.0 TL']]]);
      assert.deepEqual(at('changed values').rows, [Array(5).fill(omitted)], 'the table holds something else');
      assert.deepEqual(at('converters of Django').rows, [['03:04:05.5', '2.50', '1152921504606846976', '2026-07-27', isPure ? omitted : 'four']], 'Django reads the times itself, and mysqlclient every text');
    });

    test('a date that Python does not know is not told as NULL', () => {
      assert.deepEqual(at('zeros').rows, [isPure ? ['0000-00-00 00:00:00', '0000-00-00', '2026-05-00'] : [omitted, omitted, omitted]]);
      assert.deepEqual(at('no date').rows, [[null]]);
      assert.deepEqual(at('zeros in a list').rows, [isPure ? ['2026-05-00', '0000-00-00'] : [null, omitted], [null, '2026-07-01']], 'most of them have no date, and nobody can tell which');
    });

    test('a list of long documents does not hold up the app: only the first ones are looked through', () => {
      const { rows, rowCount } = at('documents');
      assert.deepEqual([rows.length, rowCount, rows[0][0]], [100, 100, { omitted: true, was: { token: 'x'.repeat(2_000) } }]);
      assert.deepEqual(rows.at(-1), [{ omitted: true, cut: true }]);
      assert.ok(rows.filter(([doc]) => doc.was).length < 30);
      assert.ok(at('one long document').rows[0][0].was);
      assert.deepEqual(at('a document that is too long').rows, [[{ omitted: true, was: { a: 1 } }], [{ omitted: true, cut: true }], [{ omitted: true, was: { a: 3 } }]], 'what nobody reads takes no time');
    });

    test('errors have the names of MySQL, and take nothing else with them', () => {
      const failed = (mark) => [at(mark).error.code, at(mark).error.message, at(mark).rowCount];
      assert.deepEqual(failed('same key'), ['ER_DUP_ENTRY', "Duplicate entry 'one' for key 'notes.name'", null]);
      assert.deepEqual(['not SQL', 'no column', 'no table', 'without a name', 'no savepoint'].map((mark) => failed(mark)[0]), ['ER_PARSE_ERROR', 'ER_BAD_FIELD_ERROR', 'ER_NO_SUCH_TABLE', '3141', '1305']);
      assert.deepEqual([at('deadlock').error.code, at('deadlock').tx, txOf('taken back').at(-1)], ['ER_LOCK_DEADLOCK', at('taken back').tx, 'rollback']);
      assert.notEqual(at('after the deadlock').tx ?? '', at('taken back').tx);
      assert.ok(at('after the deadlock').tx);
    });

    test('an error that is not in UTF-8 does not end the app, and is told by its number', async () => {
      const heard = [], alone = await run(driver, { old, args: [letters] }), collector = await startReceiver(heard);
      assert.deepEqual(await run(driver, { old, collector, args: [letters] }).finally(collector.stop), alone);
      assert.deepEqual(heard.filter(({ t }) => t === 'watching').map(({ known }) => known), [true]);
      const told = heard.filter(({ t, error }) => t === 'sql' && error).map(({ error }) => error);
      const codes = ['ER_DUP_ENTRY', 'ER_DUP_ENTRY', 'ER_DUP_ENTRY', 'ER_BAD_FIELD_ERROR', 'ER_BAD_FIELD_ERROR', 'ER_PARSE_ERROR', '1644', 'ER_BAD_FIELD_ERROR', 'ER_DUP_ENTRY'];
      assert.deepEqual(told.map(({ code }) => code), [...codes, ...codes, ...codes]);
      if (isPure) return;
      assert.ok(heard.some(({ text }) => text === "insert into p values ('Şule')"));
      // mysqlclient has lost the message. The name of the error stands for it.
      assert.deepEqual([...new Set(told.map(({ message }) => message))].toSorted(), ['IntegrityError', 'OperationalError', 'ProgrammingError']);
    });

    test('an error page shows no step of the tool, and a traceback says which ones are of the tool', async () => {
      const heard = [], bare = await run(driver, { old, args: [traces] }), collector = await startReceiver(heard);
      const watched = await run(driver, { old, collector, args: [traces] }).finally(collector.stop);
      assert.deepEqual(heard.filter(({ t }) => t === 'watching').map(({ known }) => known), [true]);
      assert.deepEqual(Object.keys(watched), ['connection', 'query', 'query without a cursor', 'sets', 'sets of the app', 'whether there are sets', 'converter of the app', 'database', 'next result']);
      const isOurs = ([file]) => file === '<but_why/mysql.py, passed over like importlib._bootstrap>';
      for (const [name, { page, python: all, error }] of Object.entries(watched)) {
        assert.deepEqual([name, page, error], [name, bare[name].page, bare[name].error]);
        assert.ok(all.some(isOurs), name);
        assert.deepEqual(all.filter((frame) => !isOurs(frame)), bare[name].python, name);
      }
    });

    test('transactions: of the connection, of its setting and of the SQL', () => {
      assert.deepEqual(txOf('committed'), ['kept', 'commit']);
      assert.deepEqual(txOf('rolled back'), ['gone', 'rollback']);
      assert.deepEqual(txOf('before table'), ['before table', 'commit'], 'a new table ends it');
      assert.ok(events.findIndex(({ t, tx }) => t === 'tx' && tx === at('before table').tx) < events.indexOf(at('table')));
      assert.deepEqual([at('table').tx, at('alone').tx], [null, null]);
      assert.deepEqual(txOf('before autocommit'), ['before autocommit', 'commit']);
      assert.deepEqual(txOf('begun'), ['begun', 'commit']);
      assert.deepEqual(txOf('by text'), ['by text', 'savepoint halfway', 'half', 'rollback-to halfway', 'release halfway', 'commit']);
      assert.equal(at('by text').tx, at('in savepoint').tx);
      assert.deepEqual(txOf('by setting'), ['savepoint first_of_all', 'by setting', 'commit']);
      assert.deepEqual(txOf('read'), ['select count(*) from notes', 'commit']);
      assert.deepEqual(txOf('closed'), ['closed', 'rollback']);
      assert.deepEqual(txOf('forgotten'), ['forgotten', 'rollback']);
      assert.ok(queries().every(({ text, error }) => error || !/^\s*(?:begin|commit|start|savepoint|rollback|release)\b/i.test(text)), 'such a word alone is no query');
    });

    test('what became of a transaction is told only if it is sure', async () => {
      const heard = [], collector = await startReceiver(heard);
      const found = await run(driver, { old, collector, args: [outcomes] }).finally(collector.stop);
      const told = (name) => {
        const place = heard.findIndex(({ t, text, params }) => t === 'sql' && /\binsert into (?:w|old)\b/.test(text) && (text.includes(`'${name}'`) || params.includes(name)));
        const { tx } = heard[place], of = (state) => heard.filter((event) => event.t === 'tx' && event.tx === tx && event.state === state);
        for (const back of of('rollback-to')) {              // as in the collector: the newest savepoint of that name counts
          const set = of('savepoint').findLast((event) => event.savepoint === back.savepoint && heard.indexOf(event) < heard.indexOf(back));
          if (heard.indexOf(back) > place && (!set || heard.indexOf(set) < place)) return set ? 'rollback' : null;
        }
        const end = heard.find((event) => event.t === 'tx' && event.tx === tx && ['commit', 'rollback'].includes(event.state));
        return tx === null ? 'commit' : end?.state ?? null;
      };
      assert.deepEqual(heard.filter(({ t }) => t === 'watching').map(({ known }) => known), [true]);
      const wrong = found.filter(([name, isSaved]) => ![isSaved ? 'commit' : 'rollback', null].includes(told(name)));
      assert.deepEqual(wrong.map(([name]) => `${name}: told as ${told(name)}`), []);
      const unknown = ['begin to commit in one text', 'xa commit', 'xa rollback', 'prepared commit', 'prepared rollback', 'procedure that begins', 'procedure that commits', 'unlock tables', 'reset persist',
        'lock instance', 'unlock instance', 'begin after it in one text', 'commit last in one text', 'autocommit last in one text', 'table that cannot be', 'table that is there',
        'procedure that commits and fails', 'procedure that takes back and fails', 'commit without an answer', 'commit as a text without an answer', 'table without an answer',
        'table and the patience of the app', 'lock that does not come',
        // The server warns that it could not take back everything, and nobody says what.
        'temporary table', 'table without transactions', 'table without transactions, rollback as a text', 'table without transactions, back to a savepoint',
        // Nobody can tell which savepoint this was.
        'savepoint behind it in one text', 'savepoint in quotes', 'savepoint with an accent', 'savepoint that another one has replaced', 'savepoint that another one may have replaced',
        // Nor how the server reads the name.
        'read in latin1', 'read in latin1, results in utf8mb4', 'read in latin1, in one text with the results', 'read in latin1, in one text with names', 'read as a variable says',
        'read as a prepared text says', 'read as the server has it', 'read in latin1 by another word', isPure ? 'read in latin1 from the start' : 'read in hp8',
        'savepoint that fails in the app', 'way back that fails in the app', 'savepoint that an older library hides',
        'before the savepoint and the lock',
        // A setting of the server says whether the lock has ended the transaction, and then this write was alone.
        'after the lock that does not come, begun', 'lock, then a commit without an answer', 'lock, then tables are flushed'];
      // PyMySQL hears from the server whether a transaction is open.
      const known = isPure ? ['after the lock that does not come, begun', 'procedure that begins', 'unlock tables', 'reset persist', 'lock instance', 'unlock instance'] : [];
      assert.deepEqual(found.map(([name]) => name).filter((name) => told(name) === null).sort(), unknown.filter((name) => !known.includes(name)).sort());
      const isSet = ({ tx, savepoint }, i) => heard.slice(0, i).some((event) => event.state === 'savepoint' && event.tx === tx && event.savepoint === savepoint);
      assert.deepEqual(heard.filter((event, i) => event.state === 'rollback-to' && !isSet(event, i)), [], 'else the collector says that its history was full');
    });

    test('Django tells the same over both, also when PyMySQL stands in the place of mysqlclient', async () => {
      const heard = [], collector = await startReceiver(heard);
      const seen = await run(driver, { old, collector, args: [django] }).finally(collector.stop);
      assert.deepEqual(seen, [1, '12345678901234567.89', '2026-07-01 10:00:00+00:00', '03:04:05', true, { a: [1] }]);
      const of = (start) => heard.find(({ t, text }) => t === 'sql' && text.startsWith(start)), values = ['12345678901234567.89', '2026-07-01 10:00:00', '2026-07-01'];
      const insert = of('INSERT INTO `trip`'), select = of('SELECT `trip`'), update = of('UPDATE `trip`');
      assert.deepEqual([insert.params, insert.newId, insert.rowCount], [['one', ...values, '03:04:05.000000', 1, '{"a": [1]}'], '1', 1]);
      assert.deepEqual([select.params, select.rows], [[1], [[1, 'one', values[0], values[1], values[2], '03:04:05.000000', 1, { omitted: true, was: { a: [1] } }]]]);
      assert.deepEqual([update.params, update.rowCount], [['two', ...values, '03:04:05.000000', 1, '{"a": [1]}', 1], 1]);
      assert.deepEqual(heard.filter(({ t, tx }) => t === 'tx' && tx === insert.tx).map(({ state }) => state), ['commit']);
    });

    test('the library is announced when it is loaded, and one that is built in another way does not end the tool', async () => {
      const heard = [], collector = await startReceiver(heard);
      await run(driver, { old, collector, args: ['-c', `import ${driver}; print(1)`] });
      assert.deepEqual(heard.splice(0), [{ t: 'watching', name, known: true }]);
      const parts = ['-c', `import json, ${driver}; print(json.dumps([hasattr(${driver}, name) for name in ('connections', 'converters', 'cursors')]))`];
      assert.deepEqual(await run(driver, { old, collector, args: parts }), await run(driver, { old, args: parts }), 'what the app forgets to load is missing with the tool too');
      heard.length = 0;
      await run(driver, { old, collector, args: ['-c', `
import os, types
import ${driver}.connections as connections
con = connections.Connection(host='127.0.0.1', port=int(os.environ['PORT']), user='anna', password=os.environ['PASSWORD'])
connections.VERSION_STRING = '99'
if not ${isPure ? 'True' : 'False'}:
    import MySQLdb.release
    MySQLdb.release.__version__ = '99'
class Connection:
    Error = connections.Connection.Error
connections.Connection = Connection
from _but_why import mysql
mysql.watch(connections)
con.cursor().execute('select 1')
print(1)`] }).finally(collector.stop);
      assert.deepEqual(heard.filter(({ t }) => t === 'watching').map(({ name, known }) => [name, known]), [[name, true], [name.replace(/ .*/, ' 99'), false]]);
      assert.deepEqual(heard.filter(({ t }) => t === 'sql').map(({ text }) => text), ['select 1']);
    });

    test('a database that was forgotten after many others is offered again', async () => {
      const heard = [], collector = await startReceiver(heard);
      await run(driver, { old, collector, args: ['-c', `
import os
import ${driver}
con = ${driver}.connect(host='127.0.0.1', port=int(os.environ['PORT']), user='anna', password=os.environ['PASSWORD'])
con.cursor().execute('select 1')
con.cursor().execute('select 2')
from _but_why import asking
for n in range(asking.DATABASES):
    asking.offer(f'other {n}', {}, None, None)
con.cursor().execute('select 3')
print(1)`] }).finally(collector.stop);
      assert.deepEqual(heard.flatMap(({ t, db, text }) => (t === 'sql' ? text : t === 'database' && db.startsWith(place) ? t : [])), ['database', 'select 1', 'select 2', 'database', 'select 3']);
    });

    test('executemany is one event for each set, also when the driver makes one statement of them', () => {
      const shown = (mark) => all(mark).map(({ params, rowCount, newId = null, error }) => [params, rowCount, newId, error?.code ?? null]);
      assert.deepEqual(shown('bulk'), [[['a', 1], null, '1', null], [['b', 2], null, null, null], [['c', 3], null, null, null]]);
      assert.equal(all('bulk')[0].text, 'insert into sets (name, n) values (?, ?)');
      assert.deepEqual(['bulk', 'bulk fails', 'bulk leaves one out'].map((name) => all(name).map(({ even }) => even)), [[true, true, true], [undefined, undefined], [undefined, undefined]], 'as many rows as sets');
      assert.deepEqual(shown('loop'), [[[1, 'a'], 1, null, null], [[5, 'b'], 1, null, null], [[5, 'nobody'], 0, null, null]]);
      assert.deepEqual(shown('upserts'), [[['c', 1], null, null, null], [['d', 1], null, null, null]]);
      assert.deepEqual(shown('split').map(([params]) => params[0]), ['e', 'f', 'g', 'h', 'i']);
      assert.deepEqual(shown('split').filter(([, , newId]) => newId).map(([[name]]) => name), ['e', 'i'], 'the first one of each statement');
      assert.deepEqual(shown('bulk fails'), [[['j', 1], null, null, 'ER_DUP_ENTRY'], [['a', 1], null, null, 'ER_DUP_ENTRY']]);
      assert.deepEqual(shown('loop fails').map(([params, rowCount, , code]) => [params, rowCount, code]), [[['k'], 1, null], [['a'], null, 'ER_DUP_ENTRY']]);
      assert.deepEqual(shown('bulk leaves one out'), [[['a', 1], null, null, null], [['m', 1], null, null, null]], 'nobody knows which one has the new number');
      assert.deepEqual([shown('broken bulk').length, shown('broken loop').length, shown('empty').length], [0, 1, 0]);
      assert.deepEqual(shown('bulk of a queue'), [[['q', 1], null, '219', null], [['r', 2], null, null, null]], 'empty after the walk, and nobody may ask it then');
      assert.deepEqual(shown('bulk of a queue fails'), [[['s', 1], null, null, 'ER_DUP_ENTRY'], [['a', 1], null, null, 'ER_DUP_ENTRY']]);
      assert.deepEqual(shown('bulk of a queue fails in the app'), []);
      assert.deepEqual([all('201 sets').length, all('201 sets').at(-1).params], [200, [199]]);
      if (!isPure) assert.deepEqual([shown('in one text').map(([params, rowCount]) => [params[1], rowCount]), shown('in one text fails')], [[['a', null], ['b', null], ['c', null]], []]);
      if (!isPure) assert.deepEqual(shown('a queue in one text').map(([params, rowCount]) => [params[1], rowCount]), [['a', null], ['b', null]]);
      assert.deepEqual(events.filter(({ t }) => t === 'dropped'), Array(isPure ? 1 : 2).fill({ t: 'dropped', requestId: null }));
    });

    test('a `set` counts for its own connection, as the server reads it', () => {
      const told = all('what it has set').map(({ rows: [[client, connection, results, zone]], charset, db }) => [client, connection, results, zone, charset, db.split(' in ')[1]]);
      assert.deepEqual(told, [
        ['utf8mb4', 'utf8mb4', 'utf8mb4', '+06:30', undefined, '+06:30'],
        ['utf8mb4', 'utf8mb4', 'utf8mb4', '+06:30', undefined, '+06:30'],
        ['utf8mb4', 'utf8mb4', 'utf8mb4', '+06:30', undefined, '+06:30'],
        ['utf8mb4', 'utf8mb4', 'utf8mb4', '+01:00', undefined, '+01:00'],
        ['latin1', 'latin1', 'latin1', '+02:00', 'unknown', '+02:00'],
        ['utf8mb4', 'utf8mb4', 'utf8mb4', '+02:00', undefined, '+02:00'],
        ['utf8mb4', 'utf8mb4', 'latin1', '+03:00', 'latin1', '+03:00'],
        ['utf8mb4', 'utf8mb4', 'utf8mb4', '+03:00', 'unknown', '+03:00'],
        ['utf8mb4', 'utf8mb4', 'utf8mb4', '+04:00', undefined, 'unknown'],
        ['utf8mb3', 'latin1', 'utf8mb4', '+05:00', undefined, '+05:00'],
        ['utf8mb4', 'utf8mb4', 'utf8mb4', 'SYSTEM', undefined, undefined],
      ]);
      assert.equal(at('behind a prepared text').charset, 'unknown');
      assert.deepEqual([at('in a database called names').charset, at('in a database called names').db], [undefined, `${place}/names`]);
      assert.deepEqual(['a letter and a long text', 'a sign and a long text', 'a sign under a name', 'a sign in the text'].map((mark) => [at(mark).warned, at(mark).charset]), ['utf8mb3', 'unknown', 'unknown', 'unknown'].map((charset) => [true, charset]));
      // The server warns when one of the letters has no place in the character set of the connection, also for many sets in one text.
      assert.deepEqual(['all letters arrive', 'letters get lost', 'letters perhaps get lost'].map((mark) => all(mark).map(({ charset }) => charset)), [undefined, 'unknown', 'unknown'].map((charset) => [charset, charset]));
    });

    test('several statements in one text, and a procedure', () => {
      const { text, params, rowCount, rows, error } = at('several');
      assert.deepEqual([text, params, rowCount, rows, error], ["insert into notes (name) values ('several'); select ? as a; select 2 as b", ['one'], null, [], null]);
      assert.deepEqual(all('called').map(({ text, rows, rowCount }) => [text.split(' ')[0], rows, rowCount]), [['SET', [], null], ['CALL', [[5]], null]]);
      assert.deepEqual(all('second fails').map(({ error, rowCount }) => [error?.code ?? null, rowCount]), [[null, null], ['ER_PARSE_ERROR', null]]);
      assert.deepEqual([at('one with its end').rows, at('one with its end').rowCount], [[[3]], 1]);
      assert.deepEqual([at('after several').ownPath, fromOf(at('after several')), at('after several').db], [true, [null], `${place}/app in +05:00`], 'what a later statement has made and set');
      assert.deepEqual([at('after one that never ran').rows, at('after one that never ran').db], [[['+05:00']], `${place}/app in unknown`]);
      assert.deepEqual(['zone in backticks', 'zone of all others'].map((mark) => [at(mark).rows[0][0], at(mark).db]), Array(2).fill(['+03:00', `${place}/app in +03:00`]));
      assert.deepEqual(all('results in latin1').map(({ charset }) => charset), ['latin1', 'latin1', 'unknown'], 'a `?` can stand for another letter there');
    });

    test('the name of a database has the server, the user and what the app has set for its session', () => {
      const named = { 'zone of the start': '/app in +05:30', 'as the server': '/app', 'sets the zone': '/app', 'in a zone': '/app in +03:00', 'in a mode': '/app in +03:00 in a mode of its own', other: '/other in +03:00 in a mode of its own' };
      for (const [mark, end] of Object.entries(named)) assert.equal(at(mark).db, place + end, mark);
      const told = (db) => events.find((event) => event.t === 'database' && event.db === place + db);
      const same = { t: 'database', dialect: 'mysql', isMaria: false, ownSteps: false };
      assert.deepEqual(told('/app'), { ...same, db: `${place}/app`, database: 'app', zone: null, ownMode: false });
      assert.deepEqual(told('/app in +03:00'), { ...same, db: `${place}/app in +03:00`, database: 'app', zone: '+03:00', ownMode: false });
      assert.deepEqual(told(named.other), { ...same, db: place + named.other, database: 'other', zone: '+03:00', ownMode: true });
      assert.ok(events.indexOf(told('/app in +03:00')) < events.indexOf(at('in a zone')), 'before the first query there');
      for (const event of queries()) assert.ok(events.findIndex(({ t, db }) => t === 'database' && db === event.db) < events.indexOf(event), event.db);
      assert.deepEqual([at('few letters').charset, at('all letters').charset, at('few letters').db], ['latin1', undefined, `${place}/app in a mode of its own`]);
    });

    test('the collector hears again of a database whose tables have changed', () => {
      const next = (mark) => events.slice(events.indexOf(at(mark)) + 1).find(({ t }) => t === 'sql' || t === 'database');
      assert.deepEqual([next('table').t, next('table').db, next('alter').t, next('temporary').t], ['database', `${place}/app`, 'database', 'sql']);
    });

    test('a temporary table hides the real one from this connection alone', () => {
      assert.deepEqual(['before temporary', 'temporary', 'in temporary', 'from temporary', 'beside temporary'].map((mark) => at(mark).ownPath), [undefined, undefined, true, true, undefined]);
      assert.deepEqual(fromOf(at('from temporary')), [null]);
    });

    test('a connection that the app opens again is a new one', { skip: !isPure && 'mysqlclient cannot do that' }, () => {
      assert.deepEqual(txOf('lost'), ['lost', '+01:00', 'select 1', 'rollback']);
      assert.deepEqual([all('connected again').at(-1).db, all('connected again').at(-1).rows], [`${place}/app`, [[2]]]);
    });

    test('the collector can ask there, over a connection of our own that only reads', async (t) => {
      const collector = await startCollector(t), db = `${place}/app`, answers = [];
      const ask = async (sql, params = [], keep = 0) => collector.ask({ do: 'ask', db, sql, params, keep });
      await mysql.sql("set global log_output = 'TABLE'");
      await run(driver, { old, collector, async use() {
        await until(() => collector.events.some((event) => event.t === 'database' && event.db === db), 'the database');
        await mysql.sql('set global general_log = 1');
        answers.push(await ask("select id, cast(name as char), 1.50, null, x'41', '%s ş' from notes where name = ? and id = cast(? as signed)", ['one', '1']));
        await mysql.sql('set global general_log = 0');
        answers.push(await ask("insert into notes (name) values ('by the tool')"), await ask('select nothing from notes'), await ask('select * from nothing'), await ask("show variables where variable_name = 'port'"));
        answers.push(...await Promise.all([ask('select connection_id()', [], 500), ask('select connection_id()', [], 500)]));
        await mysql.sql(`alter user 'anna'@'%' identified by '${password}-new'`);
        await new Promise((resolve) => { setTimeout(resolve, 700); });                 // no connection is kept that long
        answers.push(await ask('select 1'));
      } }).finally(async () => {
        await mysql.sql(`alter user 'anna'@'%' identified by '${password}'`);
        await mysql.sql('set global general_log = 0');
      });
      const [rows, write, column, table, shown, first, second, refused] = answers;
      assert.deepEqual(rows, { rows: [['1', 'one', '1.50', null, 'A', '%s ş']] });
      assert.deepEqual([write, column, table].map(({ error }) => error.code), ['25006', '42703', '42P01']);
      assert.deepEqual(shown, { rows: [['port', String(mysql.port)]] });
      assert.deepEqual(first, second, 'one connection for both');
      assert.equal(refused.error.code, '28000');
      assert.doesNotMatch(JSON.stringify([answers, collector.events]), /g3heim|'anna'/);
      const [log] = await mysql.sql("select thread_id as id, convert(argument using utf8mb4) as text from mysql.general_log where command_type = 'Query' order by event_time");
      const own = log.findLast(({ text }) => text.startsWith('select /*+')).id, texts = log.filter(({ id }) => id === own).map(({ text }) => text);
      assert.deepEqual(texts.slice(texts.indexOf('set session wait_timeout = 2')).map((text) => text.slice(0, 48)), ['set session wait_timeout = 2', 'start transaction read only', 'select /*+ max_execution_time(1800) */ id, cast(', 'commit']);
    });

    test('a catalog of the database gets to the real collector', async (t) => {
      const collector = await startRealCollector();
      t.after(() => collector.close());
      await run(driver, { old, collector, async use() {
        const { catalog } = await until(() => [...collector.store.databases.values()].find((one) => one.db === `${place}/app` && one.catalog), 'the catalog', allowed(60_000));     // three attempts in a row without a free port take longer than 20 s
        assert.deepEqual([catalog.name, catalog.columns.filter(({ schema, table }) => schema === 'app' && table === 'notes').map(({ column }) => column)], ['app', ['id', 'name', 'n']]);
      } });
    });

    test('the card tells no letters that the server has read otherwise', async (t) => {
      const collector = await startRealCollector(), told = [];
      t.after(() => collector.close());
      const card = async (id, text) => (await fetch(`${collector.url}/api/card`, { method: 'POST', headers: { authorization: `Bearer ${collector.token}` },
        body: JSON.stringify({ requestIds: [id], shown: { text }, lang: 'en' }) })).json();
      const held = Object.fromEntries(await run(driver, { old, collector, args: [cards], async use(said) {
        for (const [i, [name]] of JSON.parse(said).entries()) {
          const then = async (text) => (await until(async () => { const { later } = await card(`read ${i + 1}`, `${text} ${i + 1}`); return later?.length && later; }, `the write of ${name}`))[0].value;
          told.push([name, await then('letters'), await then('plain')]);
        }
      } }));
      const alike = ['the three steps of many apps', 'a mode and names from the start', 'all three in one text', 'a zone and names', 'the client alone', 'charset', 'a variable of the app', 'a variable that is kept', 'the last one counts',
        'utf8, and a warning', 'a warning', 'a warning, and the connection in utf8'];
      const perhaps = ['as the server has it', 'latin1 in another word', 'a database in latin1', 'a connection in latin1', 'a collation of latin1', 'a sign that utf8 does not have',
        'a sign, and both in utf8', 'a sign, and the connection in utf8', 'an older server'];
      const otherwise = ['latin1, and results in utf8mb4', 'latin1 in backticks', 'a variable', 'a prepared text', 'utf8, and the library in latin1', 'a part that never ran', isPure ? 'from the start, in bytes' : 'another user'];
      assert.deepEqual(told.filter(([name, value]) => value !== undefined && value !== held[name]).map(([name, value]) => `${name}: ${value} for ${held[name]}`), []);
      assert.deepEqual(told, [['as it comes', 'ş', 'new'], ['utf8', 'ş', 'new'], ...otherwise.map((name) => [name, undefined, 'new']), ...alike.map((name) => [name, 'ş', 'new']), ...perhaps.map((name) => [name, undefined, 'new'])]);
      // The server has read the letter as it was written, and then it had no place for it.
      assert.deepEqual(perhaps.map((name) => held[name]), ['ş', 'ÅŸ', '?', '?', '?', '????', '????', '?', '?']);
    });

    test('a question to a server that stays silent ends by itself, and at once when the tool gives it up', async (t) => {
      let isSilent = false;
      const proxy = net.createServer((near) => {
        const far = net.connect(mysql.port, '127.0.0.1');
        for (const [from, to] of [[near, far], [far, near]]) from.on('data', (data) => isSilent || to.write(data)).on('error', () => {}).on('close', () => to.destroy());
      }).listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      t.after(() => proxy.close());
      const ends = async (wait) => {
        isSilent = false;
        const child = spawn(await programOf(old), ['-X', 'utf8', '-X', 'dev', '-c', `
import sys, threading, time
from importlib import import_module
sys.path.insert(0, sys.argv[2])
from _but_why import mysql
library = mysql.${isPure ? '_PyMySQL' : '_Mysqlclient'}(import_module('${driver}.connections'))
settings = {'host': '127.0.0.1', 'port': ${proxy.address().port}, 'user': 'anna', 'password': sys.argv[1]}
connection = library.connect(settings, None, False)
try:
    connection.cursor().execute('select 1; select 2')
    print('several')
except library.error:
    pass
connection.close()
connection = library.connect(settings, None, False)
try:
    library.run(False, connection, 'select count(*) from information_schema.collations a, information_schema.collations b, information_schema.collations c, information_schema.collations d', [])
except Exception as error:
    print(type(error).__name__)
connection.close()
connection = library.connect(settings, None, False)
print('there', flush=True)
sys.stdin.readline()
threading.Timer(${wait}, library.stop, [connection]).start()
began = time.monotonic()
try:
    library.run(False, connection, 'select 1', [])
except Exception as error:
    print(type(error).__name__, time.monotonic() - began)
connection.close()
`, password, pythonSide]);
        let said = '', warned = '';
        child.stdout.setEncoding('utf8').on('data', (part) => { said += part; });
        child.stderr.setEncoding('utf8').on('data', (part) => { warned += part; });
        const gone = once(child, 'close');
        try {
          await until(() => child.exitCode !== null || said.includes('there'), 'the connection');
          isSilent = true;
          child.stdin.end('\n');
          await gone;
        } finally {
          await stopTree(child);
        }
        assert.equal(warned, '', 'the app would see it');
        const [limit, there, ...rest] = said.trim().split(/\s+/);
        assert.deepEqual([limit, there], ['NoAnswer', 'there'], 'our own limit on the server is no error of the database, and no second statement runs');
        return rest;
      };
      const [name, time] = await ends(0.3), [late, whole] = await ends(3);
      assert.deepEqual([name, late], ['Failed', 'NoAnswer']);
      assert.ok(time < 1.5, `${time} s`);
      assert.ok(whole > 1.5 && whole < 3, `${whole} s`);
    });

    test('the password is in nothing that the tool tells', () => {
      assert.ok(events.length > 100);
      assert.doesNotMatch(JSON.stringify(events), /g3heim/);
    });
  });
});
