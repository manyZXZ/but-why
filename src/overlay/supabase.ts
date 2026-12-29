import type { Look, Looked, RestCall } from '../shared/supabase.js';
import { MOST_ROWS } from '../shared/supabase.js';
import { ask, followWith, isDropped, listen, onRemove, ownFetch, quietly, SCRIPT, withoutTool, type PageRequest } from './net.js';
import { isOwnCode, original } from './places.js';

// supabase-js asks the database from the page, so no process of the app sees it. This tells the collector what it asked and what came back.
// The headers, with the session of the person who uses the page, stay here.

/** A call in a script. inside: which function it stands in, also of one without a name. */
interface Frame { file: string; line: number; column: number; name: string | null; inside: string | null }
/** One in the app's own code, and where that is written. */
interface OwnFrame extends Frame { place: RestCall['places'][number] }
/** isSure: its click was still being handled. ended: when its answer came. */
interface Sent { clickId: string | null; label: string | null; isSure: boolean; ended: number | null; at: number }
/** The requests that one call of a function has sent. */
interface Job { id: string; clickId: string | null; label: string | null; stacks: OwnFrame[][]; sent: Sent[] }
interface Made { url: URL; turn: number; frames: Frame[] }

const REST = /^(.*\/rest\/v1)\/(rpc\/)?([^/]+)$/;
const DEEPEST = 40, MOST_FRAMES = 20;                        // calls
const MOST_MADE = 300, MOST_JOBS = 100, MOST_WAITING = 300;
const PAUSE = 2_000;                                         // ms that a function may work between an answer and its next request
const LOOK_MS = 3_000;

const made: Made[] = [];                                     // addresses that supabase-js has made and not used yet, the oldest first
const used = new Map<string, Frame[]>();                     // of those it has used: it sends some again without making them anew
const jobs: Job[] = [];
const headersAt = new Map<string, Headers>();                // the last ones that went to this database
let turn = 0;                                                // changes whenever the code that runs now has ended

// ---- Which line sends it

const CALL = /^(?:at )?(?:async[ *])?(?:(.*?)(?: \(|@))?((?:https?|file|webpack-internal):\/\/.+?):(\d+):(\d+)\)?$/;

/** What browsers write that do not tell more. */
const written = (stack: string): Frame[] => stack.split('\n').flatMap((text) => {
  const [is, name, file, line, column] = CALL.exec(text.trim().replace(/^at /, '')) ?? [];
  return is ? [{ file: file!, line: Number(line), column: Number(column), name: name || null, inside: name ? `${file} ${name}` : null }] : [];
});

/** V8 tells of every call in which function it stands. */
function framesNow(): Frame[] {
  const had = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace'), { stackTraceLimit } = Error;
  let sites: Frame[] = [];
  try {
    Error.stackTraceLimit = DEEPEST;
    Error.prepareStackTrace = (_, all) => {
      sites = all.map((site) => {
        const { getEnclosingLineNumber: line, getEnclosingColumnNumber: column } = site as unknown as Record<string, (() => number | null) | undefined>;
        const file = site.getScriptNameOrSourceURL() ?? '', at = line?.call(site), name = site.getFunctionName();
        return { file, line: site.getLineNumber() ?? 0, column: site.getColumnNumber() ?? 0, name, inside: at ? `${file} ${at}:${column?.call(site)}` : name && `${file} ${name}` };
      });
      return '';
    };
  } catch {
    // the app has locked `Error`: the text is still there
  }
  const { stack = '' } = new Error();
  if (!sites.length) sites = written(stack);
  try {
    Error.stackTraceLimit = stackTraceLimit;
    if (had) Object.defineProperty(Error, 'prepareStackTrace', had);
    else delete (Error as { prepareStackTrace?: unknown }).prepareStackTrace;
  } catch {
    // as above
  }
  return sites.filter(({ file }) => !file.includes(SCRIPT));
}

/** From the first call in the app's own code up to a library that called it, as React does. A bundler may put both into one script: then only its map tells them apart. */
async function ownFrames(frames: Frame[]): Promise<OwnFrame[]> {
  const own: OwnFrame[] = [];
  for (const frame of frames) {
    const place = isOwnCode(frame.file) ? await original(frame) : null;
    if (place && !/node_modules/.test(place.file)) own.push({ ...frame, place: { file: place.file, line: place.line ?? 0, column: place.column ?? 0, name: frame.name } });
    else if (own.length) break;
    if (own.length === MOST_FRAMES) break;
  }
  return own;
}

/** supabase-js makes the address of a request in the very call of the app, but sends it later. By then nobody knows any more who called. */
function watchAddresses(): void {
  const Own = window.URL, { prototype } = Own;
  const Watched = new Proxy(Own, { construct(target, args, by) {
    let url: URL;
    try {
      url = Reflect.construct(target, args, by === Watched ? target : by) as URL;
    } catch (error) {
      throw withoutTool(error);
    }
    const from = typeof args[0] === 'string' ? args[0] : '';
    if (from.includes('/rest/v1/')) quietly(() => {
      const last = made.at(-1), frames = framesNow();
      // `from()` makes one, and `select()` a copy of it right away.
      if (last?.turn === turn && last.url.href === url.href) made.pop();
      made.push({ url, turn, frames });
      if (made.length > MOST_MADE) made.shift();
      queueMicrotask(() => { turn++; });
    });
    return url;
  } });
  if (!Reflect.set(window, 'URL', Watched)) return;          // the app has locked it: then no line is known
  Reflect.set(prototype, 'constructor', Watched);
  onRemove(() => {
    if (window.URL === Watched) window.URL = Own;
    if (prototype.constructor === Watched) prototype.constructor = Own;
  });
}

function framesOf(href: string): Frame[] {
  // It may look at the address once more right before it sends it. That is not where the app has asked.
  while (made.at(-1)?.turn === turn && made.at(-1)!.url.href === href) made.pop();
  const at = made.findIndex(({ url }) => url.href === href), frames = at < 0 ? used.get(href) ?? [] : made.splice(at, 1)[0]!.frames;
  used.delete(href);
  used.set(href, frames);
  if (used.size > MOST_MADE) used.delete(used.keys().next().value!);
  return frames;
}

// ---- Which call of a function

/**
 * Whether both can be from one call of a function: they stand in it at two places, and nothing says that others have called it.
 * The answer is how far out that function is, -1 for none: many functions can have one that calls them all.
 */
function sharedBy(one: OwnFrame[], other: OwnFrame[]): number {
  return one.findIndex(({ inside, line, column }, i) => inside !== null && other.some((frame, j) => frame.inside === inside && (frame.line !== line || frame.column !== column)
    && one.slice(i + 1).every((outer, k) => !other[j + 1 + k] || other[j + 1 + k]!.inside === outer.inside)));
}

/** A function that ran to this very place already is being called again. */
const wasHere = ({ stacks }: Job, frames: OwnFrame[]): boolean => stacks.some((stack) => stack.length > 0 && stack.length === frames.length && stack.every((one, i) => one.inside === frames[i]!.inside && one.line === frames[i]!.line && one.column === frames[i]!.column));

/** If its click is being handled right now, a function begins. Else it may go on after an answer, and then the click is the one that began it. */
function jobOf(frames: OwnFrame[], sent: Sent): Job {
  const { clickId, label, isSure, at } = sent, isOpen = (one: Sent): boolean => one.ended === null || at - one.ended < PAUSE;
  const canGoOn = (job: Job): boolean => job.sent.some(isOpen) && (!isSure || job.clickId === clickId) && !wasHere(job, frames);
  const near = (job: Job): number => Math.min(...job.stacks.map((stack) => sharedBy(frames, stack)).filter((i) => i >= 0));       // Infinity: none
  const open = jobs.filter(canGoOn).map((job) => ({ job, far: near(job) })), nearest = Math.min(...open.map(({ far }) => far));
  const those = open.filter(({ far }) => far === nearest && far < Infinity).map(({ job }) => job), found = those.filter((job) => job.clickId === clickId).at(-1) ?? those.at(-1);
  const job = found ?? { id: crypto.randomUUID(), clickId, label, stacks: [], sent: [] };
  if (!found) jobs.push(job);
  if (jobs.length > MOST_JOBS) jobs.shift();
  job.stacks.push(frames);
  job.sent.push(sent);
  return job;
}

// ---- What is told

const parsed = (text: unknown): unknown => {
  try {
    return typeof text === 'string' ? JSON.parse(text) : null;
  } catch {
    return null;
  }
};
/** The rows that the collector looks at, and one that says that there are more. */
const firstOf = (rows: unknown): unknown => (Array.isArray(rows) ? rows.slice(0, MOST_ROWS + 1) : rows);
const countOf = (rows: unknown): number => (Array.isArray(rows) ? rows.length : rows === null || rows === undefined ? 0 : 1);

/** An own request to the database, with the headers that the app sent there last. */
async function rowsAt(base: string, table: string, query: [string, string][], schema: string): Promise<unknown[]> {
  const given = headersAt.get(base);
  if (!given) throw new Error('not seen');
  const headers = new Headers({ accept: 'application/json', 'accept-profile': schema });
  for (const name of ['apikey', 'authorization', 'x-client-info']) if (given.has(name)) headers.set(name, given.get(name)!);
  const answer = await ownFetch(`${base}/${encodeURIComponent(table)}?${new URLSearchParams(query)}`, { headers, signal: AbortSignal.timeout(LOOK_MS) });
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  const rows: unknown = await answer.json();
  if (!Array.isArray(rows)) throw new Error('no rows');
  return rows;
}

/** PostgREST does not say how many rows a DELETE took. Only a request that names its row is worth another one. */
async function leftAfter({ method, prefer, status, base, table, query, schema }: Pick<RestCall, 'method' | 'prefer' | 'status' | 'base' | 'table' | 'query' | 'schema'>): Promise<number | null> {
  if (method !== 'DELETE' || status >= 400 || /return=representation/.test(prefer) || !query.some(([name, value]) => name === 'id' && value.startsWith('eq.'))) return null;
  const filters = query.filter(([name]) => !['select', 'order', 'limit', 'offset'].includes(name));
  return rowsAt(base, table, [['select', 'id'], ...filters, ['limit', '1']], schema).then(({ length }) => length, () => null);
}

let placing: Promise<unknown> = Promise.resolve();            // one after the other, as they were sent
let isTaken = false;                                         // the collector answers this page
let isRefused = false;                                       // the app wants a key that this page does not have
let waiting: RestCall[] = [];
let telling: Promise<void> = Promise.resolve();
const unfinished = new Map<string, RestCall>();              // writes that have an answer, while the page still looks for their lines

const isAnswer = (answer: any): boolean => typeof answer?.taken === 'number';
const send = (calls: RestCall[]): Promise<any> => ask('supabase', { tab: window.__BUT_WHY_PAGE__.tab, calls }, calls.length > 0);

/** The first message is empty: a browser that the app does not know, as one behind a tunnel, sends no rows. */
function knock(): Promise<void> {
  return telling = telling.then(async () => {
    if (isTaken || isRefused) return;
    const answer = await send([]);
    isTaken = isAnswer(answer);
    isRefused = answer?.why === 'key';
  });
}

/** One message after the other. */
function tell(): Promise<void> {
  if (!waiting.length) return telling;
  void knock();
  return telling = telling.then(async () => {
    if (!isTaken || !waiting.length) return;
    const calls = waiting;
    waiting = [];
    const answer = await send(calls);
    if (isAnswer(answer) || !answer?.why) return;
    isTaken = false;
    waiting = [...calls, ...waiting].slice(-MOST_WAITING);
  });
}

/** Null: they are not in order, which the app will hear, or they can be read only once, and that belongs to the app. */
function headersOf(given: HeadersInit | undefined): Headers | null {
  if (!given || (Symbol.iterator in given && !(given instanceof Headers) && !Array.isArray(given))) return null;
  try {
    return new Headers(given);
  } catch {
    return null;
  }
}

/** Follows a request if supabase-js sends it. The address alone does not say so: an app can have one like it. */
function follow(request: PageRequest, address: URL, given: HeadersInit | undefined, body: unknown, isSure: boolean): ReturnType<Parameters<typeof followWith>[0]> {
  const [, path, rpc, name] = REST.exec(address.pathname) ?? [], headers = name ? headersOf(given) : null;
  // What a write says has to be known, or it would look like one that says nothing.
  if (!name || !headers || (typeof body !== 'string' && !rpc && !/^(?:GET|HEAD|DELETE)$/.test(request.method)) || !(headers.has('apikey') || /^supabase/i.test(headers.get('x-client-info') ?? ''))) return null;
  const { method } = request, base = address.origin + path, at = Date.now(), frames = framesOf(address.href);
  const { clickId, label } = request, mine: Sent = { clickId, label, isSure, ended: null, at: performance.now() };
  headersAt.set(base, headers);
  void knock();
  const placed = placing = Promise.all([ownFrames(frames).catch(() => []), placing]).then(([own]) => {
    const job = jobOf(own, mine);
    Object.assign(request, { clickId: job.clickId, label: job.label });
    return { clickId: job.clickId, label: job.label, job: job.id, places: own.map(({ place }) => place) };
  });
  const id = `page-${crypto.randomUUID()}`, sent = parsed(body), end = (): void => { mine.ended = performance.now(); };
  return { id, failed: end, async answered(response, read) {
    const done = Date.now();
    end();
    const call = { base, schema: headers.get(/^(?:GET|HEAD)$/.test(method) ? 'accept-profile' : 'content-profile') ?? 'public', table: decodeURIComponent(name), rpc: rpc !== undefined, method,
      query: [...address.searchParams].filter(([name]) => name !== 'apikey') as [string, string][], prefer: headers.get('prefer') ?? '', status: response.status, id, range: response.headers.get('content-range'), body: firstOf(sent), sent: countOf(sent), json: null as unknown, got: 0, cut: false, left: null as number | null,
      at, done, clickId, label, job: null as string | null, places: [] as RestCall['places'] };
    if (!/^(?:GET|HEAD)$/.test(method)) unfinished.set(id, call);
    await read;
    const { json } = request;
    Object.assign(call, { json: firstOf(json), got: countOf(json), cut: isDropped(request) || (json === null && method === 'GET' && response.ok) });
    call.left = await leftAfter(call);
    Object.assign(call, await placed);
    if (!/^(?:GET|HEAD)$/.test(method) && !unfinished.delete(id)) return;            // the page was left, and has told it
    waiting = [...waiting, call].slice(-MOST_WAITING);
    await tell();
  } };
}

/** What the cell holds now. Only a database that this page has asked before is asked, with the rights that the person has there. */
export async function lookAt({ base, schema, table, column, key }: Look): Promise<Looked> {
  try {
    const [row] = await rowsAt(base, table, [['select', [...new Set([...Object.keys(key), column])].join(',')], ...Object.entries(key).map(([name, value]): [string, string] => [name, `eq.${value}`]), ['limit', '1']], schema);
    return row === undefined ? { gone: true } : { stored: (row as Record<string, never>)[column] ?? null };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** An app may save and go to another page at once. What it wrote is told then, without the line if that is not known yet. */
function onLeave(): void {
  const calls = [...waiting.filter(({ method }) => !/^(?:GET|HEAD)$/.test(method)), ...unfinished.values()];
  unfinished.clear();
  waiting = [];
  if (isTaken && calls.length) void send(calls);
}

export function watchSupabase(): void {
  watchAddresses();
  followWith(follow);
  listen('pagehide', onLeave);
}

/** What waits is told before a question. By then the page may have the key. */
export function settle(): Promise<void> {
  isRefused = false;
  return tell();
}
