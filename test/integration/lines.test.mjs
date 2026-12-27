// Which line a query belongs to when one function or one class sends all of them, in apps as people have them.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { HistoryStore } from '../../dist/collector/store.js';
import { makeFixture } from '../../scripts/fixture.mjs';
import { startApp, until } from '../support/app.mjs';
import { startPostgres } from '../support/postgres.mjs';

let postgres;
before(async () => { postgres = await startPostgres(); });
after(() => postgres?.stop());

/** The example, with a database of its own. `commandIn`: how it starts in its folder. */
async function start(t, name, commandIn) {
  const folder = await makeFixture(name, 'next7'), database = name.replaceAll(/\W/g, '_');
  let app = null;
  t.after(async () => {
    await app?.stop();
    await rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });
  await postgres.sql(`create database ${database}`);
  const url = Object.assign(new URL(postgres.url), { pathname: database }).href, client = new pg.Client(url);
  await client.connect();
  await client.query(await readFile(path.join(folder, 'schema.sql'), 'utf8')).finally(() => client.end());
  app = await startApp(commandIn(folder), { cwd: folder, env: { DATABASE_URL: url } });
  const store = new HistoryStore();
  let told = 0;
  /** Opens an address and returns the lines that the history names for its queries, and the values that it read. */
  const visit = async (address, method = 'GET') => {
    const { requestId, status, body } = await app.get(address, { method });
    assert.equal(status, 200, body);
    await until(() => app.events.some((e) => e.t === 'response' && e.id === requestId), `the events of ${address}`);
    await until(() => app.events.some((e) => e.t === 'catalog'), 'the catalog');
    await store.add(app.events.slice(told, told = app.events.length), 'run');
    await store.settled();
    return { body, reads: store.reads([requestId]), lines: () => store.request(requestId).queries };
  };
  return { folder, store, visit, site: app.site, output: app.output };
}

test('Prisma 7: one class for all models, and one function for raw SQL', async (t) => {
  const { store, visit, site } = await start(t, 'prisma/7', () => ['node', 'repository.mjs']);
  const marks = { find: ['find user', 'find order'], change: ['change user', 'change order'], raw: ['raw user', 'raw order'], batch: ['batch', 'batch'] }, seen = {};
  for (const route of Object.keys(marks)) seen[route] = await visit(`/${route}`);
  for (const [route, expected] of Object.entries(marks)) assert.deepEqual(seen[route].lines(), expected.map((mark) => site('repository.mjs', mark)), route);
  const coins = seen.find.reads.find(({ cell }) => cell.column === 'coin_balance');
  assert.deepEqual([coins.site, store.writes(coins.cell)[0].site], [site('repository.mjs', 'find user'), site('repository.mjs', 'change user')]);
});

test('Next.js with `pg`: one function for all queries and another on top of it, in chunks that share them', async (t) => {
  const { folder, store, visit, site, output } = await start(t, 'next/pg', (folder) => [process.execPath, path.join(folder, '../../node_modules/next/dist/bin/next'), 'dev']);
  const [me, buy, daily, balance, players] = [await visit('/api/me?id=u1'), await visit('/api/buy?id=u1', 'POST'), await visit('/api/daily?id=u1', 'POST'), await visit('/server'), await visit('/players/1')];
  const route = (name, mark) => site(`app/api/${name}/route.ts`, mark);
  assert.deepEqual([me, buy, daily, balance, players].map(({ lines }) => lines()), [[route('me', 'READ:me')], [route('buy', 'READ:buy'), route('buy', 'WRITE:buy')],
    [route('daily', 'WRITE:daily')], [site('app/server/page.tsx', 'READ:me')], [site('app/players/[page]/page.tsx', 'READ:players')]]);
  const coins = balance.reads.find(({ cell }) => cell.column === 'coins');
  assert.deepEqual([coins.value, ...store.writes(coins.cell).map(({ site }) => site)], [120, route('daily', 'WRITE:daily'), route('buy', 'WRITE:buy')]);

  // Every line of the stack moves while the server runs: a helper is still known.
  const change = async (file, edit) => writeFile(path.join(folder, file), edit(await readFile(path.join(folder, file), 'utf8')));
  const answers = async (address, text) => {
    let answer;
    await until(async () => (answer = await visit(address)).body.includes(text), `${text} at ${address}`, 60_000);
    return answer;
  };
  await change('lib/db.ts', (text) => `// one line more\n${text}`);
  await change('lib/users.ts', (text) => `export const edit = 'beside it';\n\n${text}`);
  await change('app/api/me/route.ts', (text) => `// one line more\n${text.replace('{ one,', '{ edit, one,').replace('json(user)', 'json({ ...user, edit })')}`);
  assert.deepEqual((await answers('/api/me?id=u2', 'beside it')).lines(), [route('me', 'READ:me')]);

  // The function itself is another one now. The next kind of query that comes through it tells what it is.
  await change('lib/users.ts', (text) => text.replace('return rows[0]', "return rows[0] && { ...rows[0], name: 'in it' }"));
  const edited = await answers('/api/me?id=u3', 'in it');
  assert.deepEqual(edited.lines(), [site('lib/users.ts', 'HELPER:one')]);
  await visit('/api/daily?id=u3', 'POST');
  assert.deepEqual(edited.lines(), [route('me', 'READ:me')]);
  assert.doesNotMatch(output.join(''), /but-why:/);
});
