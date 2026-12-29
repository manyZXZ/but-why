import { setTimeout as setTimer, clearTimeout as clearTimer } from 'node:timers';
import { Socket } from 'node:net';
import { isDate, isPromise } from 'node:util/types';
import type { SqlEvent, Stored } from '../shared/protocol.js';
import { systemTexts } from '../shared/text.js';
import { leftOut, withSecrets } from '../shared/value.js';
import { bindContext, callNow, current, originOf, runInRequest, takeCall, tick, type Call } from './context.js';
import { isOn, quietly } from './guard.js';
import { send } from './link.js';
import { beginsElsewhere, failureOf, follow, introduced, MAX_ROWS, statementsOf, stored, tableOf, txWord, zoneOf, type Session } from './pg.js';
import { addReader, inTime, isFree, letGo, LIMIT, noWay, overOneLine, sayNothing, tryAgain, wayThrough, type Ask } from './reader.js';
import { SearchPath } from './search-path.js';

// What this file reads from the objects of postgres.js. In version 3 the text and the types stand in `string` and `statement`, in version 4 in `built`.
interface Column { name: string; _name?: string; table: number; number: number; type: number; parser?: ((text: string) => unknown) | null }
interface Result extends Array<unknown> { command: string | null; count: number | null; columns: Column[] | null | undefined }
type Handler = Function & { options?: Options };
interface Query extends Promise<unknown> { strings: readonly string[]; args: unknown[]; tagged: boolean; handler: Handler; executed: boolean; handle(): unknown;
  state: Backend | null; source?: { values: unknown[] | null } | null; statement?: { types?: number[]; columns?: Column[] } | null; string?: string; parameters: unknown[]; built?: Sent | null; parts?: Query[];
  isRaw?: unknown; onlyDescribe?: boolean; streaming?: boolean; untransformed?: boolean; ownParsers?: Record<number, Column['parser']> | null;
  cursorFn?: Step; forEachFn?: Step; fulfil?: Step; fail?: Step; resolve?: Step; reject?: Step }
type Step = (this: unknown, ...args: unknown[]) => unknown;
/** Of a connection. Version 3 keeps the object for the next one, which has another `pid`. */
interface Backend { pid: number | null }
interface Sent { text: string; values: unknown[]; oids: number[] }
interface Options { host: string[]; port: number[]; path?: string | false | null; database: string | null; user: unknown; connection: Record<string, unknown>;
  types: Record<string, { to: number; from?: number[]; serialize?: Function }>; parameters: Record<string, string>;
  transform: { column: { from?: unknown }; row: { from?: unknown } }; socket?: ((...args: unknown[]) => Socket | Promise<Socket>) | null; open?: unknown }
interface Sql { unsafe(text: string, params?: unknown[]): Promise<unknown> & { values(): Promise<unknown[][]> }; end(options?: { timeout: number }): Promise<unknown> }
type Factory = (options: object) => Sql;

/** shapes: the columns of what was read in parts, by text. Version 4 does not name them again until the last part, which an app may never ask for. */
interface Connection extends Session { pid: number | null; db: string; answered: boolean; hasFailed: boolean; shapes: Map<string, Column[]> }
/** What came so far of an answer that the app takes in parts. */
interface Part { result: Result; rows: unknown[]; columns: Result['columns']; count: number; at: number; tx: string | null }
interface Source { db: string; ownPath: boolean; tx: string | null }

const born = new WeakMap<Query, { call: Call; via: SqlEvent['via'] }>();
const asked = new WeakMap<Query, { call: Call; via: SqlEvent['via'] }>();
const watched = new WeakSet<object>();                       // prototypes
const heard = new WeakSet<Function>();                       // the steps of queries that the tool is in
const settings = new WeakMap<object, Options>();             // by handler, and by query for the text of a file
const factories = new WeakMap<Options, Factory>();
const connections = new WeakMap<Backend, Connection>();
const given = new WeakMap<Query, unknown[]>();               // the parameters in version 3, which writes their texts over them
const parts = new WeakMap<Query, Part>();
const sources = new WeakMap<object, Source>();              // by the rows that Drizzle got

/** What the text added to the library calls. */
export const postgresJs = {
  /** A query was created in the code, or a part of one. It runs later, if at all. */
  born(query: object): void {
    quietly(() => queryBorn(query as Query));
  },
  /** The app has made a client. */
  made(Postgres: Function, options: object): void {
    quietly(() => factories.set(options as Options, Postgres as Factory));
  },
  /** The queries with this handler belong to the client with these options. */
  sql(handler: object, options: object): void {
    quietly(() => settings.set(handler, options as Options));
  },
  /** The text of a query was read from a file. */
  file(query: object, handler: object): void {
    quietly(() => settings.set(query, settings.get(handler)!));
  },
  /** Runs what opens a connection. All that comes from there later belongs to no request. */
  open<T>(open: () => T): T {
    return isOn() ? runInRequest(null, open) : open();
  },
  closed(backend: object): void {
    quietly(() => closed(backend as Backend));
  },
};

/** Where these rows, the very list that postgres.js gave, come from. */
export const sourceOf = (rows: object): Source | undefined => sources.get(rows);

function queryBorn(query: Query): void {
  const { call, owner } = current();
  if (owner === 'tool' || !isPromise(query) || typeof query.handle !== 'function') return;
  // The line of a Prisma operation is not that of a query beside it.
  born.set(query, { call: (owner !== 'prisma' && call) || takeCall(), via: owner === 'drizzle' ? 'drizzle' : null });
  const prototype = Object.getPrototypeOf(query) as Query;
  if (watched.has(prototype)) return;
  watched.add(prototype);
  watchQueries(prototype, 'fulfil' in query);
}

function watchQueries(prototype: Query, isNew: boolean): void {
  const { handle } = prototype;
  // Whatever makes a query run comes here first. A part of another query never does.
  prototype.handle = function (this: Query) {
    if (!isOn() || !born.has(this)) return handle.call(this);
    quietly(() => {
      for (const query of this.parts ?? [this]) runs(query, this.executed);
    });
    return runInRequest(null, () => handle.call(this));
  };
  if (!isNew) Object.defineProperty(prototype, 'parameters', {
    configurable: true,
    set(this: Query, value: unknown[]) {
      quietly(() => given.set(this, [...value]));
      Object.defineProperty(this, 'parameters', { value, configurable: true, enumerable: true, writable: true });
    },
  });
}

/** The query runs now, or goes on after a part of its rows. `isAgain`: it did already. */
function runs(query: Query, isAgain: boolean): void {
  const known = born.get(query);
  if (!known) return;
  if (!isAgain) asked.set(query, { ...known, call: callNow(known.call) });
  const ownCursor = query.cursorFn && Object.hasOwn(query, 'resolve');
  const [done, failed] = 'fulfil' in query && !ownCursor ? ['fulfil', 'fail'] as const : ['resolve', 'reject'] as const;
  hear(query, done, (result) => answered(query, null, result));
  hear(query, failed, (error) => answered(query, error || new Error('unknown')));
  // The app gets these rows long before the end. They come from the socket, which belongs to no request.
  hear(query, 'cursorFn', (rows) => partOf(query, rows as Result, rows as Result));
  hear(query, 'forEachFn', (row, result) => partOf(query, result as Result, [row]));
}

/** Not a branch of the promise: that would hide a rejection that the app forgot to handle. An iterator puts new steps in for each part. */
function hear(query: Query, name: 'fulfil' | 'fail' | 'resolve' | 'reject' | 'cursorFn' | 'forEachFn', first: (...args: unknown[]) => void): void {
  const step = query[name];
  if (typeof step !== 'function' || heard.has(step)) return;
  const own = bindContext(step, (args) => { quietly(() => first(...args)); });
  heard.add(own);
  query[name] = own;
}

/** Copies: the app may change its rows before the last one has come. Version 4 often names their columns only then. */
function partOf(query: Query, result: Result, rows: unknown[]): void {
  if (!asked.has(query)) return;
  const tx = (query.state && connections.get(query.state)?.tx) ?? null;
  const prior = parts.get(query);
  // A cursor changes results between pages. With forEach a new result means another statement.
  const part = prior && (query.cursorFn || prior.result === result) ? prior : { result, rows: [], columns: result.columns, count: 0, at: tick(), tx };
  parts.set(query, part);
  for (const row of rows.slice(0, MAX_ROWS + 1 - part.rows.length)) part.rows.push(Array.isArray(row) ? [...row] : Object(row) === row ? { ...row as object } : row);
  part.count += rows.length;
}

const EMPTY = new (class Unknown {})();                      // told as a value that is not known

function readRows(query: Query, columns: Result['columns'], rows: unknown[]): ReturnType<typeof tableOf> {
  const { transform } = settingsOf(query)!, all = columns ?? query.statement?.columns ?? [];
  const isRenamed = Boolean(transform.column.from) && !query.untransformed;
  // A function of the app may have made something else of each row.
  const seen = !transform.row.from || query.untransformed ? rows : rows.map((row) => {
    const values = Object(row) as Record<string | number, unknown>;
    if (Array.isArray(row)) return all.map((_, i) => (i in values ? values[i] : EMPTY));
    return Object.fromEntries(all.map(({ name }) => [name, Object.hasOwn(values, name) ? values[name] : EMPTY]));
  });
  return tableOf({ rows: all.length ? seen : [], _parsers: all.map(({ type, parser }) => query.ownParsers?.[type] ?? parser ?? undefined),
    fields: all.map(({ name, _name, table, number, type }) => ({ name: _name ?? name, codeName: isRenamed ? name : undefined, tableID: table, columnID: number, dataTypeID: type })) },
  asked.get(query)?.call.names);
}

const settingsOf = (query: Query): Options | undefined => settings.get(query) ?? settings.get(query.handler) ?? query.handler.options;

const isFromPostgres = (error: unknown): boolean => typeof (error as { severity?: unknown }).severity === 'string';

function answered(query: Query, error: unknown, answer?: unknown): void {
  const known = asked.get(query), options = settingsOf(query), part = parts.get(query);
  if (!known) return;
  const finish = (): void => {
    asked.delete(query);
    parts.delete(query);
  };
  // Without options it is a query of the library itself. A described query does not run, and what is copied goes through a stream.
  if (!options || options.connection.replication || query.onlyDescribe || query.streaming) return finish();
  // Thrown by the app in the middle of its rows: what the database did is not known.
  if (error && part && !(error as { code?: unknown }).code) return finish();
  const sent = sentBy(query);
  if (!sent) return finish();

  const isNew = 'fulfil' in query, { text } = sent, { call, via } = known;
  const connection = query.state ? connectionOf(query.state, options) : connectionOn(null, options);
  const { db } = connection, start = startOf(options);
  if (query.state && (!error || isFromPostgres(error))) reached(connection, options, start);

  const results = (Array.isArray(answer) && !('command' in answer) ? answer : answer ? [answer] : []) as Result[];
  const texts = isNew ? query.source?.values : query.parameters, types = query.statement?.types;
  const ownTypes = isNew ? Object.values(options.types) : [];
  const params = sent.values.map((value, i): Stored => {
    const type = sent.oids[i] || types?.[i] || 0;
    // Do not guess an inferred type from a one-way conversion, or run a serializer again after a failure.
    if ((!texts || !sent.oids[i]) && ownTypes.some((own) => own.serialize && own.to === type && (!texts || !own.from?.length))) return leftOut(value);
    return paramOf(value, type, texts?.[i], options);
  });
  const statements = text.includes(';') ? statementsOf(text) : [text];
  // Version 3 refuses this one after Postgres did it, and the transaction stays open.
  const isOpened = !isNew && (error as { code?: unknown } | null)?.code === 'UNSAFE_TRANSACTION';
  // A text of several statements gets fewer results from version 3, and their names are those of other statements.
  const commands = isNew || statements.length === 1 ? results.map(({ command }) => command) : endsOf(statements, connection.hasFailed);
  const { tx, ownPath, onlyWords, changes } = follow(connection, text, params, isOpened ? null : error, statements, commands);
  connection.hasFailed = connection.tx !== null && (error ? !isOpened : connection.hasFailed && !changes.some(({ state }) => state === 'rollback-to'));

  if (!onlyWords) {
    const result = [...results].reverse().find(({ columns }) => columns?.length) ?? results[0], isCut = part && query.cursorFn && !result?.command;
    const columns = result?.columns ?? part?.columns ?? (part && connection.shapes.get(text));
    if (part && columns) connection.shapes.set(text, columns);
    const table = result && !error ? readRows(query, columns, part && (query.cursorFn || part.result === result) ? part.rows : result) : tableOf(undefined);
    const isAstray = ownPath || beginsElsewhere(db, start);
    if (via && answer) sources.set(answer, { db, ownPath: isAstray, tx });
    send(withSecrets({
      t: 'sql', ...originOf(call, text), at: part?.at ?? tick(), via, db, tx: part ? part.tx : tx, text, params, ...table, truncated: table.truncated || isCut === true,
      rowCount: error || isCut || results.length !== 1 || statements.length > 1 ? null : part && query.cursorFn ? part.count : result!.count,
      error: error ? failureOf(error) : null, ...(isAstray && { ownPath: true }),
    }));
  }
  for (const change of changes) send({ t: 'tx', ...change, at: tick() });
  finish();
}

/** What went to Postgres. Null: it cannot be told, because the query failed before it had a text. */
function sentBy(query: Query): Sent | null {
  const { built, string, strings, args, tagged } = query;
  if (built) return built;
  if (string !== undefined) return { text: string, values: given.get(query) ?? [], oids: [] };
  // With plain values it is known how the text would be.
  if (!strings.length || args.some((value) => typeof value === 'function' || (Object(value) === value && !isDate(value)))) return null;
  return { text: tagged ? strings.map((piece, i) => (i ? `$${i}${piece}` : piece)).join('') : strings[0]!, values: args, oids: [] };
}

/**
 * A value that the app gave, or the text that postgres.js made of it, where that says something else: it reads some texts as a date in local time, and
 * the app can have functions of its own for that. `text`: what the driver sent.
 */
function paramOf(value: unknown, type: number, text: unknown, options: Options): Stored {
  if (type === 114 || type === 3802) return leftOut(value);
  if (value === null || value === undefined) return null;
  if (type === 1184 && typeof text === 'string' && text.endsWith('Z')) return inSession(text, options.parameters.TimeZone);
  if (typeof text !== 'string' || text === plainText(value)) return stored(value, 0, true);
  return stored(text, type);
}

const clocks = new Map<string, Intl.DateTimeFormat>();       // by time zone
const PARTS = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' } as const;

/** Sent as a moment, but the column may have no time zone. Then it keeps what the clock of the session shows. */
function inSession(text: string, timeZone: string | undefined): Stored {
  const at = Date.parse(text);
  if (!timeZone || Number.isNaN(at)) return { omitted: true };
  try {
    if (!clocks.has(timeZone)) clocks.set(timeZone, new Intl.DateTimeFormat('sv-SE', { timeZone, ...PARTS }));
  } catch {
    return { omitted: true };                                // a zone that only Postgres knows
  }
  const shown = clocks.get(timeZone)!.format(at).replace(' ', 'T'), offset = Date.parse(`${shown}Z`) - Math.floor(at / 1_000) * 1_000;
  return Number.isInteger(offset / 60_000) ? `${shown}${text.slice(text.lastIndexOf('.'), -1)}${zoneOf(offset / 60_000)}` : { omitted: true };
}

function plainText(value: unknown): string | null {
  if (isDate(value)) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  return typeof value === 'object' ? null : typeof value === 'boolean' ? String(value)[0]! : String(value);
}

/** What Postgres answers to the ends of transactions in these statements, none of which has failed. Only after an error before them does it make a ROLLBACK of a COMMIT. */
function endsOf(statements: string[], hasFailed: boolean): string[] {
  const ends = statements.flatMap((statement) => txWord(statement)?.state ?? []).filter((state) => state === 'commit' || state.startsWith('rollback'));
  return ends.map((state, i) => (state === 'commit' && !(hasFailed && i === 0) ? 'COMMIT' : 'ROLLBACK'));
}

function connectionOf(backend: Backend, options: Options): Connection {
  const known = connections.get(backend);
  if (known?.pid === backend.pid) return known;
  if (known) closed(backend);
  const connection = connectionOn(backend, options);
  connections.set(backend, connection);
  return connection;
}

const connectionOn = (backend: Backend | null, options: Options): Connection =>
  ({ pid: backend?.pid ?? null, db: nameOf(options), tx: null, path: new SearchPath(), answered: false, hasFailed: false, shapes: new Map() });

/** A connection that is gone takes its open transaction back. */
function closed(backend: Backend): void {
  const tx = connections.get(backend)?.tx;
  connections.delete(backend);
  if (tx) send({ t: 'tx', tx, state: 'rollback', savepoint: null, at: tick() });
}

/** As `nameOf` for `pg` does it, so that both libraries have one name for one database. */
function nameOf({ host, port, path, user, database, socket }: Options): string {
  const [, folder = path, own] = /^(.*)\/\.s\.PGSQL\.(\d+)$/.exec(path || '') ?? [];
  const places = path ? `${folder}${own ? `:${own}` : ''}` : host.map((name, i) => `${name}:${port[i] ?? port[0]}`).join(',');
  const name = typeof user === 'string' ? user : '';
  return `${name}@${places}/${database ?? name}${socket ? wayThrough(socket) : ''}`;
}

/** What the connection says when it begins, as far as it is about the search path. In the form that `pg` has for it. */
function startOf({ connection: { options = '', search_path: path } }: Options): string {
  return `${options}${path ? ` -c search_path=${path}` : ''}`;
}

/** Postgres has answered, so it is sure that somebody listens at that address. */
function reached(connection: Connection, options: Options, start: string): void {
  const { db } = connection;
  if (!introduced.has(db)) {
    introduced.set(db, start);
    const Postgres = factories.get(options);
    // Postgres names the user of the session, but nobody ever logs in to PGlite.
    if (options.parameters.session_authorization === '') sayNothing(systemTexts().tool.pglite);
    else if (options.open) sayNothing(systemTexts().tool.otherPlace(db));
    else if (Postgres) addReader(db, askPostgresJs(Postgres, options));
  }
  if (connection.answered) return;
  connection.answered = true;
  tryAgain(db);
}

/** Its timers never keep the app alive. Only version 4 asks for them. */
const timers = { setTimeout: (step: () => void, ms: number) => setTimer(step, ms).unref(), clearTimeout: clearTimer, setImmediate, clearImmediate, now: () => performance.now() };

/** Asks the database of this client. The library of the app makes a connection of our own, with all that the app has said about where it goes and how it gets in. */
function askPostgresJs(Postgres: Factory, app: Options): Ask {
  const { host, port, path, socket: way } = app;
  let refused: Error | null = null;
  return overOneLine(() => {
    let own: Socket | undefined, tries = 0, isOver = false, isBusy = true;
    const socket = async (...args: unknown[]): Promise<Socket> => {
      if (refused) throw refused;
      // Version 3 would try again for good.
      if (isOver || tries >= 2 * host.length) throw new Error('The connection is closed');
      const i = tries++ % host.length;
      own = way ? await way(...args) : dial(path, typeof args[1] === 'string' ? args[1] : host[i]!, typeof args[2] === 'number' ? args[2] : port[i] ?? port[0]!);
      if (way && !isFree(own)) throw refused = noWay(systemTexts().tool.oneSocket);
      letGo(own);
      return own;
    };
    // Text stays text, whatever the app has set. `shared`: these options are complete, and nothing is looked up again.
    const sql = Postgres({ ...app, socket, timers, max: 1, min: 0, types: {}, parsers: {}, serializers: {}, shared: { retries: 0, typeArrayMap: {} }, parameters: {},
      transform: { undefined, column: {}, value: {}, row: {} }, connection: { ...app.connection, application_name: 'but-why' }, fetch_types: false, eager_types: false, shared_types: undefined,
      no_subscribe: true, prepare: false, debug: false, idle_timeout: null, max_lifetime: null, connect_timeout: 0, queue_timeout: 0, query_timeout: 0,
      scheduler: false, infer: false, onnotice() {}, onnotify: undefined, onclose: undefined, onparameter: undefined });
    let settled: Promise<unknown> = Promise.resolve();
    const waited = async <T>(answer: Promise<T>): Promise<T> => {
      isBusy = true;
      const rows = await answer.finally(() => { isBusy = false; });
      return rows;
    };
    return {
      ready: waited(sql.unsafe('select 1')).catch((error) => { throw refused ?? error; }),
      ask: async (text, params) => {
        await settled;
        // Inside the transaction, as `askPg` does it, and for the same reasons.
        await waited(sql.unsafe(`begin read only; set local statement_timeout = ${LIMIT}; set local idle_in_transaction_session_timeout = ${LIMIT}`));
        const rows = await waited(sql.unsafe(text, params.map(String)).values());
        settled = sql.unsafe('commit').catch(() => {});
        return rows.map((row) => [...row] as (string | null)[]);
      },
      isOpen: () => !own?.destroyed,
      close: async (now) => {
        isOver = true;
        if (!now) await inTime(settled, LIMIT).catch(() => {});
        if (isBusy) own?.destroy?.();                        // `end` would wait for the database
        await sql.end(...(isBusy ? [{ timeout: 0 }] : []));
      },
    };
  });
}

function dial(path: Options['path'], host: string, port: number): Socket {
  const socket = new Socket();
  if (path) return socket.connect(path);
  return Object.assign(socket.connect(port, host), { host, port });                    // version 3 reads the name for TLS from there
}
