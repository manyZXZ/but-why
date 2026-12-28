import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { sqlCells } from '../dist/collector/cells.js';
import { startReceiver, until } from './support/app.mjs';
import { schemaOf, statementsFor } from './support/statements.mjs';
import { dice, everything, untrue } from './support/truth.mjs';

const { COUNT = 2000, SEED = 5 } = process.env;                // others can be tried by hand

test('generated statements that better-sqlite3 runs, with the events of the hook and the catalog of the tool: whatever is said is true', async (t) => {
  const receiver = await startReceiver();
  Object.assign(process.env, { BUT_WHY_URL: receiver.url, BUT_WHY_TOKEN: receiver.token });
  const { watchSqlite } = await import('../dist/preload/sqlite.js'), { runWithCall } = await import('../dist/preload/context.js');
  const db = new Database(':memory:'), silently = (step) => runWithCall({ requestId: null, site: null }, 'tool', step), { one } = dice(3);
  t.after(async () => { db.close(); await receiver.stop(); });
  watchSqlite(db, db[Object.getOwnPropertySymbols(db).find((symbol) => typeof db[symbol] === 'object' && 'prepare' in db[symbol])], {});
  db.exec(schemaOf('sqlite'));
  const catalog = await until(() => receiver.events.findLast((event) => event.t === 'catalog'), 'the catalog'), from = receiver.events.length;
  const cells = () => silently(() => everything(catalog, (table) => db.prepare(`select * from ${table}`).all())), before = await cells(), ran = [], problems = [];
  for (const { text, params, names } of statementsFor('sqlite', COUNT, SEED)) {
    silently(() => db.exec('begin'));
    try {
      const statement = db.prepare(text), given = names ? [Object.fromEntries(names.map((name, index) => [name, params[index]]))] : params;
      statement[statement.reader ? one(['all', 'all', 'get']) : 'run'](...given);
      ran.push({ text, after: await cells() });
    } catch (error) {
      if (/syntax|no such/.test(error.message)) problems.push(`${text}\n    ${error.message}`);
    } finally {
      silently(() => db.exec('rollback'));
    }
  }
  const sent = () => receiver.events.slice(from).filter((event) => event.t === 'sql' && !event.error);
  await until(() => sent().length >= ran.length, 'the events');
  assert.deepEqual(sent().map(({ text }) => text), ran.map(({ text }) => text));
  let named = 0;
  for (const [index, event] of sent().entries()) {
    const changes = await sqlCells(event, catalog), found = untrue(catalog, event, changes, before, ran[index].after);
    if (changes.writes.length) named++;
    if (found.length) problems.push(`${event.text} ${JSON.stringify(event.params)} ${event.rowCount} ${event.newId ?? ''}\n    ${found.slice(0, 4).join('\n    ')}`);
  }
  assert.equal(problems.length, 0, `${problems.length} problems\n${problems.slice(0, 12).join('\n')}`);
  assert.ok(ran.length > COUNT * 0.7 && named > COUNT * 0.15, `${ran.length} ran, ${named} named the row`);
});
