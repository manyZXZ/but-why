import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startCollector } from '../../dist/collector/server.js';
import { shownAs } from './history.mjs';

export const BASE = 'https://sample.supabase.co/rest/v1';
const DEV = 'http://localhost:5173';

/** A collector, a project with some files in it, and a page that tells what supabase-js has sent. */
export async function startSupabase(t, files = ['src/Players.jsx', 'src/orders.js', 'src/db.js']) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bw-supabase-')), collector = await startCollector();
  t.after(async () => {
    await collector.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  });
  for (const file of files) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), '\n'.repeat(100));
    await utimes(path.join(root, file), 1, 1);               // or the card says that it has changed since then
  }
  const headers = { authorization: `Bearer ${collector.token}`, 'content-type': 'application/json', 'x-but-why-run': 'run' };
  const post = async (address, body, more = {}) => {
    const answer = await fetch(collector.url + address, { method: 'POST', headers: { ...headers, ...more }, body: JSON.stringify(body) }), text = await answer.text();
    return text ? JSON.parse(text) : null;
  };
  // The app's own server tells which folder the command runs in.
  const report = (...events) => post('/events', events, { 'x-but-why-root': encodeURIComponent(root), 'x-but-why-process': 'app' });
  await report({ t: 'request', id: 'app-page', method: 'GET', path: '/', at: Date.now() - 100_000 }, { t: 'response', id: 'app-page', status: 200, at: Date.now() - 99_999 });

  let at = Date.now() - 90_000;
  const page = ['app-page'];
  /** `line`: `PATCH players?id=eq.1`. `place`: `src/Players.jsx:12 buy`, the innermost first, one after the other with ` < `. Gives the id of the request. */
  async function sent(line, { place = 'src/Players.jsx:10 load', click = null, status, range = null, body = null, json = null, prefer = '', start, done, schema = 'public', ...more } = {}) {
    const [, method, table, query = ''] = /^(\S+) ([^?]+)(?:\?(.*))?$/.exec(line);
    const call = { id: `page-${randomUUID()}`, base: BASE, schema, table: table.replace(/^rpc\//, ''), rpc: table.startsWith('rpc/'), method, query: [...new URLSearchParams(query)],
      prefer, status: status ?? (json === null ? 204 : 200), range, body, json, cut: false, at: start ?? (at += 10), done: done ?? (at += 10), clickId: click, label: click, job: null, left: null,
      places: place.split(' < ').map((one) => { const [, file, row, name = null] = /^(\S+):(\d+)(?: (.*))?$/.exec(one); return { file: `${DEV}/${file}`, line: Number(row), column: 5, name }; }), ...more };
    at = Math.max(at, call.done);
    assert.deepEqual(await post('/api/supabase', { tab: 'tab', calls: [call] }), { taken: 1 });
    page.push(call.id);
    return call.id;
  }
  const inAnswer = (requestId, key, siblings, more) => ({ from: 'json', requestId, key, siblings, distance: 99, row: 'none', passed: false, asProp: false, ...more });
  /** The card of a text. `now`: what the page finds in the database when it is asked to look. */
  async function card(text, evidence = [], now = undefined, more = {}) {
    const question = { requestIds: page, shown: shownAs(text, { evidence }), label: null, page: '/', lang: 'en', ...more };
    const first = await post('/api/card', question);
    if (!first.look || now === undefined) return first;
    const { look } = first;
    return { look, ...await post('/api/card', { ...question, now }) };
  }
  const last = (lang = 'en') => post('/api/last', { requestIds: page, tab: 'tab', page: '/', lang });
  return { root, collector, post, report, page, sent, card, last, inAnswer, next: () => (at += 10) };
}
