// The zone of Django's settings has to come all the way: from Django over the event and the collector to the card for a time on the page.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { startCollector } from '../dist/collector/server.js';
import { hasEnded, stopTree, until, watchedEnv } from './support/app.mjs';
import { freePort, startPostgres } from './support/postgres.mjs';
import { noOldPython, noPython, python, pythonSide } from './support/python.mjs';

const { TZ: _, ...env } = process.env;
process.env.TZ = 'Europe/Istanbul';                          // the computer and the browser are three hours ahead of this Django
const versions = [[false, 'the newest Python', noPython], [true, 'the oldest Python', noOldPython]];

let db;
before(async () => {
  if (noPython && noOldPython) return;
  db = await startPostgres();
  await db.sql(`create table visits (id int primary key, who text not null, at timestamptz not null);
    insert into visits values (1, 'Ada', '2026-05-04 14:05+00'), (2, 'Berk', '2026-05-04 11:05+00')`);
});
after(() => db?.stop());

/** An interpreter with the driver of Postgres, and where it finds the tool and Django. Django 6.1 needs Python 3.12: the oldest one borrows `django-old`. */
async function withDjango(old) {
  if (!old) return [await python('django-postgres'), pythonSide];
  const PACKAGES = execFileSync(await python('django-old', { old }), ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'], { encoding: 'utf8' }).trim();
  return [await python('postgres', { old }), [pythonSide, PACKAGES].join(path.delimiter)];
}

/** The diary with this TIME_ZONE. `open` gets a page: what it says, and how to ask for the card of one of its texts. */
async function start(t, old, ZONE, more = {}) {
  const [program, PYTHONPATH] = await withDjango(old), collector = await startCollector(), port = await freePort(), output = [];
  const app = spawn(program, [path.resolve('test/fixtures/python/django_zone.py')], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, ...watchedEnv(collector, process.cwd()), PYTHONPATH, PYTHONUTF8: '1', DATABASE_URL: db.url, PORT: String(port), ZONE, ...more } });
  for (const stream of [app.stdout, app.stderr]) stream.setEncoding('utf8').on('data', (part) => output.push(part));
  t.after(async () => {
    await stopTree(app);
    await collector.close();
  });
  const get = async (address) => (await fetch(`http://127.0.0.1:${port}${address}`, { headers: { 'sec-fetch-dest': 'document' } })).text();
  await until(() => {
    if (hasEnded(app)) throw new Error(output.join(''));
    return get('/').then(() => true, () => false);
  }, `the app: ${output.join('')}`);
  return { collector, async open(address) {
    const body = await get(address), [, id] = /data-request="([0-9a-f-]{36})"/.exec(body) ?? [];
    assert.ok(id, body);
    await until(() => collector.store.request(id)?.status === 200, 'the end of the request');
    const card = async (text) => (await fetch(`${collector.url}/api/card`, { method: 'POST', headers: { authorization: `Bearer ${collector.token}` },
      body: JSON.stringify({ requestIds: [id], shown: { text }, lang: 'en' }) })).json();
    return { id, body, card };
  } };
}

for (const [old, name, skip] of versions) test(`a time on a page of Django is found in the zone of its settings, which is not the computer's, on ${name}`, { skip }, async (t) => {
  const { collector, open } = await start(t, old, 'UTC'), SHOWN = 'May 4, 2026, 2:05 p.m.';
  const one = await open('/Ada');
  assert.ok(one.body.includes(`Ada: <b>${SHOWN}</b>`), one.body);
  assert.deepEqual(collector.store.zonesOf(one.id), ['UTC']);
  const { read } = await one.card(SHOWN);
  assert.deepEqual([read?.cell.table, read?.cell.key, read?.cell.column], ['visits', { id: '1' }, 'at']);

  // On the computer's clock this is the time of Berk, and nobody knows whether a script of the page wrote it. So neither counts alone.
  const both = await open('/');
  assert.ok(both.body.includes(`Ada: <b>${SHOWN}</b>`) && both.body.includes('Berk: <b>May 4, 2026, 11:05 a.m.</b>'), both.body);
  const { source, read: none } = await both.card(SHOWN);
  assert.deepEqual([source.kind, source.reads.map(({ cell }) => cell.key.id).sort(), none], ['candidates', ['1', '2'], null]);
});

// A TIME_ZONE that is worked out late passes for a text, but JSON takes none.
for (const [old, name, skip] of versions) for (const [which, more] of [['its own zone', {}], ['a zone that is worked out late', { LATE: '1' }]]) {
  test(`each start tells ${which}, on ${name}`, { skip }, async (t) => {
    const { collector, open } = await start(t, old, 'America/New_York', more), SHOWN = 'May 4, 2026, 7:05 a.m.';
    const { id, body, card } = await open('/');
    assert.ok(body.includes(`Berk: <b>${SHOWN}</b>`), body);
    assert.equal(collector.store.zonesOf(id).at(-1), 'America/New_York');
    assert.deepEqual((await card(SHOWN)).read?.cell.key, { id: '2' });
  });
}
