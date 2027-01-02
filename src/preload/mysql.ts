import { randomUUID } from 'node:crypto';
import { errorMonitor, type EventEmitter } from 'node:events';
import { isDate } from 'node:util/types';
import type { SqlEvent, Stored } from '../shared/protocol.js';
import { isPlainMode } from '../shared/rules.js';
import { leftOut, withSecrets } from '../shared/value.js';
import { bindContext, current, goOnIn, originOf, runInRequest, takeCall, tick, type Call } from './context.js';
import { isOn, quietly } from './guard.js';
import { send } from './link.js';
import { readWithMysql, wayOfMysql, type MysqlConfig } from './mysql-reader.js';
import { firstWords, isReadDirectly, statementsOf, temporaryTable, txWordOf, type Part } from './mysql-text.js';
import { dateText, failureOf, stored, type TxWord } from './pg.js';
import { tryAgain } from './reader.js';

type Method = (this: unknown, ...args: unknown[]) => unknown;
interface Config extends MysqlConfig { clientFlags?: number; timezone?: string; namedPlaceholders?: boolean; queryFormat?: unknown; pipelining?: boolean }
interface Connection extends EventEmitter {
  config: Config; stream: EventEmitter; serverStatus?: number; clientEncoding?: string;
  format(sql: string, values: unknown): string;
  _resolveNamedPlaceholders(options: Named): void;
}
interface Named { sql: string; values: unknown; namedPlaceholders?: boolean }
interface Command extends EventEmitter { sql?: string; values?: unknown; namedPlaceholders?: boolean; onResult?: Method; options?: { nestTables?: boolean | string };
  _rows?: unknown[]; _fields?: unknown[]; _resultIndex?: number }
interface Field { name: string; schema?: string; table?: string; orgTable?: string; orgName?: string; columnType?: number; characterSet?: number }
interface Header { affectedRows?: number; insertId?: number | string; info?: string; serverStatus?: number; warningStatus?: number;
  stateChanges?: { schema?: string | null; systemVariables?: Record<string, string> } }
/** What one statement gave back: rows, or a header where there are none. */
interface Result { fields?: Field[]; rows: unknown[]; count: number; header?: Header }

/** What is known when the app calls `mysql2`. `sql`: the text as the app gave it. `timezone`: in which the library writes and reads dates. */
interface Asked extends Part { sql: string; call: Call; via: SqlEvent['via']; isPrepared: boolean; timezone?: string; command?: Command }
/** What a name without a schema means to a statement. */
interface Where { database: string | null; isLost: boolean; ownTables: string[]; charset: string | null }
/**
 * What the tool knows of a connection. `database` and `zone`: as they are now. `isLost`: nobody knows the database. `zone` null: as the server sets it.
 * `charset`: of what is sent and comes back, null: it has every letter.
 * `ownMode`: the app has set a `sql_mode` in which a column can hold something else than what was sent. `ownSteps`: and how far new numbers lie apart.
 */
interface Session { place: string; database: string | null; isLost: boolean; zone: string | null; charset: string | null; ownMode: boolean; ownSteps: boolean; tx: string | null; isHeard: boolean; isAnswered: boolean; temporary: Set<string> }

const MAX_ROWS = 200;
const MAX_PARAMS = 65_535;                                   // as many as Postgres takes. A longer list is told as the app wrote it
const IN_TRANSACTION = 1, AUTOCOMMIT = 2;                    // of the status that MySQL sends with an answer
const SEVERAL = 65_536;                                      // the flag of a connection that takes several statements in one text

const sessions = new WeakMap<object, Session>();
const databases = new WeakMap<object, string>();             // of the pools that had a connection
const places = new WeakMap<object, Pick<SqlEvent, 'db' | 'ownPath'>>();                // of the rows that the app got
const introduced = new Set<string>();
const callsOf = new WeakMap<object, () => Call | undefined>();                         // of Drizzle's queries, by the `typeCast` that it makes for each

// A pool runs a waiting query from the code that gave the connection back. As in `pg.ts` the call goes from its `query` to `getConnection`,
// and from there to `query` of the connection. Both steps are synchronous.
let toConnect: Asked | null = null;
let toConnection: { connection: unknown; asked: Asked } | null = null;

/** Where these rows, the very list that `mysql2` gave, come from. */
export const placeOfRows = (rows: object): Pick<SqlEvent, 'db' | 'ownPath'> | undefined => places.get(rows);

/**
 * Drizzle sends these options for a query, and `callOf` knows its line: an awaited query runs when nothing of the app is on the stack.
 * Nothing is put around `query`, because the errors of `mysql2/promise` would show that.
 */
export function callForOptions({ typeCast }: { typeCast?: unknown }, callOf: () => Call | undefined): void {
  if (typeof typeCast === 'function') callsOf.set(typeCast, callOf);
}

/** `kind`: the part of the library that this class is. A cluster gets its connections from pools. */
export function watchMysql(kind: 'connection' | 'pool' | 'cluster' | 'statement', Class: Function): void {
  const prototype = Class.prototype as Record<string, Method>;
  // In a bundle the classes that only add `promise` to these look the same.
  if (!Object.hasOwn(prototype, 'execute')) return;
  if (kind === 'statement') prototype.execute = watchStatement(prototype.execute!);
  else if (kind === 'connection') watchConnection(prototype);
  else watchPool(prototype, kind === 'pool');
}

function watchPool(prototype: Record<string, Method>, opens: boolean): void {
  for (const name of ['query', 'execute']) {
    const method = prototype[name]!;
    prototype[name] = function (...args) {
      toConnect = isOn() ? quietly(() => askPool(args, name === 'execute')) ?? null : null;
      try {
        return method.apply(this, args);
      } finally {
        toConnect = null;
      }
    };
  }
  const getConnection = prototype.getConnection!;
  prototype.getConnection = function (...args) {
    const asked = toConnect, [callback] = args;
    toConnect = null;
    if (!isOn() || typeof callback !== 'function') return getConnection.apply(this, args);
    const goOn = bindContext(callback as Method, ([error, connection]) => {
      quietly(() => reached(this as object, asked, error, connection as Connection | undefined));
    }, () => {
      toConnection = null;
    });
    // The events of a connection come from its socket, which belongs to the request that opened it.
    return opens ? runInRequest(null, () => getConnection.call(this, goOn)) : getConnection.call(this, goOn);
  };
}

function askPool([sql]: unknown[], isPrepared: boolean): Asked | null {
  const text = textOf(sql);
  return text === null ? null : ask(text, isPrepared, sql);
}

/** The pool has a connection for the app, or none. `asked`: for a query of the pool. */
function reached(pool: object, asked: Asked | null, error: unknown, connection: Connection | undefined): void {
  if (connection) databases.set(pool, nameOf(sessionOf(connection)));
  if (!asked) return;
  if (connection) toConnection = { connection, asked };
  else if (databases.has(pool)) report(asked, asked, databases.get(pool)!, null, error, null);
}

function watchConnection(prototype: Record<string, Method>): void {
  prototype.query = watchCall(prototype.query!, false);
  prototype.execute = watchCall(prototype.execute!, true);
  for (const name of ['prepare', 'ping', 'reset', 'changeUser']) {
    const method = prototype[name];
    if (method) prototype[name] = function (...args) {
      const place = isOn() ? args.findIndex((arg) => typeof arg === 'function') : -1;
      if (place >= 0) args[place] = bindContext(args[place] as Method);
      const command = method.apply(this, args) as Command;
      if (/^[rc]/.test(name) && current().owner !== 'tool') quietly(() => command.once('end', () => quietly(() => startAnew(this as Connection, name === 'reset'))));
      return command;
    };
  }
}

const isCommand = (sql: unknown): sql is Command => typeof (sql as Command | null)?.on === 'function';
const textOf = (sql: unknown): string | null => {
  const text = typeof sql === 'string' ? sql : (sql as { sql?: unknown } | null | undefined)?.sql;
  return typeof text === 'string' ? text : null;
};

/** `query` and `execute` of a connection. */
function watchCall(method: Method, isPrepared: boolean): Method {
  return function (...args) {
    const connection = this as Connection;
    const asked = isOn() ? quietly(() => askConnection(connection, args, isPrepared)) : null;
    if (!asked) return method.apply(this, args);
    const [sql] = args, place = args.findIndex((arg, i) => i > 0 && typeof arg === 'function');
    const hears = (callback: Method): Method => bindContext(callback, ([error, rows, fields]) => {
      quietly(() => answered(connection, asked, error, resultsOf(rows, fields)));
    });
    const hasCallback = place > 0 || (isCommand(sql) && !!sql.onResult);
    if (isCommand(sql) && sql.onResult) sql.onResult = hears(sql.onResult);            // made by the library, for this one query
    else if (hasCallback) args[place] = hears(args[place] as Method);
    const command = method.apply(this, args) as Command;
    quietly(() => heed(connection, asked, command, hasCallback));
    return command;
  };
}

/** `execute` of a statement that the app has prepared itself. */
function watchStatement(method: Method): Method {
  return function (...args) {
    const { query, _connection: connection } = this as { query?: unknown; _connection: Connection };
    const [first] = args, place = args.findIndex((arg) => typeof arg === 'function');
    const asked = isOn() && typeof query === 'string' ? quietly(() => {
      const asked = ask(query, true);
      const { timezone } = connection.config;
      return asked && { ...asked, timezone, params: Array.isArray(first) ? first.map((value) => bound(value, timezone)) : [] };
    }) : null;
    if (!asked) return method.apply(this, args);
    if (place >= 0) args[place] = bindContext(args[place] as Method, ([error, rows, fields]) => {
      quietly(() => answered(connection, asked, error, resultsOf(rows, fields)));
    });
    const command = method.apply(this, args) as Command;
    quietly(() => heed(connection, asked, command, place >= 0));
    return command;
  };
}

/** Null: not a query to report. */
function ask(sql: string, isPrepared: boolean, options?: unknown): Asked | null {
  const { call, owner } = current();
  if (owner === 'tool') return null;
  const { typeCast } = Object(options) as { typeCast?: unknown }, built = typeof typeCast === 'function' ? callsOf.get(typeCast)?.() : undefined;
  return { sql, text: sql, params: [], call: built ?? call ?? takeCall(), via: built || owner === 'drizzle' ? 'drizzle' : null, isPrepared };
}

function askConnection(connection: Connection, args: unknown[], isPrepared: boolean): Asked | null {
  const given = toConnection?.connection === connection ? toConnection.asked : null;
  toConnection = null;                                       // what the app asks in a callback inside is its own
  const [sql, second] = args, text = textOf(sql);
  if (text === null) return null;
  const asked = given ?? ask(text, isPrepared, sql);
  const own = typeof sql === 'string' ? undefined : (sql as Named).values;
  // `query` takes the values beside an object, `execute` those inside.
  const values = typeof second === 'function' || second === undefined || (isPrepared && own) ? own : second;
  return asked && { ...asked, timezone: connection.config.timezone, ...sent(connection, { sql: text, values, namedPlaceholders: typeof sql === 'string' ? undefined : (sql as Named).namedPlaceholders }, isPrepared) };
}

/** What goes to MySQL, with a `?` in place of each value. */
function sent(connection: Connection, { sql, values, namedPlaceholders }: Named, isPrepared: boolean): Part {
  const { config } = connection, { timezone } = config;
  if (values === undefined || values === null) return { text: sql, params: [] };
  if (!isPrepared && typeof config.queryFormat === 'function') return { text: sql, params: [] };                       // see `heed`
  const isNamed = (namedPlaceholders ?? config.namedPlaceholders) === true && !Array.isArray(values);
  const params: Stored[] = [], change = isPrepared ? (value: unknown) => value : marker(params, timezone);
  try {
    // The library itself finds the places, so what is told is what it does. The app's own objects are only read.
    const given = !isNamed ? isPrepared ? values : change(values)
      : new Proxy({}, { get: (_target, name) => change((values as Record<string | symbol, unknown>)[name]) });
    const options: Named = { sql, values: given, ...(namedPlaceholders !== undefined && { namedPlaceholders }) };
    if (isNamed) connection._resolveNamedPlaceholders(options);
    if (isPrepared) return { text: options.sql, params: Array.isArray(options.values) ? options.values.map((value) => bound(value, timezone)) : [] };
    return { text: connection.format(options.sql, options.values), params };
  } catch {
    return { text: sql, params: [leftOut(values)] };              // too many of them, or the library refuses them and will tell the app
  }
}

/** Gives a copy of the values in which each single one writes a `?` and goes to `params` at the moment the library writes it. */
function marker(params: Stored[], timezone: string | undefined): (value: unknown) => unknown {
  let left = MAX_PARAMS;
  const change = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(change);
    if (value instanceof Set) return new Set([...value].map(change));
    if (value instanceof Map) return new Map([...value].map(([key, one]) => [key, change(one)]));
    if (typeof value === 'function') return value;
    if (typeof value === 'object' && value !== null && !isDate(value) && !ArrayBuffer.isView(value)) {
      const { toSqlString } = value as { toSqlString?: unknown }, prototype = Object.getPrototypeOf(value);
      // An object of a class writes itself in its own way: its values stand in the text then.
      if (typeof toSqlString === 'function' || (prototype !== null && prototype !== Object.prototype)) return value;
      return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, change(one)]));
    }
    if (--left < 0) throw new RangeError('too many values');
    return { toSqlString: () => {
      params.push(typeof value === 'boolean' ? Number(value) : param(value, timezone));
      return '?';
    }, toString: () => String(value) };                      // for `??`
  };
  return change;
}

/** A value of `execute`. Objects go as JSON. */
const bound = (value: unknown, timezone?: string): Stored => (typeof value === 'boolean' ? Number(value) : typeof value === 'object' && value !== null && !isDate(value) ? leftOut(value) : param(value, timezone));

const HAS_OFFSET = /^\s*\d{4}-\d\d?-\d\d?[ T]\d\d?:\d\d.*[+-]\d\d:\d\d\s*$/;

/** A value of the app on its way to MySQL, which moves a text with an offset into the time zone of the session. */
const param = (value: unknown, timezone?: string): Stored => (typeof value === 'string' && HAS_OFFSET.test(value) ? { omitted: true } : storedValue(value, timezone));

/** `mysql2` writes and reads a date as a clock shows it in the `timezone` of its settings. */
function storedValue(value: unknown, timezone = 'local'): Stored {
  if (!isDate(value) || Number.isNaN(value.getTime())) return stored(value);
  if (timezone === 'local') return dateText(value, false);
  const [offset, sign, hours, minutes] = /^([+-])(\d\d):?(\d\d)$/.exec(timezone) ?? [];
  if (!offset) return dateText(value, true);
  const shifted = new Date(value.getTime() + (Number(hours) * 60 + Number(minutes)) * (sign === '-' ? -60_000 : 60_000));
  return dateText(shifted, true).replace(/\+00:00$/, `${sign}${hours}:${minutes}`);
}

/** The query is on its way. Without a callback its events tell the answer, and the app's listeners run in the context of the call. */
function heed(connection: Connection, asked: Asked, command: Command, hasCallback: boolean): void {
  asked.command = command;
  if (typeof connection.config.queryFormat === 'function' && !asked.isPrepared && typeof command.sql === 'string') asked.text = command.sql;
  if (hasCallback) return;
  const context = current(), results: Result[] = [];
  let isDone = false;
  const done = (error: unknown): void => {
    if (!isDone) answered(connection, asked, error, results);
    isDone = true;
  };
  const listen = (name: string | symbol, step: (value: unknown) => void): void => {
    command.on(name, (value: unknown) => {
      goOnIn(context);
      quietly(() => step(value));
    });
  };
  listen('fields', (fields) => { results.push({ fields: fields as Field[] | undefined, rows: [], count: 0 }); });
  listen('result', (row) => {
    const result = results.at(-1);
    if (!result) return;
    if (!result.fields) result.header = row as Header;
    else if (++result.count <= MAX_ROWS) result.rows.push(row);
  });
  // Not 'error': an error that nobody listens to must still end the app.
  listen(errorMonitor, (error) => done(error));
  listen('end', () => done(null));
}

/** What a callback gets: one result, or a list of them when the text holds several statements or calls a procedure. */
function resultsOf(rows: unknown, fields: unknown): Result[] {
  if (rows === undefined || rows === null) return [];
  const isList = Array.isArray(fields) && Array.isArray(rows) && fields.some((one) => one === undefined || Array.isArray(one));
  return isList ? rows.map((one, i) => resultOf(one, (fields as unknown[])[i])) : [resultOf(rows, fields)];
}

const resultOf = (rows: unknown, fields: unknown): Result => (Array.isArray(rows) ? { fields: fields as Field[], rows, count: rows.length } : { rows: [], count: 0, header: rows as Header });

/** The error is an answer of the server, not the end of a connection or a mistake in the call. */
const isFromServer = (error: unknown): boolean => typeof (error as { sqlState?: unknown }).sqlState === 'string';

function answered(connection: Connection, asked: Asked, error: unknown, given: Result[]): void {
  const session = sessionOf(connection), { command, text, params } = asked;
  const takesSeveral = !asked.isPrepared && ((connection.config.clientFlags ?? 0) & SEVERAL) !== 0;
  // What came before the statement that failed has happened.
  const { _rows: rows = [], _fields: fields = [], _resultIndex: index = 0 } = command ?? {};
  const results = !error ? given : (given.length ? given : rows.map((one, i) => resultOf(one, fields[i]))).slice(0, index);
  const statements = takesSeveral && (error || results.length > 1) ? statementsOf(text, params) : [{ text, params }];
  const events: (() => void)[] = [];
  // A procedure gives any number of results.
  const isClear = statements.length < 2 || !statements.some((one) => firstWords(one.text, 1)[0] === 'call');
  if (isClear && (error ? statements.length > results.length : statements.length === results.length)) {
    for (const [i, result] of results.entries()) follow(connection, session, asked, statements[i]!, null, result, i === results.length - 1 && !error, events);
    if (error) follow(connection, session, asked, statements[results.length]!, error, null, false, events);
  } else {
    const last = [...results].reverse().find((result) => result.fields) ?? results.at(-1) ?? null, header = results.at(-1)?.header;
    const whole = last && { ...last, header, count: NaN };
    if (statements.length < 2) follow(connection, session, asked, { text, params }, error, whole, true, events);
    else followAll(connection, session, asked, statements, error, whole, events);
  }
  // Only now is it known which database this connection has from here on. One that the server has ended, as after a refused `changeUser`, leads to none.
  if (!error || isFromServer(error) && !/^08/.test((error as { sqlState: string }).sqlState)) introduce(connection, session);
  for (const event of events) event();
}

function introduce(connection: Connection, session: Session): void {
  const db = nameOf(session);
  if (!introduced.has(db)) {
    introduced.add(db);
    readWithMysql(db, connection, session);
  }
  if (!session.isAnswered) tryAgain(db);
  session.isAnswered = true;
}

/** What MySQL runs outside of any transaction, so that it first ends the open one. */
const ENDS_BEFORE = /^(?:alter|analyze|cache|check|create|drop|flush|grant|install|lock|optimize|rename|repair|reset|revoke|truncate|uninstall|unlock)$/;
const endsBefore = ([verb = '', second = '', ...more]: string[]): boolean => ENDS_BEFORE.test(verb) && second !== 'temporary' || verb === 'load' && second === 'index'
  || verb === 'set' && [second, ...more].includes('autocommit');
/** A deadlock, a full table of locks, and in MariaDB a row that somebody else has changed. Any other error takes back only its own statement. */
const TAKES_ALL_BACK = new Set([1213, 1206, 1020]);

/** One statement and its answer: what it means for the transaction, the database and the time zone. The events go to `events`. */
function follow(connection: Connection, session: Session, asked: Asked, part: Part, error: unknown, result: Result | null, isLast: boolean, events: (() => void)[]): void {
  const { text } = part, words = firstWords(text, 6), word = txWordOf(text), db = nameOf(session);
  const status = result?.header?.serverStatus ?? (result && isLast && !connection.config.pipelining ? connection.serverStatus : undefined);
  const isOpen = status === undefined ? undefined : (status & IN_TRANSACTION) !== 0;
  const end = (state: Exclude<TxWord['state'], 'begin'>, savepoint: string | null = null): void => {
    const { tx } = session;
    if (tx) events.push(() => send({ t: 'tx', tx, state, savepoint, at: tick() }));
  };
  const tell = (): void => {
    const { tx } = session, where = whereOf(session, text);
    events.push(() => report(asked, part, db, tx, error, result, words, where));
  };

  if (error) {
    const { errno, code } = error as { errno?: number; code?: string };
    if (endsBefore(words) && isFromServer(error) && code !== 'ER_PARSE_ERROR') {
      if (!asked.isPrepared) end('commit');                  // it may have failed before it ran, then nobody knows
      session.tx = null;
    }
    tell();
    if (word?.state === 'commit' || word?.state === 'rollback' || TAKES_ALL_BACK.has(errno ?? 0)) {
      end('rollback');
      session.tx = null;
    }
    return;
  }
  if (word?.state === 'begin') {
    end('commit');                                           // of the one before
    if (isOpen !== false) open(connection, session, true);
  } else if (word?.state === 'commit' || word?.state === 'rollback') {
    end(word.state);
    session.tx = null;
    if (isOpen ?? word.chain) open(connection, session, true);
  } else if (word) end(word.state, word.savepoint);
  else {
    if (isOpen === false && session.tx) {
      if (endsBefore(words)) end('commit');                  // otherwise a procedure has done it, and nobody knows how
      session.tx = null;
    }
    // Some versions tell the status of the answer before.
    if (isOpen && (result?.header || !(status! & AUTOCOMMIT))) open(connection, session);
    tell();
  }
  change(session, text, result?.header);
}

/** Several statements of which nobody can tell which one gave what. If they open or end a transaction, whether it was committed is not known. */
function followAll(connection: Connection, session: Session, asked: Asked, statements: Part[], error: unknown, result: Result | null, events: (() => void)[]): void {
  const db = nameOf(session), texts = statements.map(({ text }) => text);
  if (texts.some((text) => txWordOf(text) || endsBefore(firstWords(text, 6)))) {
    session.tx = null;
    open(connection, session);
  }
  if (texts.some((text) => /^\s*use\b/i.test(text))) session.isLost = true;
  const { tx } = session, where = whereOf(session, asked.text);
  events.push(() => report(asked, asked, db, tx, error, result, ['several'], where));
  if (((result?.header?.serverStatus ?? 0) & IN_TRANSACTION) === 0) session.tx = null;
}

/** Many apps only take one word out of the mode that the server has. */
const keepsMode = (text: string): boolean => (/\bsql_mode\s*:?=[\s\w(]*@@(?:\w+\.)?sql_mode\b/i.test(text) ? !/STRICT_|TRADITIONAL|ANSI|NO_BACKSLASH/i.test(text) : isPlainMode(text));

/** What the statement has changed for all that come after it on this connection. */
function change(session: Session, text: string, header: Header | undefined): void {
  const { schema, systemVariables } = header?.stateChanges ?? {};
  const [, quoted, plain] = /^\s*use\s+(?:`((?:[^`]|``)+)`|([^\s;`]+))/i.exec(text) ?? [];
  const database = schema || quoted?.replaceAll('``', '`') || plain;
  if (database) Object.assign(session, { database, isLost: false });
  // Not every server tells it, and some that only speak the language of MySQL do not.
  const zone = systemVariables?.time_zone ?? /^\s*set\s+(?:session\s+|local\s+|@@(?:session\.)?)?time_zone\s*:?=\s*'([^']+)'/i.exec(text)?.[1];
  if (zone) session.zone = zone;
  const { character_set_client: sent, character_set_results: got } = systemVariables ?? {};
  if (sent || got) session.charset = [sent, got].find((name) => name && name !== 'utf8mb4') ?? (sent && got ? null : session.charset);
  if (firstWords(text, 1)[0] === 'set') {
    session.ownMode ||= /\bsql_mode\b/i.test(text) && !keepsMode(text);
    session.ownSteps ||= /\bauto_increment_increment\b/i.test(text);
  }
  const temporary = temporaryTable(text);
  if (temporary) session.temporary.add(temporary);
}

/** `ownTables`: those of this connection alone that a statement can mean. Under the same name everybody else has another one. */
const whereOf = ({ database, isLost, charset, temporary }: Session, text: string): Where =>
  ({ database, isLost, charset, ownTables: temporary.size ? [...temporary].filter((name) => text.toLowerCase().includes(name)) : [] });

function open(connection: Connection, session: Session, isNew = false): void {
  if (isNew) session.tx = null;
  session.tx ??= randomUUID();
  if (session.isHeard) return;
  session.isHeard = true;
  connection.stream.once('close', () => quietly(() => takeBack(session)));
}

function takeBack(session: Session): void {
  if (session.tx) send({ t: 'tx', tx: session.tx, state: 'rollback', savepoint: null, at: tick() });
  session.tx = null;
}

/** After `reset` and `changeUser` a connection is as good as new. */
function startAnew(connection: Connection, keepsDatabase: boolean): void {
  const session = sessionOf(connection), { database, isLost, isHeard } = session;
  takeBack(session);
  Object.assign(session, sessionFrom(connection), { isHeard }, keepsDatabase && { database, isLost });
}

function sessionOf(connection: Connection): Session {
  let session = sessions.get(connection);
  if (!session) sessions.set(connection, session = sessionFrom(connection));
  return session;
}

function sessionFrom({ config, clientEncoding = 'utf8' }: Connection): Session {
  const { host, port, user, database, socketPath } = config;
  return { place: `mysql://${user ?? ''}@${socketPath ?? `${host ?? 'localhost'}:${port ?? 3306}`}${wayOfMysql(config)}`, database: database || null, isLost: false, zone: null, charset: clientEncoding === 'utf8' ? null : clientEncoding, ownMode: false, ownSteps: false,
    tx: null, isHeard: false, isAnswered: false, temporary: new Set() };
}

/** One name per server, user, database and settings of the session. Those of one database meet again in its `identity`. */
const nameOf = ({ place, database, zone, ownMode, ownSteps }: Session): string =>
  `${place}/${database ?? ''}${zone === null ? '' : ` in ${zone}`}${ownMode ? ' in a mode of its own' : ''}${ownSteps ? ' in steps of its own' : ''}`;

function report(asked: Asked, { text, params }: Part, db: string, tx: string | null, error: unknown, result: Result | null, words: string[] = [], where?: Where): void {
  const { sql, call, via } = asked, { database = null, ownTables = [], isLost = false, charset = null } = where ?? {};
  const place = { db, ...((isLost || ownTables.length) && { ownPath: true as const }) };
  if (result?.rows) places.set(result.rows, place);
  const isUpsert = /\bon\s+duplicate\s+key\s+update\b/i.test(text);
  const newId = error || isUpsert || !/^(?:insert|replace)$/.test(words[0] ?? '') ? null : idText(result?.header?.insertId);
  send(withSecrets({
    t: 'sql', ...originOf(call, sql), at: tick(), via, ...place, tx, dialect: 'mysql', text, params, ...tableOf(result, asked, (field) => originIn(text, field, database, ownTables)),
    rowCount: result ? countOf(result, words, isUpsert) : null, error: error ? failureOf(error) : null, ...(newId !== null && { newId }), ...(result?.header?.warningStatus && { warned: true as const }), ...(charset && { charset }),
  }));
}

/** Null: none, or JavaScript has rounded it. */
const idText = (id: unknown): string | null => (typeof id === 'string' && id !== '0' || typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? String(id) : null);

/** How many rows were read, or stand as the statement says. A row that a new one met counts twice, as MySQL tells it, if it is another one now. Null: it cannot be told. */
function countOf({ header, count }: Result, [verb = '']: string[], isUpsert: boolean): number | null {
  if (!header) return Number.isNaN(count) ? null : count;
  if (Number.isNaN(count) || !/^(?:insert|replace|update|delete|load|with)$/.test(verb)) return null;
  // "Rows matched: 1  Changed: 0", "Records: 3  Duplicates: 1", in the language of the server.
  const told = /\d+/.exec(header.info ?? '')?.[0], affected = header.affectedRows ?? null;
  if (verb === 'update' || verb === 'with') return told ? Number(told) : affected;
  // An app can switch off that a row counts which was so already.
  return isUpsert && affected === 0 ? Number(told ?? 1) : affected;
}

/** JSON, bits, places on a map and vectors; and what holds bytes instead of letters. */
const LEFT_OUT = new Set([16, 242, 245, 255]), MAY_BE_BYTES = new Set([15, 249, 250, 251, 252, 253, 254]), BYTES = 63;
const isLeftOut = ({ columnType = 0, characterSet }: Field): boolean => LEFT_OUT.has(columnType) || (characterSet === BYTES && MAY_BE_BYTES.has(columnType));

function tableOf(result: Result | null, { call: { names, forms = [] }, command, timezone }: Asked, originOfField: (field: Field) => SqlEvent['fields'][number]['from']): Pick<SqlEvent, 'fields' | 'rows' | 'truncated'> {
  const nestTables = command?.options?.nestTables;
  const all = result?.fields ?? [], rows = result?.rows ?? [], inOrder = Array.isArray(rows[0]);
  const pathOf = ({ name, table = '' }: Field): string[] => (nestTables === true ? [table, name] : typeof nestTables === 'string' ? [table + nestTables + name] : [name]);
  // A row that is an object has lost all but the last of the columns with one name.
  const last = new Map(all.map((field, i) => [JSON.stringify(pathOf(field)), i]));
  const columns = all.map((field, i) => ({ field, i, path: pathOf(field) })).filter(({ i, path }) => inOrder || last.get(JSON.stringify(path)) === i);
  const codeNames = names?.length === all.length ? names : [];
  return {
    fields: columns.map(({ field, i }) => {
      const from = originOfField(field);
      const as = codeNames.length ? forms[i] : undefined;
      return { name: field.name, codeName: codeNames[i] ?? null, tableId: 0, columnId: 0, ...(from && { from }), ...(as && { as }) };
    }),
    rows: rows.slice(0, MAX_ROWS).map((row) => columns.map(({ field, i, path }): Stored => {
      const value = inOrder ? (row as unknown[])[i] : path.reduce<unknown>((part, name) => (part as Record<string, unknown> | null | undefined)?.[name], row);
      return value !== null && value !== undefined && isLeftOut(field) ? leftOut(value) : storedValue(value, timezone);
    })),
    truncated: (result?.count ?? 0) > MAX_ROWS || rows.length > MAX_ROWS,
  };
}

/** Undefined: not a column of a table, or MySQL does not say for sure which one. */
function originIn(text: string, { schema, table, orgTable, orgName }: Field, database: string | null, ownTables: string[]): SqlEvent['fields'][number]['from'] {
  if (!schema || !table || !orgTable || !orgName || ownTables.includes(orgTable.toLowerCase())) return undefined;
  return isReadDirectly(text, { schema, table, orgTable }, database) ? { schema, table: orgTable, column: orgName } : undefined;
}
