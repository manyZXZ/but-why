import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { sqlCells } from '../dist/collector/cells.js';
import { readOther } from '../dist/collector/sql-other.js';
import { triggered } from './support/catalog.mjs';
import { schemaOf, statementsFor, tablesOf } from './support/statements.mjs';
import { dice, everything, otherCatalog, untrue } from './support/truth.mjs';

const { COUNT = 2500, SEED = 11 } = process.env;               // others can be tried by hand

/** Runs a statement as the hook does, and gives its event. `ask`: the method that the app calls. */
function eventOf(db, { text, params = [], names }, ask) {
  const statement = db.prepare(text), given = names ? [Object.fromEntries(names.map((name, index) => [name, params[index]]))] : params;
  const event = { t: 'sql', via: null, db: 'local', tx: null, dialect: 'sqlite', text, params, ...(names && { names }), fields: [], rows: [], truncated: false, rowCount: null, error: null, requestId: 'r1', site: null, at: 1 };
  if (!statement.reader) {
    const { changes, lastInsertRowid } = statement.run(...given);
    return { ...event, rowCount: changes, ...(changes > 0 && /\b(insert|replace)\b/i.test(text) && { newId: String(Number(lastInsertRowid) - changes + 1) }) };
  }
  const fields = statement.columns().map(({ name, table, column, database: schema }) => ({ name, codeName: null, tableId: 0, columnId: 0, ...(table && { from: { schema, table, column } }) }));
  const rows = ask === 'get' ? [statement.raw().get(...given)].filter(Boolean) : statement.raw().all(...given);
  return { ...event, fields, rows, rowCount: ask === 'get' && rows.length && !statement.readonly ? null : rows.length };
}

/** Runs statements, each one on the same tables, and compares what is said about it with all of the database before and after. */
async function check(statements, { db, catalog }) {
  const problems = [], rows = (table) => db.prepare(`select * from ${table}`).all(), before = await everything(catalog, rows), known = { ran: 0, changed: 0, named: 0, unread: [] }, { one } = dice(3);
  for (const statement of statements) {
    db.exec('begin');
    try {
      let event;
      try {
        event = eventOf(db, statement, one(['all', 'all', 'get']));
      } catch (error) {
        if (/syntax|no such/.test(error.message)) problems.push(`${statement.text}\n    ${error.message}`);
        continue;
      }
      known.ran++;
      const changes = await sqlCells(event, catalog), found = untrue(catalog, event, changes, before, await everything(catalog, rows));
      if (!readOther(event.text, event.params, 'sqlite', event.names)) known.unread.push(event.text);
      if (changes.writes.length || changes.tableWrites.some(({ rows }) => rows !== 0)) known.changed++;
      if (changes.writes.length) known.named++;
      if (found.length) problems.push(`${statement.text} ${JSON.stringify(event.params)} ${event.rowCount} ${event.newId ?? ''}\n    ${found.slice(0, 4).join('\n    ')}`);
    } finally {
      db.exec('rollback');
    }
  }
  return { problems, known };
}

function opened(schema) {
  const db = new Database(':memory:');
  db.exec(schema);
  return db;
}

// SQLite runs them after it has answered.
const TRIGGERS = `create trigger small after insert on things begin update things set label = lower(new.label), n = coalesce(new.n, 0) + 1 where id = new.id; end;
  create trigger large after update of n on things when new.n > 1 begin update things set label = upper(new.label) where id = new.id; end;
  create trigger other after insert on users begin update users set coins = 7 where id = new.id; end;`;

for (const hasTriggers of [false, true]) test(`generated statements on a real SQLite${hasTriggers ? ' with triggers' : ''}: whatever is said is true, and no change goes without a word`, async () => {
  const plain = otherCatalog('sqlite', tablesOf('sqlite')), catalog = hasTriggers ? triggered(triggered(plain, 'things', 'insert', 'update'), 'users', 'insert') : plain;
  const db = opened(schemaOf('sqlite') + (hasTriggers ? TRIGGERS : '')), { problems, known } = await check(statementsFor('sqlite', COUNT, SEED), { db, catalog });
  assert.equal(problems.length, 0, `${problems.length} problems\n${problems.slice(0, 12).join('\n')}`);
  assert.deepEqual(known.unread, []);
  assert.ok(known.ran > COUNT * 0.7 && known.named > known.changed * 0.4, `of ${known.ran} statements ${known.changed} changed something, and ${known.named} named the row`);
});
