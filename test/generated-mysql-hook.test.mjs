import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import mysql from 'mysql2/promise';
import { sqlCells } from '../dist/collector/cells.js';
import { runScript } from './support/app.mjs';
import { noMysql, startMysql } from './support/mysql.mjs';
import { schemaOf } from './support/statements.mjs';
import { everything, untrue } from './support/truth.mjs';

const { COUNT = 900, SEED = 5 } = process.env;                 // others can be tried by hand
const TRIGGERS = ['create trigger small before insert on things for each row set new.label = lower(new.label), new.n = coalesce(new.n, 0) + 1',
  'create trigger large before update on things for each row set new.label = upper(new.label)'];

describe('generated statements that mysql2 runs, with the events of the hook and the catalog of the tool: whatever is said is true', { skip: noMysql }, () => {
  let server;
  before(async () => { server = await startMysql(); });
  after(() => server?.stop());

  for (const [name, isExact, triggers] of [['exact', true, []], ['any', false, []], ['triggered', true, TRIGGERS]]) test(name, async () => {
    const { url } = server, events = [], setup = await mysql.createConnection({ uri: url, multipleStatements: true });
    await setup.query(['drop database shop', 'create database shop', 'use shop', ...triggers].join(';').replace('use shop', `use shop;${schemaOf('mysql', isExact)}`).replaceAll(';;', ';'));
    await setup.end();
    const { before, ran, wrong } = await runScript('mysql-statements.mjs', { watch: true, events, env: { MYSQL_URL: url, COUNT, SEED } });
    assert.deepEqual(wrong, []);
    const catalog = events.findLast((event) => event.t === 'catalog'), sent = events.filter((event) => event.t === 'sql' && !event.error && !event.text.startsWith('/* look */'));
    assert.deepEqual(sent.map(({ text }) => text), ran.map(({ text }) => text));
    const cells = (rows) => everything(catalog, (table) => rows[table]), first = await cells(before), problems = [];
    let named = 0, changed = 0;
    for (const [index, event] of sent.entries()) {
      const changes = await sqlCells(event, catalog), found = untrue(catalog, event, changes, first, await cells(ran[index].after));
      if (changes.writes.length) named++;
      if (changes.writes.length || changes.tableWrites.some(({ rows }) => rows !== 0)) changed++;
      if (found.length) problems.push(`${event.text} ${JSON.stringify(event.params)} ${event.rowCount} ${event.newId ?? ''}\n    ${found.slice(0, 4).join('\n    ')}`);
    }
    assert.equal(problems.length, 0, `${problems.length} problems\n${problems.slice(0, 12).join('\n')}`);
    assert.ok(ran.length > COUNT * 0.7 && named > changed * 0.4, `of ${ran.length} statements ${changed} changed something, and ${named} named the row`);
  });
});
