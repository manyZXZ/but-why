import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { makeFixture } from '../../scripts/fixture.mjs';
import { nodeBinary } from '../../scripts/with-node.mjs';
import { startApp, until } from './app.mjs';
import { startPostgres } from './postgres.mjs';

export const SETS = { drizzle: 'next7', prisma7: 'next7', prisma6: 'next6' };

/** `next dev` for this copy of an app, on this Node version. */
export const nextDev = async (folder, node) => [await nodeBinary(node), path.join(folder, '../../node_modules/next/dist/bin/next'), 'dev'];

// One server for all apps that run at the same time, with a database for each.
let postgres = null;
let apps = 0;

async function takeDatabase() {
  apps++;
  postgres ??= startPostgres();
  const { sql, url } = await postgres;
  const name = `app_${randomUUID().replaceAll('-', '')}`;
  await sql(`create database ${name}`);
  return url.replace(/[^/]*$/, name);
}

async function leavePostgres() {
  if (--apps) return;
  const last = postgres;
  postgres = null;
  await (await last).stop();
}

/** `next dev` on this Node version under the tool, with a copy of fixtures/next/<orm> and a database of its own. */
export async function startNext(orm, node) {
  const undo = [];
  const stop = async () => {
    for (const step of undo.splice(0).reverse()) await step();
  };
  try {
    const folder = await makeFixture(`next/${orm}`, SETS[orm]);
    undo.push(() => rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }), leavePostgres);
    const url = await takeDatabase();
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    undo.push(() => client.end());
    await client.query(await readFile(path.join(folder, 'schema.sql'), 'utf8'));
    const app = await startApp(await nextDev(folder, node), { cwd: folder, env: { DATABASE_URL: url } });
    undo.push(app.stop);
    return { ...app, folder, stop, getAtOnce: (addresses, connections) => getAtOnce(app, client, addresses, connections) };
  } catch (error) {
    await stop();
    throw error;
  }
}

/**
 * Sends these requests while nobody can read `users`, and lets them go on when all have come and so many connections wait.
 * Without this each query is done before the next one starts, and a pool never has to hand a connection on.
 */
async function getAtOnce(app, client, addresses, connections) {
  const before = app.events.length;
  await client.query('begin; lock table users');
  const answers = Promise.all(addresses.map((address) => app.get(address)));
  await until(async () => {
    const { rows: [{ waiting }] } = await client.query("select count(*)::int as waiting from pg_locks where relation = 'users'::regclass and not granted");
    return waiting >= connections && app.events.slice(before).filter(({ t }) => t === 'request').length >= addresses.length;
  }, 'the waiting queries');
  await client.query('commit');
  return answers;
}

/** Resolves when everything these requests did is among the events: the end of a request is told last. */
export const ended = (events, requestIds) => until(() => requestIds.every((id) =>
  events.some((event) => event.t === 'response' && event.id === id)), 'the events of the requests');

/** The balances an event has read from `users` or written to it, the only table of these apps. */
function balancesOf(event) {
  if (event.error) return [];
  const { requestId, site, at, tx } = event;
  const seen = (rows, isWrite) => rows.map(({ id, coins }) => ({ id, coins, isWrite, requestId, site, at, tx }));
  if (event.t === 'objects' && event.model === 'User') return seen([event.result ?? []].flat(), !event.action.startsWith('find'));
  if (event.t !== 'sql') return [];

  const { text, params, fields, rows } = event;
  const returned = rows.map((row) => Object.fromEntries(fields.map(({ name }, i) => [name, row[i]])));
  if (/^select /i.test(text)) return seen(returned, false);
  const [, coins, id] = /^update "users" set "coins" = (?:\$(\d+)|.+?) where "users"\."id" = \$(\d+)/.exec(text) ?? [];
  return id ? seen([{ id: params[id - 1], coins: coins ? params[coins - 1] : returned[0]?.coins }], true) : [];
}

/** From a balance on the screen to the line that read it for one of these requests, and to the line that wrote it. */
export function trace(events, requestIds, text) {
  const balances = events.flatMap(balancesOf);
  const committed = (tx) => tx === null || events.some((event) => event.t === 'tx' && event.tx === tx && event.state === 'commit');
  const read = balances.findLast(({ isWrite, requestId, coins }) => !isWrite && requestIds.includes(requestId) && String(coins) === text);
  const write = read && balances.findLast(({ isWrite, id, coins, at, tx }) =>
    isWrite && id === read.id && coins === read.coins && at < read.at && committed(tx));
  return { read: read?.site ?? null, write: write?.site ?? null };
}

/** Whose balance this request has read. */
export const idsReadBy = (events, requestId) => events.flatMap(balancesOf)
  .filter((balance) => !balance.isWrite && balance.requestId === requestId).map(({ id }) => id);
