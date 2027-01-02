import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Socket } from 'node:net';
import { clearTimeout, setTimeout } from 'node:timers';
import { Postgres } from '../questions/postgres.js';
import { KEEP, LIMIT, NO_WAY, noWay, type Ask, type Questions } from '../questions/types.js';
import type { Cell, Scalar } from '../shared/protocol.js';
import { systemTexts } from '../shared/text.js';
import { current, runWithCall } from './context.js';
import { isOn, quietly } from './guard.js';
import { beforeEnd, forget, listen, outside, send } from './link.js';

export { KEEP, LIMIT, noWay, type Ask, type Questions };

interface Reader { ask: Ask; questions: Questions;
  told: Promise<void> }                                      // the last catalog that was asked for
/** A connection of our own. `close(true)`: at once, also in the middle of a question. `isOwed`: the last question has no answer yet, and until then nobody can close it. */
export interface Line { ready: Promise<unknown>; ask(sql: string, params: Scalar[]): Promise<Scalar[][]>; isOpen(): boolean; isOwed?(): Promise<boolean>; close(now: boolean): Promise<unknown> }

const CONNECT = 5_000;                                       // a database far away needs about ten round trips
const MOST = 3;                                              // connections of our own at once in this process: an app's user is often allowed only a few
const LATE = 'late';                                         // of an error that is no answer: the time was up
const RESTS = 'rests';                                       // of the same error when nobody was asked, so it is no attempt
const PATIENCE = 5;                                          // attempts without an answer
const AGAIN = 7_000;                                         // ms until a connection that owes an answer is asked again. Longer than all of them together, two seconds each, can hold an app
const REST = 120_000;                                        // ms after five questions without an answer. PgBouncer lets nobody wait longer, unless it is told to
const ALIVE = 1_000;                                         // ms after which an app without our connections has ended. Longer than `stay` in link.ts holds it
const readers = new Map<string, Reader>();

/**
 * Tells the tool how to ask this database on a connection of its own. The first time it also sends the catalog.
 */
export function addReader(db: string, query: Ask, questions: Questions = new Postgres()): void {
  if (readers.has(db)) return;
  readers.set(db, { ask: (sql, params, keep) => outside(() => runWithCall({ requestId: null, site: null }, 'tool', () => query(sql, params, keep))),
    questions, told: Promise.resolve() });
  listen({ knows: (name) => readers.has(name), read: readCell, catalog: refreshCatalog });
  outside(() => introduce(db));
}

/**
 * Nobody in the app uses this name any more. A catalog that is on its way still arrives, or nothing that was read under the name could be shown.
 * The name can be added again at any time.
 */
export function forgetReader(db: string): void {
  const told = readers.get(db)?.told;
  readers.delete(db);
  waiting.delete(db);
  void Promise.resolve(told).catch(() => {}).then(() => quietly(() => { if (!readers.has(db) && !waiting.has(db)) forget(db); }));
}

/** Nothing of this database can be shown before the collector has its catalog, so this goes on until it works. */
function introduce(db: string, wait = 5_000): void {
  const reader = readers.get(db);
  if (!isOn() || !reader) return;
  const first = refreshCatalog(db, 0);
  beforeEnd(first);
  first.catch(({ message, code }: Error & { code?: string }) => {
    if (readers.get(db) !== reader) return;                  // forgotten in the meantime
    if (code === NO_WAY) {
      reader.ask = () => Promise.reject(noWay(message));                         // answers, but never tries again
      return sayNothing(message);
    }
    if (code === LATE && isLastAttempt(db)) return;
    // Silent about a database that is not there: the app has dropped it by now, or finds that out itself.
    if (wait === 5_000 && code !== '3D000' && code !== 'P1003') sayNoReader(message);
    setTimeout(() => { if (readers.get(db) === reader) introduce(db, Math.min(wait * 2, 60_000)); }, wait).unref();
  });
}

const unanswered = new WeakMap<Reader, number>();

/** Counts an attempt without an answer. At a pooler that lets everybody in and has no connection left, the tool would only be one more that waits. */
function isLastAttempt(db: string): boolean {
  const reader = readers.get(db);
  if (!reader) return true;
  const attempts = (unanswered.get(reader) ?? 0) + 1;
  unanswered.set(reader, attempts);
  return attempts >= PATIENCE;
}

/** The app has got a new connection to this database, so the tool may get one too. */
export function tryAgain(db: string): void {
  const reader = readers.get(db);
  if (!reader || (unanswered.get(reader) ?? 0) < PATIENCE) return;
  unanswered.delete(reader);
  outside(() => introduce(db, 10_000));                      // longer than the first wait: the terminal has its line already
}

const say = (line: string): void => { process.stderr.write(`but-why: ${line}\n`); };
const sayNoReader = (reason: string): void => say(systemTexts().tool.noReader(reason));

const said = new Set<string>();

/** Once for each reason: an app can have many clients of one database. */
export function sayNothing(reason: string): void {
  if (!said.has(reason)) say(systemTexts().tool.nothing(reason));
  said.add(reason);
}

function readerOf(db: string): Reader {
  const reader = readers.get(db);
  if (!reader) throw new Error(`No reader for ${db}`);
  return reader;
}

export async function refreshCatalog(db: string, keep = KEEP): Promise<void> {
  const reader = readerOf(db);
  await (reader.told = tellCatalog(db, reader, keep));
}

async function tellCatalog(db: string, { ask, questions }: Reader, keep: number): Promise<void> {
  send({ t: 'catalog', db, ...await questions.catalog(ask, keep) });
}

/** What the database holds in this cell now, as text. Undefined: the row is gone. */
export async function readCell(cell: Cell, db: string): Promise<string | null | undefined> {
  const { ask, questions } = readerOf(db);
  if (!Object.keys(cell.key ?? {}).length) throw new Error('The row of this cell is not known');
  if (questions.knows?.(cell) === false) await refreshCatalog(db);                     // the table is newer than our catalog
  return questions.cell(ask, cell);
}

/**
 * The clients of the app that are connected to PGlite, as with `prisma dev`. It has one session for all connections and room for only
 * a few. One of ours could take the place that the app needs next, and a transaction of ours can come between two messages of one query.
 * So the tool does not even connect, and learns from the app's own connection what this is.
 */
const onPGlite = new WeakSet<object>();

/** Called before a client of the app connects. Postgres names the user of the session, but nobody ever logs in to PGlite. */
export function hearGreeting(client: object): void {
  (client as PgClient).connection.on('parameterStatus', ({ parameterName, parameterValue }) => {
    if (parameterName === 'session_authorization' && parameterValue === '') onPGlite.add(client);
  });
}

/**
 * Called with the app's client at its first answer from this database: reads later go through a connection of our own with the same settings.
 * What is needed of that client is taken now, and the client itself is not kept: an app that forgets it must get its connections back.
 */
export function readWithPg(db: string, client: object): void {
  const { connection, connectionParameters: { host, port } } = client as PgClient;
  const stream = streams.get(connection);
  if (onPGlite.has(client)) sayNothing(systemTexts().tool.pglite);
  else if (!stream && goesElsewhere(client as PgClient)) sayNothing(systemTexts().tool.otherPlace(`${host}:${port}`));
  else addReader(db, askPg(client, stream));
}

const waiting = new Map<string, (client?: object) => void>();                                  // the readers of Prisma clients with an adapter that had no answer yet
const goals = new Map<string, string>();                     // by their names: where the app's first connection went
const mixed = new Set<string>();

/** Whether clients of this name go to different databases. Then nobody can tell whose a value is, and nothing is said about it. */
export const isMixed = (db: string): boolean => mixed.has(db);

/**
 * The same for a Prisma client, at its first operation. `address`: of a client without an adapter. `reasonOf` makes one line of an
 * error of Prisma. Both are handed over, because an import would go round in a circle.
 */
export function readWithPrisma(db: string, client: object, address: Address, reasonOf: (error: Error) => string): void {
  const app = (client as PrismaClient)._originalClient;
  const askWith = askPrisma(app, address, reasonOf, silenceOf(db));
  if (app._engineConfig.adapter) waiting.set(db, (own) => addReader(db, askWith(own), new Postgres(true)));
  else addReader(db, askWith());
}

/**
 * A Prisma client has an answer from its database. `client`: the one of `pg` that got it, unless this `pg` is not watched, and `goal`
 * where it goes. That is not always what the settings of the Prisma client say by now: a pool keeps those of the moment it was made in. The app
 * goes first for another reason too: from a function that has one socket for all, the tool would get it before the app.
 */
export function prismaReached(db: string | undefined, client?: object, goal?: string): void {
  if (!db || mixed.has(db)) return;
  if (goal && (goals.get(db) ?? goal) !== goal) {
    mixed.add(db);
    forgetReader(db);
    return sayNothing('Prisma clients with the same settings go to different databases');
  }
  if (goal) goals.set(db, goal);
  const start = waiting.get(db);
  if (!start) return;
  waiting.delete(db);
  if (client && onPGlite.has(client)) sayNothing(systemTexts().tool.pglite);
  else start(client);
}

/** Who waits until there is room for one more connection. `urgent`: a card does. Nobody waits for the first catalog of a database. `holds`: it keeps the app alive. */
interface Turn { urgent: boolean; holds: boolean; begin(): void }
const turns = new Set<Turn>();
const kept = new Set<() => void>();                          // each gives up a connection that is only kept for a next question
let lines = 0;                                               // of our own that are open, or not closed yet
let holding = 0;                                             // what the engine of Prisma 5 and 6 does for us right now. Until it is done, the app stays alive
let hung = false;                                            // whether it ever was in vain and took its time
let look: NodeJS.Timeout | undefined;

/**
 * What is urgent goes first, and the last place is only for that. While somebody waits, no connection is only kept.
 * Connections that hold the app and hang, one after the other, would keep a finished app for minutes. So once one did, those for catalogs begin
 * only while the app is `alive` without them: when a timer that does not hold it runs out and the engine does nothing for us.
 */
function letIn(alive = !hung): void {
  for (const urgent of [true, false]) for (const turn of turns) {
    if (turn.urgent !== urgent || lines >= (urgent ? MOST : MOST - 1) || (turn.holds && !urgent && !alive)) continue;
    turns.delete(turn);
    lines++;
    turn.begin();
  }
  if (turns.size) for (const giveUp of kept) giveUp();
  if (!alive && !holding && turns.size) look ??= setTimeout(() => {
    look = undefined;
    letIn(!holding);
  }, ALIVE).unref();
}

/** Work of the engine for us. `cut`: fails when we end it, and then the work itself never does. */
function held<T>(work: Promise<T>, cut?: Promise<never>): Promise<T> {
  const begin = performance.now();
  const done = (): void => {
    holding--;
    letIn();
  };
  holding++;
  (cut ? Promise.race([work, cut]) : work).then(done, () => {
    hung ||= performance.now() - begin > LIMIT;
    done();
  });
  return work;
}

/** The same connection, opened once there is room for it. `turn` is that moment. */
function inTurn(open: () => Line, urgent: boolean, holds: boolean): Line & { turn: Promise<void> } {
  let line: Line | undefined, mine!: Turn;
  const turn = new Promise<void>((begin) => { mine = { urgent, holds, begin }; });
  turns.add(mine);
  letIn();
  return {
    turn,
    ready: turn.then(() => {
      line = open();
      return line.ready;
    }),
    ask: (sql, params) => line!.ask(sql, params),
    isOpen: () => !line || line.isOpen(),
    isOwed: async () => await line?.isOwed?.() ?? false,
    close: async (now) => {
      if (turns.delete(mine)) return;                        // it never began
      // Postgres may take its time to end its side. The engine first ends what it is doing, and has limits of its own.
      await inTime((async () => line?.close(now))(), holds ? CONNECT + LIMIT : LIMIT).catch(() => {});
      lines--;
      letIn();
    },
  };
}

/**
 * Questions in a row that a database let us ask and did not answer. The engine of Prisma 5 and 6 opens one more connection beside each that is silent
 * for 15 s, and closes none of them. So after PATIENCE questions the tool gives the place back and asks nothing until it has rested, whoever wants to know. Then one more.
 */
interface Silence { questions: number; rests: boolean }
const silences = new Map<string, Silence>();                 // by name, for good: an app that comes back to a name must not begin anew

function silenceOf(db: string): Silence {
  const silence = silences.get(db) ?? { questions: 0, rests: false };
  silences.set(db, silence);
  return silence;
}

/** One question after the other over one connection. It opens when it is needed, and closes after an error or when nobody asks for `keep` ms. `holds`: it keeps the app alive. */
export function overOneLine(open: () => Line, holds = false, silence: Silence = { questions: 0, rests: false }): Ask {
  let line: ReturnType<typeof inTurn> | undefined;
  let quiet: NodeJS.Timeout | undefined;
  let last: Promise<unknown> = Promise.resolve();
  let owed = false;

  const hangUp = (now: boolean): void => {
    void line?.close(now);
    line = undefined;
  };
  const giveUp = (): void => {
    clearTimeout(quiet);
    kept.delete(giveUp);
    hangUp(false);
  };
  const askOnce = async (sql: string, params: Scalar[], urgent: boolean): Promise<Scalar[][]> => {
    line ??= inTurn(open, urgent, holds);
    if (!urgent) await line.turn;                            // otherwise that is a part of the limit
    await inTime(line.ready, CONNECT);
    return inTime(line.ask(sql, params), LIMIT);
  };

  const ask: Ask = (sql, params, keep = 0) => {
    const answer = last.then(async () => {
      clearTimeout(quiet);
      kept.delete(giveUp);
      if (silence.rests) {
        hangUp(true);
        throw Object.assign(late(LIMIT), { code: RESTS });
      }
      if (line && !line.isOpen()) hangUp(true);
      const wasOpen = line !== undefined;
      owed = false;
      try {
        const rows = await askOnce(sql, params, keep > 0).catch((error: { code?: string }) => {
          if (!wasOpen || !wasClosed(error)) throw error;
          hangUp(true);
          return askOnce(sql, params, keep > 0);
        });
        silence.questions = 0;
        return rows;
      } catch (error) {
        owed = await line?.isOwed?.() ?? false;
        if (owed && ++silence.questions >= PATIENCE) {
          owed = false;
          silence.rests = true;
          setTimeout(() => { silence.rests = false; }, REST).unref();
        }
        if (!owed) hangUp(true);
        // Node tries every address of a name. When all of them fail, only the errors inside say so.
        const { message, code, errors } = error as AggregateError & { code?: string };
        throw Object.assign(new Error(message || errors?.[0]?.message), { code });
      } finally {
        // What owes an answer keeps its place, or the next one would be one more. The engine asks over it again, and only an answer tells that it is free.
        if (owed) quiet = setTimeout(() => void ask('select 1', []).catch(() => {}), AGAIN).unref();
        else {
          quiet = setTimeout(giveUp, keep).unref();
          kept.add(giveUp);
          if (turns.size) giveUp();
        }
      }
    });
    last = answer.catch(() => {});
    return answer;
  };
  return ask;
}

/** Whether this is no answer but the end of the connection: SQLSTATE 08… and 57P…, a code of Node or of postgres.js, or none. */
const wasClosed = ({ code }: { code?: string }): boolean => !code || /^(08|57P|E|CONNECTION_)/.test(code);

const late = (ms: number): Error => Object.assign(new Error(`The database did not answer within ${ms} ms`), { code: LATE });

export function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(late(ms)), ms).unref(); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** The library's own class, also when the app extends it: the app's constructor never runs for us. */
export function classOf(object: object, method: string): new (options: object) => any {
  let own: object | undefined;
  for (let p = Object.getPrototypeOf(object); p; p = Object.getPrototypeOf(p)) if (Object.hasOwn(p, method)) own = p;
  if (!own) throw new Error(`No class with ${method}`);
  return own.constructor as new (options: object) => any;
}

/** What an app can give `pg` as `stream`, as with a connector or an SSH tunnel: `pg` calls it for each connection. */
export type Stream = (this: unknown, ...args: unknown[]) => Socket;

const streams = new WeakMap<object, Stream>();               // by connection
const ways = new WeakMap<Function, string>();                // by function: an id
const taken = new WeakSet<object>();                         // every socket that a client of the app got

/**
 * A part of the database's name, for a client whose settings do not say where it goes. Each function has one of its own: with the
 * same settings it can lead to another database. Two names of the same database meet again in its `identity`.
 */
export function wayOf(client: object): string {
  const { connection } = client as Partial<PgClient>;        // a native client has none
  const stream = connection && streams.get(connection);
  if (stream) return wayThrough(stream);
  return connection?.stream && goesElsewhere(client as PgClient) ? ' elsewhere' : '';
}

export function wayThrough(stream: Function): string {
  if (!ways.has(stream)) ways.set(stream, randomUUID());
  return ` through ${ways.get(stream)}`;
}

/**
 * No trace of `stream` stays in a client. But the constructor of a connection puts the option itself into this property, and
 * then the socket, so it can be seen on its way. From then on the property is an ordinary one, as without the tool.
 */
export function watchConnection(Connection: Function): void {
  Object.defineProperty(Connection.prototype, 'stream', {
    configurable: true,
    set(this: object, option: unknown) {
      const value = quietly(() => noted(this, option)) ?? option;
      Object.defineProperty(this, 'stream', { value, configurable: true, enumerable: true, writable: true });
    },
  });
}

function noted(connection: object, option: unknown): unknown {
  if (current().owner === 'tool') return option;
  if (typeof option !== 'function') return take(option);
  const stream = option as Stream;
  streams.set(connection, stream);
  return function (this: unknown, ...args: unknown[]) {
    const socket = stream.apply(this, args);
    quietly(() => take(socket));
    return socket;
  };
}

export function take(socket: unknown): unknown {
  if (typeof socket === 'object' && socket) taken.add(socket);
  return socket;
}

/** This socket does not keep the app alive. A tunnel may not have `unref`. Node tries each address of a name with a new handle, so the one that got through is let go too. */
export function letGo(socket: { unref?(): unknown; once?(event: 'connect', listener: () => void): unknown }): void {
  socket.unref?.();
  socket.once?.('connect', () => { socket.unref?.(); });
}

/**
 * The function of the app, for a connection of our own. It may have one socket for all, and to touch that would cut off the
 * app. So the tool leaves alone what a client of the app has got, or what somebody reads from already, and does not ask again.
 */
export function ownSocketOf(stream: Stream): { open: Stream; refused: Error | null } {
  const own: ReturnType<typeof ownSocketOf> = { refused: null, open(...args) {
    if (own.refused) throw own.refused;
    const socket = stream.apply(this, args);
    if (isFree(socket)) return socket;
    throw own.refused = noWay(systemTexts().tool.oneSocket);
  } };
  return own;
}

export const isFree = (socket: Socket): boolean => !taken.has(socket) && !socket.destroyed && socket.readableFlowing == null;

interface PgClient {
  connectionParameters: { host: string; port: number; isDomainSocket?: boolean; password?: unknown };
  connection: { stream: Socket & { _parent?: Socket }; on(event: 'parameterStatus', heard: (status: { parameterName: string; parameterValue: string }) => void): void };
  password?: unknown;
  enableChannelBinding?: boolean;
}

/** Whether a connector or a tunnel gave `pg` a socket to some other place. No trace of that stays in the settings. */
function goesElsewhere({ connectionParameters: { host, port, isDomainSocket }, connection: { stream } }: PgClient): boolean {
  const socket = stream._parent ?? stream;                   // what lies under TLS
  const samePort = socket.remotePort === port;
  // Dialled by `pg` itself. The one that Node puts between TLS and a tunnel looks the same, but has no port.
  if (socket instanceof Socket && socket.connect === Socket.prototype.connect) return !samePort && !isDomainSocket && !socket.pending;
  const { remoteAddress = '' } = socket;
  return !samePort || (remoteAddress !== host && !(host === 'localhost' && /^(127\.|::1$|::ffff:127\.)/.test(remoteAddress)));
}

/** Where this client of `pg` goes and how it gets in. Nothing is left that a new client would look up again. `pg` hides the password from a copy. */
const settingsOf = ({ connectionParameters: given, password, enableChannelBinding }: PgClient): object =>
  ({ ...given, password: password ?? given.password, enableChannelBinding, replication: undefined, binary: false });

/** Asks the database of this `pg` client. `stream`: the way its connections go, if that does not stand in its settings. */
export function askPg(app: object, stream?: Stream): Ask {
  const Client = classOf(app, 'connect');
  // Text stays text, whatever parsers the app has set. The time limit of `pg` comes after ours: it closes a socket that never got through.
  const settings = { ...settingsOf(app as PgClient), query_timeout: 0, application_name: 'but-why', connectionTimeoutMillis: CONNECT + 1_000, types: { getTypeParser: () => String }, stream: stream && ownSocketOf(stream).open };
  return overOneLine(() => {
    const client = new Client(settings);
    let open = true, connected = false;
    const closed = (): void => { open = false; };
    client.on('error', closed).on('end', closed);            // an error nobody listens to would end the app
    client.connection.stream.unref?.();                      // a tunnel may not have it
    let settled: Promise<unknown> = Promise.resolve();       // one query at a time: `pg` is about to stop queueing them
    return {
      ready: client.connect().then(() => { connected = true; }),
      ask: async (sql, params) => {
        await settled;
        // Inside the transaction, not as settings of the connection: a pooler like PgBouncer refuses those or hands them on to the app.
        // The last one is for an app that stands still in a debugger before our `commit`.
        await client.query(`begin read only; set local statement_timeout = ${LIMIT}; set local idle_in_transaction_session_timeout = ${LIMIT}`);
        const { rows } = await client.query({ text: sql, values: params, rowMode: 'array' });
        settled = client.query('commit').catch(() => {});
        return rows;
      },
      isOpen: () => open,
      close: async (now) => {
        if (!connected) client.connection.stream.destroy?.();                          // `end` would wait for the database
        else if (!now) await inTime(settled, LIMIT).catch(() => {});
        await client.end();                                  // in the middle of a query it destroys the socket
      },
    };
  });
}

/** In place of an address: the variable that holds it has another value than when the client was made, so nobody knows where the client goes. */
export const CHANGED = 'changed';

interface PrismaError extends Error { errorCode?: string; meta?: { code?: string; message?: string; driverAdapterError?: { cause?: { originalCode?: string; originalMessage?: string } } } }
interface PrismaAdapter { connect?: Function; config?: { password?: unknown; stream?: Socket | Stream }; options?: { schema?: string } }
interface PrismaClient { _originalClient: PrismaClient; _engineConfig: { adapter?: PrismaAdapter } }
type Address = [source: string, address: string];            // empty: not known
/** A client of our own. `cut` ends its connection in the middle of a query, `wasCut` fails then, `closed` waits for its end. All only where that is possible. */
interface Twin { client: any; connect(): Promise<unknown>; cut?(): void; wasCut?: Promise<never>; closed?(): Promise<unknown> }

const LIMITS = `select set_config('transaction_read_only', 'on', true), set_config('statement_timeout', '${LIMIT}', true),
  set_config('idle_in_transaction_session_timeout', '${LIMIT}', true)`;

/** Asks the database of this Prisma client, through a second client. A new one each time: the last one may still be closing. `own`: the app's client of `pg` in there. */
function askPrisma(app: PrismaClient, address: Address, reasonOf: (error: Error) => string, silence: Silence): (own?: object) => Ask {
  const twin = twinsOf(app, address), holds = !app._engineConfig.adapter;
  // What Postgres said, if it said something: Prisma 5 and 6 keep it in one place, 7 in another.
  const explain = (error: PrismaError & { code?: string }): never => {
    if (error.code === NO_WAY) throw error;
    if (isOwed(error)) throw late(LIMIT);
    const cause = error.meta?.driverAdapterError?.cause;
    const reason = reasonOf(error).replace(/^Raw query failed\. Code: `N\/A`\. Message: `(.*)`$/, '$1');                          // 7, without an answer of Postgres
    throw Object.assign(new Error(cause?.originalMessage ?? error.meta?.message ?? reason), { code: cause?.originalCode ?? error.meta?.code ?? error.errorCode });
  };
  const open = (given?: object): Line => {
    const { client, connect, cut, wasCut, closed } = twin(given);
    const working = <T>(work: Promise<T>): Promise<T> => (holds ? held(work, wasCut) : work);
    let question: Promise<unknown> | undefined;
    return {
      ready: working(connect()).catch(explain),
      ask: async (sql, params) => {
        const answer = working<object[][]>(client.$transaction([client.$queryRawUnsafe(LIMITS), client.$queryRawUnsafe(sql, ...params)]));
        question = answer;
        const [, rows] = await answer.catch(explain);
        return rows!.map((row) => Object.values(row));
      },
      isOpen: () => true,
      isOwed: async () => holds && !cut && !!question && inTime(question, LIMIT).then(() => false, isOwed),
      close: async (now) => {
        if (now) cut?.();
        await working(client.$disconnect());
        await closed?.();                                    // a pool says that it has ended before its sockets have
      },
    };
  };
  return (own) => {
    const given = own && settingsOf(own as PgClient);        // now, and the client itself is not kept
    return overOneLine(() => open(given), holds, silence);
  };
}

/** Whether the engine of Prisma 5 or 6 has given up on an answer. It leaves such a connection open for good, also after `$disconnect`, and asks over it again. */
const isOwed = ({ code }: { code?: string }): boolean => code === 'P1008' || code === 'P2024' || code === LATE;                   // no answer, no free connection

/** Whether a class of the app decides where this adapter connects, whatever its settings say. */
export const connectsItself = (adapter: PrismaAdapter): boolean => adapter.connect !== classOf(adapter, 'connect').prototype.connect;

/** Whether this is an address that `prisma dev` gives out. The engine of 5 and 6 connects by itself, so there is no greeting to hear. */
function isPrismaDev(address: string): boolean {
  const { protocol, hostname, pathname } = URL.canParse(address) ? new URL(address) : {} as Partial<URL>;
  return /^(localhost|127\.0\.0\.1|\[::1\])$/.test(hostname ?? '') && (protocol === 'prisma+postgres:' || pathname === '/template1');
}

/**
 * A client that asks Prisma's own service in front of a database, as with Accelerate. It does that over HTTP and without a limit:
 * a request that nobody answers would keep the app alive for minutes.
 */
function overHttp(client: any): Twin {
  const { _engine: engine } = client, end = new AbortController();
  const until = (fetch: typeof globalThis.fetch) => (url: string, init: RequestInit) => fetch(url, { ...init, signal: end.signal })
    .catch((error) => end.signal.aborted ? new Promise<never>(() => {}) : Promise.reject(error));    // the engine would try again after an error
  for (const method of ['request', 'requestBatch']) {
    const send = engine[method];
    engine[method] = (query: unknown, options: object) => send.call(engine, query, { ...options, customDataProxyFetch: until });
  }
  // `$connect` does nothing here, and the first answer may take longer than the others.
  const wasCut = new Promise<never>((_resolve, reject) => { end.signal.onabort = () => reject(new Error('cut')); });
  return { client, connect: () => client.$queryRawUnsafe('select 1'), cut: () => end.abort(), wasCut };
}

/** `given`: the settings of a connection of the app, if the client has an adapter and one is known. */
function twinsOf(app: PrismaClient, [source, address]: Address): (given?: object) => Twin {
  const { adapter } = app._engineConfig;
  const Client = classOf(app, '_request');
  if (!adapter) {
    if (isPrismaDev(address)) return () => { throw noWay(systemTexts().tool.pglite); };
    if (address === CHANGED) return () => { throw noWay(systemTexts().tool.changed); };
    if (/^prisma(\+postgres)?:/.test(address)) return () => overHttp(new Client({ log: [], datasources: { [source]: { url: address } } }));
    const datasources = withLimits(source, address);
    return () => {
      const client = new Client({ log: [], datasources });
      return { client, connect: () => client.$connect() };
    };
  }

  // A wrapper around an adapter. To use it as it is could close the app's own pool.
  if (!adapter.config) return () => { throw noWay('this Prisma adapter does not show its settings'); };
  if (connectsItself(adapter)) return () => { throw noWay('a class of your app decides where this Prisma adapter connects'); };
  const { stream, password } = adapter.config, { schema } = adapter.options ?? {};
  if (stream && typeof stream !== 'function') return () => { throw noWay(systemTexts().tool.oneSocket); };
  const own = stream && ownSocketOf(stream);
  const Adapter = classOf(adapter, 'connect') as new (config: object, options: object) => object;
  // What the settings leave out, `pg` would look up when we connect, and the variables may say something else by then.
  const { PGHOST: host, PGPORT: port, PGUSER: user, PGDATABASE: database } = process.env;
  const settings = { host, port, user, database, ...adapter.config, password };
  // No limits here: the timers of `pg` would keep the app alive.
  const ours = { max: 1, min: 0, idleTimeoutMillis: 0, connectionTimeoutMillis: 0, query_timeout: 0,
    allowExitOnIdle: false, application_name: 'but-why', log: undefined, onConnect: undefined, verify: undefined };
  return (given) => {
    let socket: Socket | undefined;
    // The app's connection has read its address already. A password that a function gives may be a new one each time.
    const known = given && { ...given, connectionString: undefined, ...(typeof password === 'function' && { password }) };
    const client = new Client({ log: [], adapter: new Adapter({ ...settings, ...known, ...ours, stream(...args: unknown[]) {
      socket = own ? own.open.apply(this, args) : new Socket();
      socket.unref?.();
      return socket;
    } }, { schema }) });
    return {
      client,
      // `$connect` only makes a pool here. Connecting may take longer than the limit of a query.
      connect: () => client.$queryRawUnsafe('select 1').catch((error: Error) => { throw own?.refused ?? error; }),
      cut: () => socket?.destroy(),
      closed: async () => socket && !socket.closed && once(socket, 'close'),
    };
  };
}

/** The engine cannot be let go, it keeps the app alive until it gives up. Its limits stand in the address, in seconds, and the last of a name counts. */
function withLimits(source: string, address: string): Record<string, { url: string }> | undefined {
  if (!address) return undefined;                            // Prisma says it best
  const ours = `connection_limit=1&connect_timeout=${CONNECT / 1_000}&pool_timeout=${CONNECT / 1_000}&socket_timeout=${LIMIT / 1_000}&application_name=but-why`;
  return { [source]: { url: `${address}${address.includes('?') ? '&' : '?'}${ours}` } };
}
