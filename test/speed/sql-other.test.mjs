import assert from 'node:assert/strict';
import test from 'node:test';
import { readOther } from '../../dist/collector/sql-other.js';
import { allowed } from '../support/speed.mjs';

/** The fastest of three. */
const timeOf = (run) => Math.min(...[1, 2, 3].map(() => { const start = performance.now(); run(); return performance.now() - start; }));

test('100 KB with 1,000 rows take well under 50 ms', () => {
  for (const dialect of ['mysql', 'sqlite']) {
    const params = Array.from({ length: 6000 }, (_, index) => `value ${index}`);
    const marks = `insert into items (a, b, c, d, e, f) values ${Array.from({ length: 1000 }, () => '(?, ?, ?, ?, ?, ?)').join(', ')}`, texts = `insert into items (a, b, c, d) values ${Array.from({ length: 1000 }, (_, index) => `(${index}, 'it''s a text of a row ${index}', ${index}.5, 'another text, with (brackets) and -- more of the same')`).join(', ')}`;
    assert.ok(texts.length > 90_000);
    assert.equal(readOther(texts, [], dialect).statements[0].lists.length, 1000);
    for (const [text, given] of [[marks, params], [texts, []]]) assert.ok(timeOf(() => readOther(text, given, dialect)) < allowed(40));
  }
});

test('no text takes long', (t) => {
  let longest = 0;
  const many = (part, count = 20_000) => part.repeat(count), ctes = Array.from({ length: 60 }, (_, index) => `w${index + 1} as (select a.* from w${index} a, w${index} b)`);
  const texts = [many('('), many('select '), `select ${many('(')}1${many(')')}`, `select * from users where ${many('not ')}id = 1`, `select * from users where id = 1${many(' and id = 1')}`, `select * from users where id = 1${many(' or id = 1')}`,
    `select * from users where ${many('(id = 1 and ', 5000)}1${many(')', 5000)}`, `with w0 as (select * from users), ${ctes} select * from w60`, `select * from users${many(' union select * from users', 5000)}`, `select ${many('case when 1 then ')}`,
    `select ${many("'")}'`, many('/*'), many('-- a\n'), many('/* a */'), many(';'), `select * from ${many('a, ')}a`, `select * from a ${many('join a on 1 ', 10_000)}`, `update items set ${many('a = a + 1, ', 10_000)}a = 1`, many('select 1;'), `select ${many('- ')}1`,
    `select * from ${many('(select * from ', 5000)}a${many(')', 5000)}`, `select ${many('(select ', 200)}1${many(')', 200)}`, `insert into items ${many('(')}`, `delete from ${many('a.')}`, many('`'), many('"'), many('['), many('\\'), `select * from users where id = ${many('1 + ')}1`,
    many('with a as ('), many('begin '), many('create trigger t begin ', 5000), many('end; '), `select * from users where id in (${many('1, ')}1)`, `select * from users where ${many('id between 1 and ')}1`, `insert into items values (1) on duplicate key update ${many('a = values(a), ', 10_000)}a = 1`];
  for (const dialect of ['mysql', 'sqlite']) for (const text of texts) {
    const time = timeOf(() => readOther(text, [], dialect));
    longest = Math.max(longest, time);
    assert.ok(time < allowed(300), `${dialect}: ${time.toFixed()} ms for ${text.slice(0, 60)}`);
  }
  t.diagnostic(`${Math.round(longest)} ms`);
});
