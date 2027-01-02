import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { MARK } from '../../dist/shared/page.js';
import { actionLine, actionPrompt, cardPrompt } from '../../dist/shared/sentences.js';

/**
 * A page with the overlay on it. The collector is played by `answers`: a function for `xray`, `card` and `last` gets the body and returns the answer.
 * `head`: what else stands in the head of the page, `first`: before the overlay.
 */
export async function startPage(body, answers = {}, headers = {}, head = '', first = '') {
  const script = readFileSync(new URL('../../dist/overlay.js', import.meta.url));
  const asked = [];
  const server = http.createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://a');
    if (pathname === '/__but-why/overlay.js') return response.setHeader('content-type', 'text/javascript').end(script);
    if (pathname.startsWith('/__but-why/api/')) {
      const name = pathname.split('/').at(-1), parts = [];
      for await (const part of request) parts.push(part);
      const sent = JSON.parse(Buffer.concat(parts).toString());
      asked.push({ name, body: sent });
      return response.setHeader('content-type', 'application/json').end(MARK + JSON.stringify(await answers[name]?.(sent) ?? null));
    }
    if (pathname.startsWith('/api/')) return pathname === '/api/never' ? undefined : response.setHeader('x-but-why-request', pathname).end('{}');
    if (pathname.startsWith('/file')) return response.end('a file');
    for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
    response.setHeader('content-type', 'text/html; charset=utf-8')
      .end(`<!doctype html><html lang="en"><head>${first}<script src="/__but-why/overlay.js" data-request="page"></script><link rel="icon" href="data:,">${head}</head><body>${body}</body></html>`);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');                           // throws if there is no port left
  return { url: `http://127.0.0.1:${server.address().port}`, asked, bodies: (name) => asked.filter((one) => one.name === name).map((one) => one.body),
    stop: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }) };
}

const cell = (table, id, column) => ({ db: 'main', schema: 'public', table, key: id === null ? null : { id }, column });
const seen = ([requestId, file, line, secondsAgo]) => ({ requestId, site: file && { file, line }, at: Date.now() - secondsAgo * 1000 });
/** `place`: request, file, line, seconds ago. */
export const read = (table, id, column, value, place, no) => ({ cell: cell(table, id, column), codeName: column, keyNames: { id: 'id' }, value, stored: String(value), fromWrite: false, no, ...seen(place) });
export const write = (table, id, column, value, place) => ({ cell: cell(table, id, column), value, stored: String(value), how: 'literal', ranAt: 0, ...seen(place) });
export const request = (id, method, path, label = null, more = {}) => ({ id, run: 'run', method, path, status: 200, at: 0, tab: 'tab', clickId: label && `click-${id}`, label,
  writes: method === 'GET' ? 0 : 1, tableWrites: [], rolledBack: null, queries: [], errors: [], wrote: [], truncated: false, unanswered: false, unwatched: false, ...more });

/** An answer to `card`, in the language that was asked for. */
export function card({ shown, page, label, lang }, source, more = {}) {
  const made = { source, page, label, read: source.read ?? null, readAt: source.read?.site ? [source.read.site] : [], before: more.writes?.[1] ?? null, writes: [], later: [], requests: {}, readRows: [], now: null, unseen: 'no', suspect: null, diagnoses: [],
    truncated: false, forgotWrites: false, changedFiles: [], text: shown.text, writerSeen: true, ...more };
  return { ...made, prompt: cardPrompt(made, lang) };
}

/** The example of the design: two requests wrote the same balance, and the last one did not see the other. */
export function lostWrite(question, names = ['Buy', 'Daily reward']) {
  const buy = write('users', 'u1', 'coins', 20, ['buy', 'app/api/buy/route.ts', 31, 14]), daily = write('users', 'u1', 'coins', 150, ['daily', 'app/api/daily/route.ts', 18, 16]);
  const before = read('users', 'u1', 'coins', 50, ['buy', 'app/api/buy/route.ts', 24, 18]);
  return card(question, { kind: 'strong', read: read('users', 'u1', 'coins', 20, ['me', 'app/api/me/route.ts', 9, 5]), confirmed: true }, {
    writes: [buy, daily], now: { stored: '20' }, diagnoses: [{ kind: 'lost-update', winner: buy, readBefore: before, overwritten: daily }],
    requests: { me: request('me', 'GET', '/api/me'), buy: request('buy', 'POST', '/api/buy', names[0]), daily: request('daily', 'POST', '/api/daily', names[1]) } });
}

/** An answer to `last`: a save that the database refused. */
export function failedSave({ page, lang }) {
  const save = request('save', 'POST', '/api/items', 'Save', { status: 500, writes: 0,
    errors: [{ code: '23502', message: 'null value in column "name" of relation "items" violates not-null constraint', site: { file: 'app/api/items/route.ts', line: 14 }, write: true }] });
  const action = { request: save, others: [], more: 0, diagnosis: { kind: 'not-saved', request: save, reason: 'error', partly: false }, changedFiles: [], noQuery: false, hasGaps: false };
  return { ...action, line: actionLine(save, lang), prompt: actionPrompt(action, page, lang) };
}
