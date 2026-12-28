import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import { sqlCells } from '../dist/collector/cells.js';
import { readOther } from '../dist/collector/sql-other.js';
import { triggered } from './support/catalog.mjs';
import { schemaOf, statementsFor, tablesOf } from './support/statements.mjs';
import { dice, everything, otherCatalog, untrue } from './support/truth.mjs';

const { startMysql, noMysql: skip } = await import('./support/mysql.mjs').catch(() => ({ noMysql: 'no MySQL server for this test' }));
const { COUNT = 900, SEED = 11 } = process.env;                // others can be tried by hand
let server;
before(async () => { if (!skip) server = await startMysql(); });
after(async () => { await server?.stop(); });

/** Runs a statement and gives its event. `isPlain`: with the two numbers as the driver gives them, not with the number of rows in the text for those that can meet another row. */
async function eventOf(connection, { text, params = [] }, method, isPlain) {
  const [result, fields] = await connection[method]({ sql: text, values: params, rowsAsArray: true }), isRows = Array.isArray(result);
  const mayMeet = !isPlain && /^\s*(?:\/\*.*?\*\/)?\s*replace\b|\bon duplicate key\b/i.test(text), told = Number(/\d+/.exec(result.info)?.[0] ?? 1);
  return { t: 'sql', via: null, db: 'local', tx: null, dialect: 'mysql', text, params, truncated: false, error: null, requestId: 'r1', site: null, at: 1,
    fields: isRows ? fields.map(({ name, orgName, orgTable, schema }) => ({ name, codeName: null, tableId: 0, columnId: 0, ...(orgTable && { from: { schema, table: orgTable, column: orgName } }) })) : [],
    rows: isRows ? result.map((row) => row.map((value) => value ?? null)) : [], rowCount: isRows ? result.length : mayMeet ? told : result.affectedRows, ...(!isRows && result.insertId && !(mayMeet && /\bon duplicate key\b/i.test(text)) && { newId: String(result.insertId) }) };
}

/** Runs statements, each one on the same tables, and compares what is said about it with all of the database before and after. */
async function check(statements, { connection, catalog }) {
  const rows = async (table) => (await connection.query(`select * from ${table}`))[0], known = { ran: 0, changed: 0, named: 0, unread: [] }, { one } = dice(3), problems = [];
  let before = await everything(catalog, rows);
  for (const statement of statements) {
    await connection.query('start transaction');
    try {
      let event;
      try {
        event = await eventOf(connection, statement, one(['query', 'execute']), one([true, false]));
      } catch (error) {
        if (/syntax|doesn't exist/.test(error.message)) problems.push(`${statement.text}\n    ${error.message}`);
        continue;
      }
      known.ran++;
      const changes = await sqlCells(event, catalog), found = untrue(catalog, event, changes, before, await everything(catalog, rows));
      if (!readOther(event.text, event.params, 'mysql')) known.unread.push(event.text);
      if (changes.writes.length || changes.tableWrites.some(({ rows }) => rows !== 0)) known.changed++;
      if (changes.writes.length) known.named++;
      if (found.length) problems.push(`${statement.text} ${JSON.stringify(event.params)} ${event.rowCount} ${event.newId ?? ''}\n    ${found.slice(0, 4).join('\n    ')}`);
    } finally {
      await connection.query('rollback');
    }
  }
  return { problems, known };
}

const TRIGGERS = `create trigger small before insert on things for each row set new.label = lower(new.label), new.n = coalesce(new.n, 0) + 1; create trigger large before update on things for each row set new.label = upper(new.label);
  create trigger other before insert on users for each row set new.coins = 7;`;

for (const [isExact, hasTriggers] of [[true, false], [false, false], [true, true]]) test(`generated statements on a real MySQL${hasTriggers ? ' with triggers' : ''}, texts ${isExact ? 'in their own' : 'in any'} letters: whatever is said is true, and no change goes without a word`, { skip }, async () => {
  const setup = await mysql.createConnection({ host: '127.0.0.1', port: server.port, user: 'root', multipleStatements: true });
  await setup.query(`drop database if exists shop; create database shop; use shop; ${schemaOf('mysql', isExact)}${hasTriggers ? TRIGGERS : ''}`);
  const plain = otherCatalog('mysql', tablesOf('mysql', isExact)), catalog = hasTriggers ? triggered(triggered(plain, 'things', 'insert', 'update'), 'users', 'insert') : plain;
  const connection = await mysql.createConnection({ host: '127.0.0.1', port: server.port, user: 'root', database: 'shop', dateStrings: true });
  const { problems, known } = await check(statementsFor('mysql', COUNT, SEED), { connection, catalog });
  await Promise.all([setup.end(), connection.end()]);
  assert.equal(problems.length, 0, `${problems.length} problems\n${problems.slice(0, 12).join('\n')}`);
  assert.deepEqual(known.unread, []);
  assert.ok(known.ran > COUNT * 0.7 && known.named > known.changed * 0.4, `of ${known.ran} statements ${known.changed} changed something, and ${known.named} named the row`);
});
