import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import http, { type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { clearTimeout, setImmediate, setTimeout } from 'node:timers';
import { readOwnFile } from '../shared/own-file.js';
import { askForProof } from '../shared/proof.js';
import type { Answer, AppEvent, Cell, Command } from '../shared/protocol.js';
import { markOf } from '../shared/rules.js';
import { isOn, quietly, whenOff } from './guard.js';
import { Queue, type Item } from './queue.js';

export interface Target { url: string; token: string }
/** What goes out in one request. Without an answer the collector may have it all the same: it goes again as it was, under its number. */
interface Batch { no: number; token: string; items: Item[]; body: Buffer | null }
/** What this process can tell about its databases. */
export interface Answers {
  knows(db: string): boolean;
  read(cell: Cell, db: string): Promise<string | null | undefined>;      // undefined: the row is gone
  catalog(db: string): Promise<void>;                                    // sends the `catalog` event again
}

const PAUSE = 500;                                           // ms between two looks for a collector
const GONE = 10_000;                                         // ms without a collector, until nothing is kept for one
const FAREWELL = 500;                                        // ms a process that ends may stay for the last events
const LAST = 2 ** 17;                                        // bytes: more than that must not wait then, or the writes behind the last reads come too late
const HASTE = 500;                                           // ms a question of the page may wait for the events before it
const DOUBTS = 3;                                            // answers in a row that only a web server gave, until its port counts as taken

const { BUT_WHY_URL, BUT_WHY_TOKEN, BUT_WHY_FILE: file, BUT_WHY_RUN: run = '', BUT_WHY_ROOT: root = '' } = process.env;
const { request } = http;                                    // taken before the app or the tool changes it
const headers = { 'x-but-why-run': run, 'x-but-why-root': encodeURIComponent(root), 'x-but-why-process': randomUUID() };

let mark = markOf(run);

/** An id for a request of this command. */
export const newId = (): string => mark + randomUUID().slice(mark.length);

/** Runs a function outside every request of the app. What the tool does later belongs to none of them. */
export const outside = AsyncLocalStorage.snapshot();

let target = targetOf({ url: BUT_WHY_URL, token: BUT_WHY_TOKEN });
const waiting = new Queue();
let sent: Batch | null = null;                               // not answered yet
let count = 0;                                               // the batches of this process
let delivery: Promise<void> | undefined;                     // one request at a time, so that a commit never overtakes its write
let lost = false;                                            // the last `POST /events` reached no collector
let lostAt = 0;
let wake = (): void => {};
const lasting = new Map<string, AppEvent>();                 // what a new collector needs before anything else
let greeted = '';                                            // the token of the collector that has it
let replaced = '';                                           // the token of one whose port another program has now
let doubts = 0;

/** Sends an event to the collector. A collector that cannot be reached is not an error. */
export function send(event: AppEvent): void {
  if (!target || !isOn()) return;
  const key = lastingKey(event);
  if (key) lasting.set(key, event);
  if (event.t === 'models' || event.t === 'catalog') lasting.delete(`gone ${event.db}`);                 // it is back
  waiting.push(event, key !== null);
  deliver();
}

/** The same for an event about which the tool still asks something. It goes out in its place, and so do all that come after it. `better` must come to an end by itself. */
export function sendLater(event: AppEvent, better: Promise<AppEvent>): void {
  if (!target || !isOn()) return;
  const settle = waiting.hold(event);
  const end = (known?: AppEvent): void => {
    settle(known);
    if (target && isOn()) deliver();
  };
  beforeEnd(better.then(end, () => end()));
}

function lastingKey(event: AppEvent): string | null {
  return event.t === 'catalog' || event.t === 'models' || event.t === 'gone' ? `${event.t} ${event.db}` : event.t === 'watching' ? `watching ${event.name}` : null;
}

/** This process cannot be asked about a database any more. */
export function forget(db: string): void {
  if (!target || !isOn()) return;
  const word: AppEvent = { t: 'gone', db };
  send(word);
  waiting.push(() => letGo(word));
}

/** Only while something about a forgotten database waits, a new collector needs its catalog. */
function letGo(word: AppEvent): void {
  if (word.t !== 'gone' || lasting.get(`gone ${word.db}`) !== word) return;
  for (const kind of ['models', 'catalog', 'gone']) lasting.delete(`${kind} ${word.db}`);
}

whenOff(() => {
  waiting.clear();
  lasting.clear();
  sent = null;
});

function deliver(): void {
  watchEnd();
  delivery ??= outside(() => quietly(async () => {
    // What happens in one moment goes together. Not unref'ed: such an immediate may wait for the app's next I/O.
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    while (target && isOn() && (sent || waiting.length || (lasting.size && greeted !== target.token))) {
      const to = target, { token } = to;
      if (sent?.token !== token) {
        if (sent) waiting.putBack(sent.items);               // for a collector that is gone. The new one knows no numbers
        if (greeted !== token) waiting.greet(lasting.values());
        sent = { no: ++count, token, ...waiting.take() };
      }
      const { no, items, body } = sent;
      if (!body || await eventLine.post(to, '/events', body, no)) {
        if (body) [greeted, lost] = [token, false];
        sent = null;
        for (const item of items) if (typeof item === 'function') item();
        continue;
      }
      if (!lost) lostAt = Date.now();
      lost = true;
      if (Date.now() - lostAt > GONE) {
        waiting.putBack(items);
        waiting.clear();
        lasting.forEach((event) => letGo(event));
        sent = null;
      }
      if (leaving) break;
      await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, PAUSE).unref(); });
      findCollector();
    }
    delivery = undefined;
  }));
}

/** Whether everything that was sent so far has arrived. Waits for it, but not without a collector, and never longer than `HASTE`. */
export async function delivered(): Promise<boolean> {
  if ((!delivery && !waiting.isHeld) || lost) return !lost;
  return new Promise<boolean>((resolve) => {
    waiting.push(() => resolve(true));
    setTimeout(() => resolve(false), HASTE).unref();
  });
}

const headersOf = ({ token }: Target, text: string | Buffer, batch = 0): Record<string, string | number> =>
  ({ ...headers, 'x-but-why-mark': mark, 'x-but-why-batch': batch, authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });

/**
 * What an answer to `/health` without the proof means: another program has the port, and it is not asked again. Except after 400 and
 * 408, which a web server sends by itself, as when this process stood at a breakpoint for a minute before it could ask.
 */
function judge({ token }: Target, { statusCode }: IncomingMessage): void {
  if ((statusCode !== 400 && statusCode !== 408) || ++doubts >= DOUBTS) replaced = token;
}

/** A kept connection. Nothing of the app goes out on it before the collector has proven that it is there: another program may have its port. */
class Line {
  proven: Socket | undefined;
  private token = '';                                        // of the collector that has proven itself on it
  readonly agent = new http.Agent({ keepAlive: true, maxSockets: 1, timeout: 10_000 });             // not Node's own: the app may have put a proxy there

  /** As long as this connection is open, nobody else can have the collector's port. */
  isOpen({ token }: Target): boolean {
    return token === this.token && !!this.proven?.writable;
  }

  /** False: no collector took it. Any answer of the collector counts, the same batch would only fail again. */
  async post(to: Target, path: string, body: unknown, batch?: number): Promise<boolean> {
    const text = Buffer.isBuffer(body) ? body : JSON.stringify(body);
    // The collector may have closed a kept connection a moment ago. Then a new one tells whether it is still there.
    return (this.isOpen(to) && await this.call(to, path, text, batch)) || (await this.prove(to) && this.call(to, path, text, batch));
  }

  /** Lets the collector prove itself. The token does not go out for that. */
  async prove(to: Target): Promise<boolean> {
    return to.token !== replaced && this.call(to, '/health');
  }

  private call(to: Target, path: string, text?: string | Buffer, batch?: number): Promise<boolean> {
    const proof = askForProof(to.token);
    const options = text === undefined ? { headers: proof.headers } : { method: 'POST', headers: { ...headersOf(to, text, batch), ...proof.headers } };
    return new Promise((resolve) => {
      const call = request(to.url + path, { ...options, agent: this.agent }, (response) => {
        const isIt = proof.isIn(response);
        if (isIt) [this.proven, this.token, doubts] = [response.socket, to.token, 0];
        else {
          if (path === '/health') judge(to, response);
          response.destroy();
        }
        response.on('error', () => {}).on('close', () => resolve(isIt)).resume();
      });
      call.on('error', () => resolve(false)).on('timeout', () => call.destroy()).on('socket', (socket) => {
        socket.unref();
        // Before anything is written. In the meantime another question may have found out who is there.
        if (to.token === replaced || (text !== undefined && socket !== this.proven)) call.destroy();
      });
      call.end(text);
    });
  }
}

const eventLine = new Line(), answerLine = new Line();       // an answer does not wait for the events

/**
 * What the collector answers, asked over a new connection on which it has just proven itself. An older one may look open although the collector is
 * gone and another program has its port: this process was too busy to notice. Null: it is not there. Rejects when it goes before it answers.
 */
export async function askCollector(to: Target, path: string, options: http.RequestOptions, body?: Buffer): Promise<IncomingMessage | null> {
  const line = new Line();
  if (!await line.prove(to)) return null;
  const proof = askForProof(to.token), all = { ...options.headers, ...proof.headers, authorization: `Bearer ${to.token}` };
  return new Promise((resolve, reject) => {
    const call = request(to.url + path, { ...options, headers: all, agent: line.agent }, (answer) => {
      const isIt = proof.isIn(answer);
      if (!isIt) answer.destroy();
      resolve(isIt ? answer : null);
    });
    call.on('error', reject).on('close', () => line.agent.destroy()).on('socket', (socket) => {
      socket.unref();
      if (socket !== line.proven) call.destroy();            // before anything is written
    });
    call.end(body);
  });
}

/** Whether this collector still answers. Another program may have its port by now. */
export async function isThere(to: Target): Promise<boolean> {
  const line = new Line();
  return line.prove(to).finally(() => line.agent.destroy());
}

/** `process.exit()` and a crash wait for nobody. What is written into an open connection now, the system still delivers. */
function lastWords(): void {
  if (!target || !eventLine.isOpen(target)) return;
  waiting.release();
  waiting.dropReads(LAST);
  const parts: Buffer[] = [];
  while (waiting.length) {
    const { body } = waiting.take();
    if (!body) break;
    const head = Object.entries(headersOf(target, body, ++count)).map(([name, value]) => `${name}: ${value}\r\n`).join('');
    parts.push(Buffer.from(`POST /events HTTP/1.1\r\nhost: ${new URL(target.url).host}\r\n${head}\r\n`), body);
  }
  // In one go, a second write would wait for this process. The same connection, so nothing overtakes the last request.
  if (parts.length) eventLine.proven!.write(Buffer.concat(parts));
}

/** Only an address on this computer: what the app reads from its database never leaves it. */
function targetOf({ url, token }: { url?: unknown; token?: unknown }): Target | null {
  const address = typeof url === 'string' && /^http:\/\/127\.0\.0\.1:\d+(?=\/?$)/.exec(url)?.[0];
  return address && typeof token === 'string' ? { url: address, token } : null;
}

/** Another terminal's command may have started a new collector and written its address into the file. */
function findCollector(): void {
  if (!file) return;
  try {
    const next = targetOf(JSON.parse(readOwnFile(file)));
    // The same command now reports to a new history. Requests of the old one are no longer on their way.
    if (next && next.token !== target?.token) mark = markOf(randomUUID());
    target = next ?? target;
  } catch {
    // not there, half written or of another user: the next look comes soon
  }
}

/** The collector this process reports to. */
export const currentCollector = (): Target | null => target;

/** The one that takes the place of `gone`: when its terminal closes, the command in another terminal starts one within 2 seconds. */
export async function nextCollector(gone: Target): Promise<Target | null> {
  for (const end = Date.now() + 2_000; file && Date.now() < end;) {
    findCollector();
    if (target && target.token !== gone.token) return target;
    await new Promise<void>((resolve) => { setTimeout(resolve, 50).unref(); });
  }
  return null;
}

let listening = false;

/** From now on the collector can ask this process. */
export function listen(answers: Answers): void {
  if (listening || !target) return;
  listening = true;
  outside(() => quietly(async () => {
    while (isOn()) {
      const to = target!;
      if (await answerLine.prove(to)) await commands(to, (command) => obey(to, command, answers));
      await new Promise<void>((resolve) => { setTimeout(resolve, PAUSE).unref(); });
      findCollector();
    }
  }));
}

/** One long answer with a command per line. Resolves when it ends. */
async function commands(to: Target, take: (command: Command) => Promise<void>): Promise<void> {
  const answer = await askCollector(to, '/commands', { headers }).catch(() => null);
  if (!answer) return;
  deliver();                                                 // a new collector knows nothing of this process yet
  let rest = '';
  await new Promise<void>((resolve) => {
    answer.setEncoding('utf8').on('data', (part: string) => {
      const lines = (rest + part).split('\n');
      rest = lines.pop()!;
      for (const line of lines) if (line.trim()) quietly(() => take(JSON.parse(line)));
      if (!isOn()) answer.destroy();
    }).on('error', () => {}).on('close', resolve);
  });
}

async function obey(to: Target, command: Command, answers: Answers): Promise<void> {
  const { id, db } = command;
  if (command.do === 'ask' || !answers.knows(db)) return;    // another process does
  const ask = async (): Promise<Omit<Answer, 'id'>> => {
    if (command.do === 'read') {
      const value = await answers.read(command.cell, db);
      return value === undefined ? { gone: true } : { value };
    }
    await answers.catalog(db);
    await new Promise<void>((resolve) => { waiting.push(resolve); deliver(); });
    return { done: true };
  };
  await answerLine.post(to, '/answers', { id, ...await ask().catch((error: Error & { code?: unknown }) =>
    ({ error: { code: typeof error.code === 'string' ? error.code : null, message: error.message } })) });
}

const unfinished = new Set<Promise<unknown>>();
let watched = false;
let leaving = false;
let gaveUp = false;

/** A process that ends waits a moment for this too. */
export function beforeEnd(work: Promise<unknown>): void {
  watchEnd();
  unfinished.add(work);
  const done = (): void => { unfinished.delete(work); };
  work.then(done, done);
}

function watchEnd(): void {
  if (watched) return;
  watched = true;
  const { emit } = process;
  // Not listeners: Node asks again after the wait, and the app's own `beforeExit` listeners would run twice.
  process.emit = function (this: NodeJS.Process, ...args: unknown[]) {
    if (args[0] === 'exit') quietly(lastWords);
    return args[0] === 'beforeExit' && quietly(stay) ? true : Reflect.apply(emit, this, args);
  } as typeof process.emit;
}

/** Called when the process has nothing left to do. True: it stays until the last events are out, at most half a second. */
function stay(): boolean {
  if (gaveUp || !(delivery || unfinished.size)) return false;
  leaving = true;
  const limit = setTimeout(() => { gaveUp = true; }, FAREWELL);
  waiting.dropReads(LAST);
  wake();
  outside(async () => {
    await Promise.allSettled(unfinished);
    await Promise.allSettled([delivery]);
    clearTimeout(limit);
    leaving = false;
  });
  return true;
}
