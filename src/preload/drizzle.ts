import { isDeepStrictEqual, types } from 'node:util';
import type { Models, Stored, ValueForm } from '../shared/protocol.js';
import { leftOut, withSecrets } from '../shared/value.js';
import { callNow, originOf, runWithCall, takeCall, tick, type Call } from './context.js';
import { quietly } from './guard.js';
import { send } from './link.js';
import { callForOptions, placeOfRows } from './mysql.js';
import { dbOf, dbOfPool, hasOwnPath } from './pg.js';
import { sourceOf } from './postgres-js.js';
import { callFor, dbOfSqlite, preparesFor } from './sqlite.js';

// What this file reads from Drizzle's objects. Drizzle's own types leave most of it out.
interface Column { name: string; enum?: unknown; mode?: unknown; getSQLType(): string }
interface Table { schema: string | undefined; dbName: string; columns: Record<string, Column>;
  relations: Record<string, { referencedTable: Record<symbol, string | undefined> }> }
type Send = (...args: unknown[]) => unknown;
type Client = Send | { query: Send } | ({ query: Send } & Parameters<typeof dbOf>[0]) | { unsafe: Send };           // a function: for `pg-proxy`; unsafe: postgres.js
interface Session { client: Client; prepareQuery(...args: unknown[]): Prepared }
interface Prepared { client: Client; query?: object; rawQuery?: object; stmt?: object; fields?: { path: string[]; field: object }[]; customResultMapper?: Mapper }
type Mapper = (rows: unknown[], mapValue?: (value: unknown) => unknown) => unknown;
interface RelationalQuery { mode: string; queryMode?: string; schema: Record<string, Table>; tableNamesMap: Record<string, string>;
  tableConfig: { tsName: string }; dialect: { casing?: { getColumnCasing(column: Column): string } }; session: Session }

const calls = new WeakMap<object, Call>();
const watched = new WeakSet<object>();                       // prototypes
let preparing: object | null = null;

const entityKind = Symbol.for('drizzle:entityKind');
const kindOf = (value: object): string => (value.constructor as unknown as Record<symbol, string | undefined>)[entityKind] ?? '';

/** A Drizzle query was created in the code. */
export function born(query: object): undefined {
  quietly(() => {
    const kind = kindOf(query);
    if (!/^(?:Pg|MySql|SQLite)/.test(kind)) return;          // for another database
    calls.set(query, takeCall());
    const prototype = Object.getPrototypeOf(query), name = kind.startsWith('MySql') ? 'prepare' : '_prepare';
    if (kind === 'PgRaw' || watched.has(prototype) || !prototype[name]) return;
    watched.add(prototype);
    whenTaken(prototype, name, (query) => {
      preparing = query;
      const { session } = query as { session?: Session };
      if (session) watchSession(session);
    });
  });
}

/** Does a step each time Drizzle takes this method. A getter, not a wrapper: an error while Drizzle builds the SQL has no frame of the tool in its stack. */
function whenTaken(prototype: Record<string, unknown>, name: string, step: (object: object) => void): void {
  const method = prototype[name];
  Object.defineProperty(prototype, name, {
    configurable: true,
    get(this: object) {
      quietly(() => step(this));
      return method;
    },
    set(value) {
      Object.defineProperty(this, name, { value, configurable: true, enumerable: true, writable: true });
    },
  });
}

const ROOM = 4;                                              // the frames that come between Drizzle's `then` and `execute`

/** A Drizzle query runs. Undefined: Drizzle runs it by itself, and `watchPrepared` sees it further in. */
export function run<T>(query: object, execute: () => T): T | undefined {
  if (kindOf(query) !== 'PgRaw') return undefined;
  // Nothing leads from raw SQL to its session, so it runs in here. An error keeps ten frames, and the app's own line can be the tenth.
  const { stackTraceLimit } = Error;
  const wider = stackTraceLimit + ROOM;
  quietly(() => {                                            // it throws in a process with --frozen-intrinsics
    if (stackTraceLimit > 0) Error.stackTraceLimit = wider;
  });
  try {
    return runAs(query, execute);
  } finally {
    if (Error.stackTraceLimit === wider) Error.stackTraceLimit = stackTraceLimit;
  }
}

function callOf(query: object): Call | undefined {
  const call = calls.get(query);
  return call && callNow(call);
}

function runAs<T>(query: object, fn: () => T): T {
  const call = quietly(() => callOf(query));
  return call ? runWithCall(call, 'drizzle', fn) : fn();
}

/** `await query`, `query.execute()` and `query.prepare()` all come here right after `_prepare`, or `prepare` for MySQL. */
function watchSession(session: Session): void {
  const prototype = Object.getPrototypeOf(session) as Session;
  if (watched.has(prototype) || !/^(?:NodePg|PgRemote|PostgresJs|MySql2|BetterSQLite)Session$/.test(kindOf(session))) return;
  watched.add(prototype);
  const { prepareQuery } = prototype, isMysql = kindOf(session) === 'MySql2Session', isSqlite = kindOf(session) === 'BetterSQLiteSession';
  // Raw SQL comes through here first, and `preparing` can be left over from a query that failed.
  if (isMysql) whenTaken(prototype as unknown as Record<string, unknown>, 'execute', () => { preparing = null; });
  prototype.prepareQuery = function (this: Session, ...args) {
    const next = args[3] ? preparing : null;
    let prepared: Prepared;
    if (isSqlite) preparesFor(() => (next ? callOf(next) : undefined));
    try {
      prepared = prepareQuery.apply(this, args);
    } finally {
      if (isSqlite) preparesFor(null);
    }
    quietly(() => {
      const query = preparing;
      preparing = null;
      const isBuilt = isMysql || args[3];                    // false: raw SQL, `preparing` is then left over from a query that failed
      if (query && isBuilt) watchPrepared(query, prepared);
    });
    return prepared;
  };
}

function watchPrepared(query: object, prepared: Prepared): void {
  const call = calls.get(query);
  if (!call) return;
  const { client, query: options, rawQuery, stmt, fields, customResultMapper: mapper } = prepared, isMysql = kindOf(query).startsWith('MySql');
  if (stmt) callFor(stmt, () => callOf(query));
  else if (isMysql) for (const sent of [options, rawQuery]) callForOptions(sent ?? {}, () => callOf(query));
  else prepared.client = 'unsafe' in client ? { unsafe: (...args) => runAs(query, () => client.unsafe(...args)) }
    : typeof client === 'function' ? (...args) => runAs(query, () => client(...args))
    : { query: (...args) => runAs(query, () => client.query(...args)) };
  const hasForms = isMysql || !!stmt;
  if (fields) {
    call.names = fields.map(({ path }) => path.at(-1)!);
    if (hasForms) call.forms = fields.map(({ field }) => formOf(field));
  }
  if (!mapper) return;
  const relational = query as RelationalQuery;
  if (isMysql) call.names = namesOf(mapper);
  else {
    const [row = {}] = [mapper([nothing], () => null)].flat();
    call.names = Object.keys(row as object);
  }
  if (hasForms) call.forms = call.names?.map((name) => formOf(relational.schema[relational.tableConfig.tsName]?.columns[name!] ?? {}));
  prepared.customResultMapper = (...args) => {
    const result = mapper(...args);
    quietly(() => {
      const { client: used } = relational.session, postgres = sourceOf(args[0]), source = postgres ?? placeOfRows(args[0]);
      const db = source?.db ?? dbOfSqlite(used) ?? ('unsafe' in used ? null : 'connectionParameters' in used ? dbOf(used) : dbOfPool(used));
      if (db) sendObjects(relational, result, db, source?.ownPath ?? hasOwnPath(args[0]), postgres?.tx ?? null);             // null: an object of the app that only has `query`
    });
    return result;
  };
}

/**
 * What a relational query for MySQL calls its columns. There Drizzle gives every value to the converter of its column, which can be the
 * app's own, but not a null. So the row holds nothing else, and an empty list at each place where Drizzle fails without one.
 */
function namesOf(mapper: Mapper): string[] | undefined {
  const lists = new Set<unknown>();
  for (;;) {
    let last: unknown;
    const row = new Proxy([], { get: (_target, index) => (lists.has(last = index) ? [] : null) });
    try {
      const [names = {}] = [mapper([row])].flat();
      return Object.keys(names as object);
    } catch {
      if (last === undefined || lists.has(last)) return undefined;
      lists.add(last);
    }
  }
}

/** SQLite has neither booleans nor dates, and MySQL no booleans: Drizzle makes them out of numbers. */
function formOf(column: object): ValueForm | undefined {
  switch (kindOf(column)) {
    case 'SQLiteBoolean': case 'MySqlBoolean': return 'flag';
    case 'SQLiteTimestamp': return (column as Column).mode === 'timestamp' ? 'seconds' : 'ms';
    default: return undefined;
  }
}

/** 'json': nobody can tell from the value of the app what the database holds. */
const typeOf = (column: Column): string => formOf(column) ?? (/^(?:SQLite(?:TextJson|BlobJson|BlobBuffer|BigInt|CustomColumn)|MySql(?:Json|Binary|VarBinary|CustomColumn))$/.test(kindOf(column)) ? 'json' : column.getSQLType());

// A row without values: whatever is read from it is the same again, and as a list it is empty. Drizzle turns it into the names alone.
const nothing: unknown = new Proxy([], { get: (_target, key) => (key === 'map' ? () => [] : nothing) });

/** `pg` sends the SQL of a relational query too, but there the rows inside a row are only JSON. */
function sendObjects(query: RelationalQuery, rows: unknown, db: string, ownPath: boolean, tx: string | null): void {
  const model = query.tableConfig.tsName;
  const kept = { left: 200, truncated: false };
  const result = plain(rows, model, sendModels(db, query), kept);
  send(withSecrets({ t: 'objects', via: 'drizzle', db, tx, model, action: (query.queryMode ?? query.mode) === 'first' ? 'findFirst' : 'findMany', args: {}, result,
    truncated: kept.truncated, error: null, ...originOf(callOf(query)!), at: tick(), ...(ownPath && { ownPath }) }));
}

// Per database what was sent last, and which schemas it holds just as they are.
const sent = new Map<string, { models: Models; of: WeakSet<object> }>();

/** An app can have several schemas for one database, and a new one after each edit: the newest table of a name counts. */
function sendModels(db: string, query: RelationalQuery): Models {
  const last = sent.get(db);
  if (last?.of.has(query.schema)) return last.models;
  const models = { ...last?.models, ...modelsOf(query) };
  if (last && isDeepStrictEqual(models, last.models)) last.of.add(query.schema);
  else {
    sent.set(db, { models, of: new WeakSet([query.schema]) });
    send({ t: 'models', db, models });
  }
  return models;
}

function modelsOf({ schema, tableNamesMap, dialect }: RelationalQuery): Models {
  return Object.fromEntries(Object.entries(schema).map(([name, table]) => [name, { schema: table.schema ?? null, table: table.dbName, fields: [
    ...Object.entries(table.columns).map(([name, column]) => ({ name, column: dialect.casing?.getColumnCasing(column) ?? column.name,
      kind: column.enum ? 'enum' as const : 'scalar' as const, type: typeOf(column), labels: null })),
    ...Object.entries(table.relations).flatMap(([name, { referencedTable }]) => {
      const type = tableNamesMap[`${referencedTable[Symbol.for('drizzle:Schema')] ?? 'public'}.${referencedTable[Symbol.for('drizzle:Name')]}`];
      return type ? [{ name, column: name, kind: 'object' as const, type, labels: null }] : [];
    }),
  ] }]));
}

/** A row or a list of rows as data. Undefined: not kept, there were too many. */
function plain(rows: unknown, model: string, models: Models, kept: { left: number; truncated: boolean }): unknown {
  if (!rows) return null;
  if (Array.isArray(rows)) {
    const list = [];
    for (const row of rows) {
      const data = plain(row, model, models, kept);
      if (!data) break;
      list.push(data);
    }
    return list;
  }
  if (!kept.left) return void (kept.truncated = true);
  kept.left--;
  const { fields } = models[model]!;
  return Object.fromEntries(Object.entries(rows).map(([name, value]) => {
    const field = fields.find((field) => field.name === name);
    return [name, field?.kind === 'object' ? plain(value, field.type, models, kept) : stored(value, field?.type, field?.column)];
  }));
}

function stored(value: unknown, type = '', column?: string): Stored {
  if (value === null) return null;
  if (/^interval/i.test(type)) return { omitted: true };     // it can be a text here
  if (/^json/i.test(type)) return leftOut(value, column);    // this one too
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > 2_000 ? leftOut(value, column) : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return String(value);
  if (types.isDate(value) && !Number.isNaN(value.getTime())) return value.toISOString();
  const { toFixed } = Object(value) as { toFixed?: unknown };       // a decimal number of some library
  return typeof toFixed === 'function' ? String(toFixed.call(value)) : leftOut(value, column);
}
