import { randomUUID } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { isDate } from 'node:util/types';
import type { AppEvent, Failure, SqlEvent, Stored } from '../shared/protocol.js';
import { leftOut, withSecrets } from '../shared/value.js';
import { bindContext, current, originOf, runInRequest, takeCall, tick, type Call } from './context.js';
import { isOn, quietly } from './guard.js';
import { send } from './link.js';
import { hearGreeting, isMixed, prismaReached, readWithPg, tryAgain, wayOf } from './reader.js';
import { mayChangePath, SearchPath } from './search-path.js';
import { framesOf, type Frame } from './site.js';

export interface Claim { call: Call; db: string }

/**
 * Prisma's adapter sends its queries through `pg` too. This function says whose a query is. Null: the app's own.
 * 'hidden': Prisma's, and Prisma reports it itself; only `tx` events are sent. A claim: sent as `sql` for this call and database.
 */
export type Claimer = (text: string, values: unknown[], frames: Frame[]) => Claim | 'hidden' | null;

interface Target { host?: string; port?: number; database?: string; user?: string; options?: string }
interface Client extends EventEmitter { connectionParameters: Target }
interface Config { text?: unknown; values?: unknown; callback?: unknown; submit?: unknown }
/** codeName: the name in a row, where the library gives a column another one. */
interface Field { name: string; tableID?: number; columnID?: number; dataTypeID?: number; codeName?: string | undefined }
type Parser = (text: string) => unknown;
export interface Result { command?: string | null; rowCount?: number | null; fields?: Field[]; rows?: unknown[]; _parsers?: (Parser | undefined)[] }
type Method = (this: unknown, ...args: unknown[]) => unknown;

/** What is known when the app calls `pg`, before Postgres has answered. */
interface Asked { text: string; params: Stored[]; call: Call; via: SqlEvent['via']; claim: Claim | 'hidden' | null }
/** What is known of a connection to Postgres, whatever library made it: its open transaction and its search path. */
export interface Session { tx: string | null; path: SearchPath }
interface Connection extends Session { db: string; heard: boolean; answered: boolean }
type Change = Pick<Extract<AppEvent, { t: 'tx' }>, 'tx' | 'state' | 'savepoint'>;

export const MAX_ROWS = 200;
const MAX_TEXT = 2_000;

let claimer: Claimer | null = null;
let settings: { parseInputDatesAsUTC?: boolean } = {};
const connections = new WeakMap<object, Connection>();
const databases = new WeakMap<object, string>();             // of the pools that had a connection
const astray = new WeakSet<object>();                        // the rows of queries that ran with a search path of their own
export const introduced = new Map<string, string>();         // by database: the options of the client whose settings the catalog comes from

// `pg-pool` runs a waiting query from the code that gave the connection back. So the pool's `query` takes the call,
// and these two hand it over: first to `connect`, then to `query` of the client. Both steps are synchronous.
// The second one stands until the pool is done: a client class of the app may send statements of its own around the query.
let toConnect: Asked | null = null;
let toClient: { client: unknown; asked: Asked } | null = null;

export function claimQueries(claim: Claimer): void {
  claimer = claim;
}

export function watchPool(Pool: Function): void {
  const prototype = Pool.prototype as { query: Method; connect: Method };
  const { query, connect } = prototype;

  prototype.query = function (...args) {
    toConnect = isOn() ? quietly(() => ask(args)) ?? null : null;
    try {
      return query.apply(this, args);
    } finally {
      toConnect = null;
    }
  };

  prototype.connect = function (...args) {
    const asked = toConnect;
    const [callback] = args;
    toConnect = null;
    const pool = this as object;
    if (!isOn() || (!callback && databases.has(pool))) return connect.apply(this, args);
    if (typeof callback !== 'function') {
      const result = connect.apply(this, args) as Promise<Client> | undefined;
      if (typeof result?.then !== 'function') return result;
      return result.then((client) => {                       // the app gets this promise, see `query` of the client
        quietly(() => reached(pool, null, null, client));
        return client;
      });
    }
    return connect.call(this, bindContext(callback as Method, ([error, client]) => {
      quietly(() => reached(pool, asked, error, client as Client | undefined));
    }, () => {
      toClient = null;
    }));
  };
}

/** The database of a pool. Null: it had no connection yet. */
export function dbOfPool(pool: object): string | null {
  return databases.get(pool) ?? null;
}

/** Whether these rows, the very list that `pg` gave, come from a connection with a search path of its own. */
export function hasOwnPath(rows: object): boolean {
  return astray.has(rows);
}

/** The pool has a connection for the app, or none. `asked`: for a query of the pool. */
function reached(pool: object, asked: Asked | null, error: unknown, client: Client | undefined): void {
  if (client) databases.set(pool, connectionOf(client).db);
  if (!asked) return;
  if (client) toClient = { client, asked };
  else if (databases.has(pool)) report(asked, databases.get(pool)!, null, error, []);
}

/** What `pg` takes where the settings of a client say nothing. */
export const defaultsOfPg = (): object => settings;

export function watchClient(Client: Function, defaults: object = {}): void {
  settings = defaults;
  const prototype = Client.prototype as { query: Method; connect: Method };
  const { query, connect } = prototype;

  // Every later event of a connection runs in the context its socket was made in: notifications, the events of a query
  // object. They belong to no request, and to no line of Drizzle.
  prototype.connect = function (...args) {
    const { requestId, owner } = current();
    if (owner === 'tool' || !isOn()) return connect.apply(this, args);
    quietly(() => hearGreeting(this as Client));
    const [callback, ...rest] = args;
    if (typeof callback === 'function') args = [runInRequest(requestId, () => bindContext(callback as Method)), ...rest];
    return runInRequest(null, () => connect.apply(this, args));
  };

  prototype.query = function (...args) {
    const given = toClient && toClient.client === this ? toClient.asked : null;
    const asked = isOn() ? quietly(() => (given ? askInPool(given, args) : ask(args))) : null;
    const callback = callbackOf(args);
    if (!asked || (callback && typeof callback !== 'function')) return query.apply(this, args);

    const client = this as Client;
    const answer = (error: unknown, result?: unknown): void => {
      quietly(() => answered(client, asked, error, result as Result | Result[] | undefined));
    };
    if (callback) {
      const [config, values] = args;
      const goOn = bindContext(callback as Method, ([error, result]) => answer(error, result));
      if (callback !== (config as Config).callback) return query.call(this, config, values, goOn);
      // As a third argument it would be written into the app's own object, by versions of `pg` that do not copy it.
      return query.call(this, Object.create(Object.getPrototypeOf(config), { ...Object.getOwnPropertyDescriptors(config as Config),
        callback: { value: goOn, writable: true, enumerable: true, configurable: true } }), values);
    }
    const result = query.apply(this, args) as Promise<unknown> | undefined;
    if (typeof result?.then !== 'function') return result;
    // The app gets this promise. A branch beside it would hide a rejection that the app forgot to handle.
    return result.then((value) => {
      answer(null, value);
      return value;
    }, (error: unknown) => {
      answer(error);
      throw error;
    });
  };
}

/** The callback `pg` would call: the last one given wins. */
function callbackOf([config, values, callback]: unknown[]): unknown {
  return callback || (typeof values === 'function' ? values : (config as Config | null)?.callback) || undefined;
}

/** The values that `pg` would send: those given beside the query win. */
function valuesOf([config, second]: unknown[]): unknown[] {
  const values = second && typeof second !== 'function' ? second : (config as Config | null)?.values;
  return Array.isArray(values) ? values : [];
}

const paramsOf = (values: unknown[]): Stored[] => values.map((value) => stored(value, 0, settings.parseInputDatesAsUTC));

/** Null: not a query to report. */
function ask(args: unknown[]): Asked | null {
  const { requestId, call: given, owner } = current();
  const [config] = args;
  const { text, submit }: Config = typeof config === 'string' ? { text: config } : (config ?? {});
  if (owner === 'tool' || typeof submit === 'function' || typeof text !== 'string') return null;
  const values = valuesOf(args);
  // Inside a Prisma operation the call is Prisma's. A query of the app's own there, in an extension, has its own line.
  const known = owner === 'prisma' ? null : given;
  const frames = claimer || !known ? framesOf() : [];
  const claim = claimer?.(text, values, frames) ?? null;
  if (claim === 'hidden') return { text, params: [], call: { requestId, site: null }, via: null, claim };
  const call = claim?.call ?? known ?? takeCall(frames);
  return { text, params: paramsOf(values), call, via: !claim && owner === 'drizzle' ? 'drizzle' : null, claim };
}

/** What reaches the client while the pool hands it `given`: that query, perhaps with a comment or other values from the client, or a statement of its own. */
function askInPool(given: Asked, args: unknown[]): Asked | null {
  const [config] = args;
  const text = typeof config === 'string' ? config : (config as Config | null)?.text;
  if (typeof text === 'string' && text.includes(given.text)) return { ...given, text, params: given.claim === 'hidden' ? [] : paramsOf(valuesOf(args)) };
  const own = ask(args);
  return own && { ...own, call: { requestId: given.call.requestId, site: given.call.site } };
}

function answered(client: Client, asked: Asked, error: unknown, result: Result | Result[] | undefined): void {
  const connection = connectionOf(client), { db } = connection;
  const { text, params, claim } = asked;
  const { options = '' } = client.connectionParameters;
  if (!error || typeof (error as { severity?: unknown }).severity === 'string') {      // only now is it sure that somebody listens at that address
    const reached = claim === 'hidden' ? current().call?.db : claim ? claim.db : db;
    if (claim) prismaReached(reached, client, db);
    else if (!introduced.has(db)) {
      introduced.set(db, options);
      readWithPg(db, client);
    }
    if (reached && !connection.answered) {
      connection.answered = true;
      tryAgain(reached);
    }
  }

  const results = Array.isArray(result) ? result : result ? [result] : [];
  const statements = results.length > 1 || (error && txWord(text)) || mayChangePath(text) ? statementsOf(text) : [text];
  const { tx, ownPath, onlyWords, changes } = follow(connection, text, params, error, statements, results.map(({ command }) => command));
  if (connection.tx) hearEnd(client, connection);

  // What these words did is told by their `tx` events.
  if (claim !== 'hidden' && !onlyWords && !(claim && isMixed(claim.db))) report(asked, claim?.db ?? db, tx, error, results, ownPath || beginsElsewhere(db, options));
  for (const change of changes) send({ t: 'tx', ...change, at: tick() });
}

/** Whether a connection that began with these options has another search path than the one whose settings the catalog comes from. */
export function beginsElsewhere(db: string, options: string): boolean {
  const seen = introduced.get(db) ?? options;
  return seen !== options && /search_path/i.test(seen + options);
}

/**
 * A text of these statements was answered on this connection. Says in which transaction it ran, whether with a search path of its own, and which
 * `tx` events come after its own. `commands`: what Postgres called its results. `onlyWords`: it did nothing but begin and end transactions.
 */
export function follow(session: Session, text: string, params: Stored[], error: unknown, statements: string[], commands: Result['command'][]):
{ tx: string | null; ownPath: boolean; onlyWords: boolean; changes: Change[] } {
  const { path } = session, moves = mayChangePath(text);
  let words = statements.map(txWord), ownPath = path.own, { tx } = session;
  if (error && words.length > 1) {                           // how far it came is not known
    if (words.some((word) => word && word.state !== 'begin')) path.lose(moves);
    words = [];
  }

  // `ROLLBACK TO` answers with `ROLLBACK` as well.
  const ends = commands.filter((command) => command === 'COMMIT' || command === 'ROLLBACK');
  const changes: Change[] = [];
  for (const [i, word] of words.entries()) {
    if (moves && !error) path.follow(statements[i]!, params);
    ownPath ||= path.own;
    if (!word) continue;
    if (word.state === 'begin') {
      if (!error) session.tx ??= randomUUID();
      tx ??= session.tx;
      continue;
    }
    const { state, savepoint } = word;
    const end = state === 'savepoint' || state === 'release' ? null : ends.shift();
    if (!session.tx) continue;
    if (state === 'commit' || state === 'rollback') {
      changes.push({ tx: session.tx, state: end === 'COMMIT' ? 'commit' : 'rollback', savepoint });
      path.end(end === 'COMMIT');
      session.tx = word.chain && !error ? randomUUID() : null;
      continue;
    }
    if (error) continue;
    if (state === 'savepoint') path.savepoint(savepoint);
    else if (state === 'release') path.release(savepoint);
    else path.rollbackTo(savepoint);
    changes.push({ tx: session.tx, state, savepoint });
  }
  const isPrepared = words.length === 1 && followPrepared(session, text, error, commands[0], changes);
  if (!session.tx) path.end(!error);
  return { tx, ownPath, onlyWords: !error && (isPrepared || words.every((word) => word)), changes };
}

const prepared = new Map<string, string>();                  // by the name the app gave: transactions that wait for `COMMIT PREPARED`, on any connection

/** `PREPARE TRANSACTION` lets go of a transaction that is not saved yet. False: this text is about something else. */
function followPrepared(session: Session, text: string, error: unknown, command: Result['command'], changes: Change[]): boolean {
  const [, how, name] = twoPhase.exec(text) ?? [];
  if (!how || name === undefined) return false;
  if (/^p/i.test(how)) {
    const isKept = !error && command !== 'ROLLBACK';
    if (session.tx && isKept) prepared.set(name, session.tx);
    else if (session.tx) changes.push({ tx: session.tx, state: 'rollback', savepoint: null });
    session.path.end(isKept);
    session.tx = null;
  } else if (!error) {
    const tx = prepared.get(name);
    prepared.delete(name);
    if (tx) changes.push({ tx, state: /^c/i.test(how) ? 'commit' : 'rollback', savepoint: null });
  }
  return true;
}

function report({ text, params, call, via }: Asked, db: string, tx: string | null, error: unknown, results: Result[], ownPath = false): void {
  const result = [...results].reverse().find(({ fields }) => fields?.length) ?? results[0];
  if (ownPath && result?.rows) astray.add(result.rows);
  send(withSecrets({
    t: 'sql', ...originOf(call, text), at: tick(), via, db, tx, text, params, ...tableOf(result, call.names),
    rowCount: results.length === 1 ? result?.rowCount ?? null : null, error: error ? failureOf(error) : null, ...(ownPath && { ownPath }),
  }));
}

export function tableOf(result: Result | undefined, names?: Call['names']): Pick<SqlEvent, 'fields' | 'rows' | 'truncated'> {
  const all = result?.fields ?? [];
  const rows = result?.rows ?? [];
  const inOrder = Array.isArray(rows[0]);
  // A row that is an object has lost all but the last of the columns with one name.
  const last = new Map(all.map(({ name, codeName = name }, i) => [codeName, i]));
  const columns = all.map((field, i) => ({ ...field, name: field.name, inRow: field.codeName ?? field.name, i, parser: result?._parsers?.[i] }))
    .filter(({ inRow, i }) => inOrder || last.get(inRow) === i);
  const codeNames = names?.length === all.length ? names : [];
  return {
    fields: columns.map(({ name, codeName, i, tableID = 0, columnID = 0 }) => ({ name, codeName: codeNames[i] ?? codeName ?? null, tableId: tableID, columnId: columnID })),
    rows: rows.slice(0, MAX_ROWS).map((row) => columns.map(({ inRow, i, dataTypeID, parser }) => {
      const value = inOrder ? (row as unknown[])[i] : (row as Record<string, unknown>)[inRow];
      return stored(value, dataTypeID, isDate(value) && readsUtc(dataTypeID, parser));
    })),
    truncated: rows.length > MAX_ROWS,
  };
}

function connectionOf(client: Client): Connection {
  let connection = connections.get(client);
  if (!connection) connections.set(client, connection = { db: nameOf(client), tx: null, heard: false, answered: false, path: new SearchPath() });
  return connection;
}

/** A connection that is gone takes its open transaction back. */
function hearEnd(client: Client, connection: Connection): void {
  if (connection.heard) return;
  connection.heard = true;
  client.once('end', () => quietly(() => {
    if (connection.tx) send({ t: 'tx', tx: connection.tx, state: 'rollback', savepoint: null, at: tick() });
    connection.tx = null;
  }));
}

/** One name per database and user a connection points to. */
export const dbOf = (client: Client): string => connectionOf(client).db;

function nameOf(client: Client): string {
  const { host, port, database, user } = client.connectionParameters;
  return `${user ?? ''}@${host ?? 'localhost'}:${port ?? 5432}/${database ?? user ?? ''}${wayOf(client)}`;
}

export interface TxWord { state: 'begin' | 'commit' | 'rollback' | 'savepoint' | 'rollback-to' | 'release'; savepoint: string | null;
  chain: boolean }                                           // chain: the next transaction starts at once

const START = String.raw`^(?:\s|--.*\n|/\*(?:[^*]|\*(?!/))*\*/)*`;
const mark = new RegExp(String.raw`${START}(savepoint|(?:rollback\s+(?:(?:work|transaction)\s+)?to|release)(?:\s+savepoint)?)\s+("(?:[^"]|"")+"|[^\s;]+)`, 'i');
const block = new RegExp(String.raw`${START}(begin|start\s+transaction|commit|end|rollback|abort)\b(?!\s+prepared\b)`, 'i');

const twoPhase = new RegExp(String.raw`${START}(prepare\s+transaction|commit\s+prepared|rollback\s+prepared)\s+'((?:[^']|'')*)'`, 'i');

/** What this statement does to the transaction. Null: it is none of the words for that. */
export function txWord(text: string): TxWord | null {
  const [, how, name] = mark.exec(text) ?? [];
  if (how && name) {
    const savepoint = name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name.toLowerCase();
    return { state: /^s/i.test(how) ? 'savepoint' : /^re/i.test(how) ? 'release' : 'rollback-to', savepoint, chain: false };
  }
  const word = block.exec(text)?.[1]?.toLowerCase();
  if (!word) return null;
  const state = /^[bs]/.test(word) ? 'begin' : /^[ce]/.test(word) ? 'commit' : 'rollback';
  return { state, savepoint: null, chain: /\band\s+chain\b/i.test(text) };
}

/** The statements of a text that holds several. */
export function statementsOf(text: string): string[] {
  const statements = [''];
  for (const [piece] of text.matchAll(/'(?:[^']|'')*'|"(?:[^"]|"")*"|(\$\w*\$)[\s\S]*?\1|--.*|\/\*(?:[^*]|\*(?!\/))*\*\/|[^'"$;/-]+|[\s\S]/g)) {
    if (piece === ';') statements.push('');
    else if (!/^(?:--|\/\*)/.test(piece)) statements[statements.length - 1] += piece;
  }
  return statements.filter((statement) => statement.trim());
}

export const failureOf = (error: unknown): Failure => {
  const { code, message } = error as { code?: unknown; message?: unknown };
  return { code: typeof code === 'string' ? code : null, message: String(message || code || error) };
};

// By their type and not by the value: Drizzle asks `pg` for intervals and some arrays as text.
// Binary data, JSON, intervals and the arrays of Postgres's own types; 1000 to 1041 are all arrays but one.
const LEFT_OUT = new Set([17, 114, 143, 199, 629, 651, 719, 775, 791, 1115, 1182, 1183, 1185, 1186, 1187, 1231, 1270, 1561, 1563, 2951, 3802, 3807]);
const isLeftOut = (type: number): boolean => LEFT_OUT.has(type) || (type >= 1000 && type <= 1041 && type !== 1033);

// `pg` reads `date` and `timestamp` as local time, and apps often change that. In many places one of these two days has no offset.
const KNOWN: Record<number, { inUtc: Record<string, number>; answers: WeakMap<Parser, boolean> }> = {
  1082: { inUtc: { '2026-01-15': Date.UTC(2026, 0, 15), '2026-07-15': Date.UTC(2026, 6, 15) }, answers: new WeakMap() },
  1114: { inUtc: { '2026-01-15 12:34:56': Date.UTC(2026, 0, 15, 12, 34, 56), '2026-07-15 12:34:56': Date.UTC(2026, 6, 15, 12, 34, 56) }, answers: new WeakMap() },
};

/** Whether this function, perhaps the app's own, reads such a text as UTC. */
function readsUtc(type = 0, parser?: Parser): boolean {
  const known = KNOWN[type];
  if (!known || !parser) return false;
  let answer = known.answers.get(parser);
  if (answer === undefined) {
    try {
      answer = Object.entries(known.inUtc).every(([text, moment]) => Number(parser(text)) === moment);
    } catch {
      answer = false;                                        // it is made for other texts
    }
    known.answers.set(parser, answer);
  }
  return answer;
}

/** `utc`: the text of a date is in UTC, not in local time. */
export function stored(value: unknown, type = 0, utc = false): Stored {
  if (value === null || value === undefined) return null;
  if (type === 1186 || type === 1187) return { omitted: true };                       // an interval is no secret, whatever the column is called
  if (isLeftOut(type)) return leftOut(value);
  if (typeof value === 'string') return value.length > MAX_TEXT ? leftOut(value) : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (isDate(value) && !Number.isNaN(value.getTime())) return dateText(value, utc);
  const { toFixed } = value as { toFixed?: unknown };        // a decimal number of some library
  return typeof toFixed === 'function' ? String(toFixed.call(value)) : leftOut(value);
}

const two = (number: number): string => (number < 10 ? `0${number}` : `${number}`);
const zones = new Map<number, string>();                     // by the offset in minutes

export function zoneOf(offset: number): string {
  let zone = zones.get(offset);
  if (zone === undefined) {
    const minutes = Math.trunc(Math.abs(offset));
    zones.set(offset, zone = `${offset < 0 ? '-' : '+'}${two(Math.floor(minutes / 60))}:${two(minutes % 60)}`);
  }
  return zone;
}

/** A date as `pg` sends it to Postgres: in local time, or in UTC for an app that has set `parseInputDatesAsUTC`. A list may hold hundreds, and the app waits. */
export function dateText(date: Date, utc: boolean): string {
  const year = utc ? date.getUTCFullYear() : date.getFullYear();
  const [month, day, hours, minutes, seconds, offset] = utc
    ? [date.getUTCMonth(), date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), 0] as const
    : [date.getMonth(), date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds(), -date.getTimezoneOffset()] as const;
  return `${String(year < 1 ? 1 - year : year).padStart(4, '0')}-${two(month + 1)}-${two(day)}T${two(hours)}:${two(minutes)}:${two(seconds)}`
    + `.${String(date.getUTCMilliseconds()).padStart(3, '0')}${zoneOf(offset)}${year < 1 ? ' BC' : ''}`;
}
