import { randomBytes, randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { IN_PAGE, LIBRARY, PYTHON_LOADED } from '../command/lines.js';
import { LOCAL } from '../shared/page.js';
import { giveProof, tokenOf } from '../shared/proof.js';
import type { Answer, AppEvent, Cell, Command } from '../shared/protocol.js';
import { oneLine } from '../shared/sentences.js';
import { isInPage } from '../shared/supabase.js';
import { texts } from '../shared/text.js';
import { unpacked } from '../shared/value.js';
import { answerAi, answerPage } from './api.js';
import { tablesOf } from './cells.js';
import type { AiQuestion } from './evidence.js';
import { RemoteDatabases } from './remote.js';
import { HistoryStore, LATE, type Database, type Now } from './store.js';
import { storedText } from './stored.js';

type Watching = { name: string; known: boolean };
type Question = Command extends infer Each ? Each extends Command ? Omit<Each, 'id'> : never : never;

export interface Collector { url: string; token: string; store: HistoryStore; readNow(cell: Cell): Promise<Now>;
  root(run: string): string | null;                          // the project root of that command
  onWatching(run: string, listener: (event: Watching) => void): void; close(): Promise<void>;
  isPython?(root: string): boolean }                          // whether a process of Python has reported for the project in this folder

const ANSWER = 7_500;                                        // ms for the app: 5 s to connect, 2 s for the query (see reader.ts)
const ARRIVAL = 2_000;                                       // ms for events that are on their way
const FEW = 3;                                               // names of one database that a card asks: every one costs a connection
const PATIENCE = 1_000;                                      // ms until the next name is asked too: a process may stand at a breakpoint

/**
 * Takes what the app's processes report and asks them for what the database holds now. Only this computer can reach it. Without the token
 * it tells who it is, and gives a page of this computer the key to its questions, and nothing else. `wait`: that of `RemoteDatabases`.
 */
export async function startCollector({ wait }: { wait?: number } = {}): Promise<Collector> {
  const store = new HistoryStore();
  const key = randomBytes(32).toString('hex'), token = tokenOf(key);
  const roots = new Map<string, string>();
  const processes = new Map<ServerResponse, { run: string; process: string }>();                       // the open answers to `GET /commands`
  const opened = new Set<string>();                          // processes that have ever done so
  const questions = new Map<string, { run: string; line: string; done: (answer: Answer | null) => void }>();
  const common = new Map<string, Set<string>>();             // by root: what every command there hears
  let anyLibrary = false;                                    // some command has loaded one
  const python = new Set<string>();                          // roots where a process of Python has reported
  const taking = new Set<Promise<void>>();                   // batches of events that are still arriving
  const batches = new Map<string, { no: number; mark: string; taken: Promise<void> }>();       // the last one of every process
  const watched = new Map<string, { events: Map<string, Watching>; listeners: Set<(event: Watching) => void> }>();

  /** The first answer counts: a process that does not know this database says nothing. Null: none can be asked, or all are gone. */
  const ask = (run: string, question: Question, limit = ANSWER): Promise<Answer | null> | null => {
    const asked = [...processes].filter(([, its]) => its.run === run);
    if (!asked.length) return null;
    const id = randomUUID(), line = lineOf({ id, ...question });
    return new Promise((resolve) => {
      const done = (answer: Answer | null): void => {
        clearTimeout(timer);
        questions.delete(id);
        resolve(answer);
      };
      const timer = setTimeout(() => done({ id, error: { code: null, message: 'timeout' } }), limit).unref();
      questions.set(id, { run, line, done });
      for (const [stream] of asked) stream.write(line);
    });
  };
  const remote = new RemoteDatabases(ask, (event, run, from) => void store.add([event], run, from, batches.get(from)?.mark).catch(lost),
    (process, late = LATE) => (opened.has(process) ? store.isThere(process, late) : null), wait, (run, db) => void store.forgetCatalog(run, db).catch(lost),
    (run, name) => hear(run, name, false), (run, db) => store.isAwaited(run, db));
  store.isRemote = (run, db) => remote.has(run, db);
  store.mayBe = (run, db, identity) => remote.mayBe(run, db, identity);
  store.askCatalog = (run, db) => (isInPage(db) ? null : remote.has(run, db) ? remote.catalog(run, db) : ask(run, { do: 'catalog', db }));

  const readFrom = async (database: Database, cell: Cell, limit: number): Promise<Now> => {
    const { run, db, catalog } = database;
    const answer = await (remote.has(run, db) ? remote.read(run, db, cell, limit) : ask(run, { do: 'read', db, cell }, limit));
    if (!answer) throw new Error('not connected');
    if ('gone' in answer) return { gone: true };
    if ('value' in answer) {
      const type = tablesOf(catalog!).find(cell)?.columns.find(({ column }) => column === cell.column)?.type ?? '';
      const stored = storedText(answer.value, type);
      if (stored !== undefined) return { stored };
    }
    const { code, message } = 'error' in answer ? answer.error : { code: null, message: 'not readable' };
    if (code === '42703' || code === '42P01') void store.refresh(database);        // no such column or table: our catalog is old
    throw new Error(message);
  };

  /** An app can have many names for one database. They are asked one after the other, the newest first, and a card waits as long as for one. */
  const readNow = async (cell: Cell): Promise<Now> => {
    const end = Date.now() + ANSWER, answers: Promise<Now>[] = [];
    for (const database of store.known(cell.db).reverse().slice(0, FEW)) {
      answers.push(readFrom(database, cell, end - Date.now()));
      const first = await Promise.race([Promise.any(answers).catch(() => null), sleep(PATIENCE, null, { ref: false })]);
      if (first) return first;
    }
    return Promise.any(answers).catch(({ errors: [first] }: AggregateError) => ({ error: (first as Error | undefined)?.message ?? 'not connected' }));
  };

  const watchedBy = (run: string) => {
    const its = watched.get(run) ?? { events: new Map<string, Watching>(), listeners: new Set<(event: Watching) => void>() };
    watched.set(run, its);
    return its;
  };
  /** Tells what came so far, then everything new. */
  const listen = (run: string, listener: (event: Watching) => void): (() => void) => {
    const { events, listeners } = watchedBy(run);
    events.forEach(listener);
    listeners.add(listener);
    const commands = [...watched].filter(([, its]) => its.listeners.size);
    if (commands.length > 1) for (const [one] of commands) hear(one, 'other command');
    return () => { listeners.delete(listener); };
  };
  const hear = (run: string, name: string, known = true): void => {
    const { events, listeners } = watchedBy(run), id = JSON.stringify([name, known]);
    if (events.has(id)) return;                              // every process of a command reports the same libraries
    events.set(id, { name, known });
    for (const listener of listeners) listener({ name, known });
  };

  /**
   * What the lines in the terminal need. For the command itself: its first answer, and the first of a local server without the tool ('elsewhere').
   * For every command in the same project: a library was loaded, there or where its servers ask; the first query of Drizzle, of Prisma and of
   * neither in a request. For every command: a library was loaded in some project.
   */
  const notice = (run: string, root: string, events: AppEvent[]): void => {
    const names = common.get(root) ?? new Set<string>();
    common.set(root, names);
    for (const event of events) {
      if (event.t === 'response' && event.status !== 503) hear(run, 'response');        // 503: the page of Nuxt that waits for the app
      if (event.t === 'child' && event.unwatched) hear(run, 'elsewhere');
      if (event.t === 'child' && event.id && !names.has('library')) {
        const { run: asked = '' } = store.request(event.id) ?? {};
        if (common.get(roots.get(asked) ?? '')?.has('library')) names.add('library');
      }
      if (event.t === 'watching' && event.known && PYTHON_LOADED.test(event.name)) {
        python.add(root);
        store.reported(run);
      }
      if (event.t === 'watching' && event.known && LIBRARY.test(event.name)) {
        names.add('library');
        anyLibrary = true;
      }
      if ('via' in event && event.via) names.add(event.via === 'prisma' ? 'Prisma query' : 'Drizzle query');
      else if ((event.t === 'sql' || event.t === 'docs') && event.requestId) names.add('query');
    }
    for (const [other, its] of roots) {
      if (its === root) for (const name of names) hear(other, name);
      if (anyLibrary) hear(other, 'other library');
    }
  };

  /** The app does not send it again, it would only fail again. The message of JSON.parse shows a part of the text. */
  const lost = (error: Error): void => {
    store.forgotWrites = true;
    process.emitWarning(`could not read events of the app, a write may be missing (${error instanceof SyntaxError ? 'not a list in JSON' : oneLine(error.message)})`, 'But Why');
  };

  /** An app whose call timed out, as at a breakpoint, sends the same batch again. Until its body is complete a batch does not count. */
  const takeOnce = async (request: IncomingMessage): Promise<void> => {
    const from = headerOf(request, 'process'), no = Number(headerOf(request, 'batch'));
    const text = await textOf(request), last = batches.get(from);
    if (last && no && no <= last.no) return last.taken;
    const mark = headerOf(request, 'mark'), taken = take(text, headerOf(request, 'run'), headerOf(request, 'root'), from, mark).catch((error: Error) => {
      lost(error);
      throw error;
    });
    if (no) batches.set(from, { no, mark, taken });
    return taken;
  };

  const take = async (text: string, run: string, rootHeader: string, from: string, mark: string): Promise<void> => {
    const events = JSON.parse(text) as AppEvent[], root = decodeURIComponent(rootHeader);
    if (!Array.isArray(events)) throw new SyntaxError('Not a list of events');
    // In place, so that nothing holds on to the raw values. What `unpacked` remembers of them, the history forgets when it takes the event.
    for (const [i, event] of events.entries()) if (event?.t === 'sql' && event.packed) events[i] = unpacked(event);
    if (root) roots.set(run, root);
    for (const event of events) {
      if (event.t === 'watching') hear(run, event.name, event.known);
      if (event.t === 'watching' && event.zone !== undefined) store.reported(run, event.zone);
      if (event.t === 'database') remote.told(event, run, from);
    }
    for (const db of new Set(events.flatMap((event) => ('db' in event ? event.db : [])))) remote.used(run, db);
    notice(run, root, events);
    await store.add(events.filter(({ t }) => t !== 'watching' && t !== 'database'), run, from, mark);
  };

  /** An answer that stays open and gets a line now and then. */
  const stream = (response: ServerResponse, closed: () => void): void => {
    response.on('error', () => {}).on('close', closed);
    response.writeHead(200, { 'content-type': 'application/x-ndjson' }).flushHeaders();
  };

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const { method, headers } = request;
    if (method === 'GET' && letIn(key, request, response)) return;
    // The page of another website can reach this port under a name of its own.
    if (!/^127\.0\.0\.1(?::\d+)?$/.test(headers.host ?? '')) return void response.writeHead(403).end();
    const { pathname, searchParams } = new URL(request.url!, 'http://127.0.0.1'), endpoint = `${method} ${pathname}`;
    // Who asks for `/health` keeps the token back: another program may have this port by now.
    if (endpoint !== 'GET /health' && headers.authorization !== `Bearer ${token}`) return void response.writeHead(401).end();
    giveProof(token, request, response);
    switch (endpoint) {
      case 'GET /health': return void response.end();
      case 'POST /events': {
        const taken = takeOnce(request);
        taking.add(taken);
        await taken.finally(() => taking.delete(taken));
        return void response.end();
      }
      case 'GET /commands': {
        const its = { run: headerOf(request, 'run'), process: headerOf(request, 'process') };
        stream(response, () => {
          processes.delete(response);
          if (![...processes.values()].some(({ process }) => process === its.process)) store.connected(its.process, false);
        });
        processes.set(response, its);
        opened.add(its.process);
        store.connected(its.process, true);
        remote.heard(its.process);
        for (const { run, line } of questions.values()) if (run === its.run) response.write(line);        // it may be the one that an open question is for
        return;
      }
      case 'POST /answers': {
        const reply = await bodyOf(request) as Answer;
        questions.get(reply.id)?.done(reply);
        return void response.end();
      }
      case 'GET /watching': {
        let stop = (): void => {};
        stream(response, () => stop());
        stop = listen(searchParams.get('run') ?? '', (event) => response.write(lineOf(event)));
        return;
      }
    }
    const name = method === 'POST' ? /^\/api\/([\w-]+)$/.exec(pathname)?.[1] : undefined;
    if (!name && endpoint !== 'POST /ai') return void response.writeHead(404).end();
    const result = await (async () => {
      // The answer knows everything that was sent before the question. An app that stands at a breakpoint may never finish its batch.
      const earlier = Promise.race([Promise.allSettled(taking).then(() => true), sleep(ARRIVAL, false, { ref: false })]);
      const body = await bodyOf(request), all = await earlier && !headerOf(request, 'late');
      await store.settled();
      if (name) {
        const run = headerOf(request, 'run'), given = await answerPage(collector, name, body, !all, run);
        if (name === 'supabase' && (given as { taken: number }).taken) {
          hear(run, IN_PAGE);
          notice(run, roots.get(run) ?? '', [{ t: 'watching', name: IN_PAGE, known: true }]);
        }
        return given;
      }
      return answerAi(collector, body as AiQuestion, [...processes.values()].map(({ run }) => run), !all);
    })().catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
    response.writeHead(200, { 'content-type': 'application/json' }).end(result === undefined ? '' : JSON.stringify(result));
  };

  const server = http.createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(error instanceof SyntaxError || error instanceof URIError ? 400 : 500);
      response.end();
    });
  });
  server.keepAliveTimeout = 0;                               // else a batch may be sent on a connection that is just being closed
  server.headersTimeout = server.requestTimeout = 0;         // an app may stand at a breakpoint in the middle of a request
  await new Promise<void>((resolve, reject) => { server.once('error', reject).listen(0, '127.0.0.1', resolve); });

  const collector: Collector = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token, store, readNow,
    root: (run) => roots.get(run) ?? null,
    isPython: (root) => python.has(root),
    onWatching: (run, listener) => void listen(run, listener),
    async close() {
      for (const { done } of [...questions.values()]) done(null);
      if (!server.listening) return;
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
  return collector;
}

/**
 * Gives a browser the key that the app asks it for. That it can reach this port at all shows that it runs on this computer. `/key`: for the
 * script in a page, which other websites cannot read. `/confirm`: for a page that may not ask here. A person opens it, and the key goes into
 * a cookie that no script can read, that comes with nothing but questions to the tool, and that no other website can use.
 */
function letIn(key: string, { url, headers: { host = '', origin = '' } }: IncomingMessage, response: ServerResponse): boolean {
  const { pathname, searchParams } = new URL(url!, 'http://127.0.0.1'), common = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  if (pathname === '/key') {
    const page = URL.parse(origin), isOurs = LOCAL.test(host) && page !== null && /^https?:$/.test(page.protocol) && page.origin === origin && LOCAL.test(page.host);
    if (isOurs) response.writeHead(200, { ...common, 'content-type': 'text/plain', 'access-control-allow-origin': origin, vary: 'origin' }).end(key);
    else response.writeHead(403, common).end();
    return true;
  }
  if (pathname !== '/confirm') return false;
  if (!LOCAL.test(host)) response.writeHead(403, common).end();
  else {
    const lang = searchParams.get('lang') === 'tr' ? 'tr' : 'en', [title, text] = texts[lang].page.confirmed;
    response.writeHead(200, { ...common, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      'set-cookie': `but-why=${key}; Path=/__but-why/; HttpOnly; SameSite=Strict` })
      .end(`<!doctype html><html lang="${lang}"><title>But Why</title><style>body{margin:20vh auto;max-width:28rem;padding:0 1rem;font:16px/1.5 system-ui;color:#17191d}</style><h1>${title}</h1><p>${text}</p></html>`);
  }
  return true;
}

const lineOf = (value: unknown): string => `${JSON.stringify(value)}\n`;
const headerOf = (request: IncomingMessage, name: string): string => String(request.headers[`x-but-why-${name}`] ?? '');

async function textOf(request: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts).toString('utf8');
}

const bodyOf = async (request: IncomingMessage): Promise<unknown> => JSON.parse(await textOf(request));
