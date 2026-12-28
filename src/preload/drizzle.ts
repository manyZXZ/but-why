import { isDeepStrictEqual, types } from 'node:util';
import type { Models, Stored, ValueForm } from '../shared/protocol.js';
import { current, isOpen, originOf, runWithCall, takeCall, tick, type Call } from './context.js';
import { quietly } from './guard.js';
import { send } from './link.js';
import { callFor, placeOfRows } from './mysql.js';
import { dbOf, dbOfPool, hasOwnPath } from './pg.js';

// What this file reads from Drizzle's objects. Drizzle's own types leave most of it out.
interface Column { name: string; enum?: unknown; getSQLType(): string }
interface Table { schema: string | undefined; dbName: string; columns: Record<string, Column>;
  relations: Record<string, { referencedTable: Record<symbol, string | undefined> }> }
type Send = (...args: unknown[]) => unknown;
type Client = Send | { query: Send } | ({ query: Send } & Parameters<typeof dbOf>[0]);           // a function: for `pg-proxy`
interface Session { client: Client; prepareQuery(...args: unknown[]): Prepared }
interface Prepared { client: Client; query?: object; rawQuery?: object; fields?: { path: string[]; field: object }[]; customResultMapper?: Mapper }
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
    if (!/^(?:Pg|MySql)/.test(kind)) return;                 // for another database
    calls.set(query, takeCall());
    const prototype = Object.getPrototypeOf(query), name = kind.startsWith('Pg') ? '_prepare' : 'prepare';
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

/**
 * The line is where the query was created. The request is the one that runs it: a query at module level serves many.
 * A job outside of any request may run it for the one that created it, but only while that one still waits.
 */
function callOf(query: object): Call | undefined {
  const call = calls.get(query);
  if (!call) return undefined;
  const { requestId } = call;
  return { ...call, requestId: current().requestId ?? (requestId && isOpen(requestId) ? requestId : null) };
}

function runAs<T>(query: object, fn: () => T): T {
  const call = quietly(() => callOf(query));
  return call ? runWithCall(call, 'drizzle', fn) : fn();
}

/** `await query`, `query.execute()` and `query.prepare()` all come here right after `_prepare`, or `prepare` for MySQL. */
function watchSession(session: Session): void {
  const prototype = Object.getPrototypeOf(session) as Session;
  if (watched.has(prototype) || !/^(?:NodePg|PgRemote|MySql2)Session$/.test(kindOf(session))) return;
  watched.add(prototype);
  const { prepareQuery } = prototype, isMysql = kindOf(session) === 'MySql2Session';
  // Raw SQL comes through here first, and `preparing` can be left over from a query that failed.
  if (isMysql) whenTaken(prototype as unknown as Record<string, unknown>, 'execute', () => { preparing = null; });
  prototype.prepareQuery = function (this: Session, ...args) {
    const prepared = prepareQuery.apply(this, args);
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
  const { client, query: options, rawQuery, fields, customResultMapper: mapper } = prepared;
  const isMysql = kindOf(query).startsWith('MySql');
  if (isMysql) for (const sent of [options, rawQuery]) callFor(sent ?? {}, () => callOf(query));
  else prepared.client = typeof client === 'function' ? (...args) => runAs(query, () => client(...args))
    : { query: (...args) => runAs(query, () => client.query(...args)) };
  if (fields) {
    call.names = fields.map(({ path }) => path.at(-1)!);
    if (isMysql) call.forms = fields.map(({ field }) => formOf(field));
  }
  if (!mapper) return;
  const relational = query as RelationalQuery;
  if (isMysql) {
    call.names = namesOf(mapper);
    call.forms = call.names?.map((name) => formOf(relational.schema[relational.tableConfig.tsName]?.columns[name!] ?? {}));
  } else {
    const [row = {}] = [mapper([nothing], () => null)].flat();
    call.names = Object.keys(row as object);
  }
  prepared.customResultMapper = (...args) => {
    const result = mapper(...args);
    quietly(() => sendObjects(relational, result, hasOwnPath(args[0]), placeOfRows(args[0])));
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

/** MySQL has no booleans, and Drizzle makes them out of numbers. */
const formOf = (column: object): ValueForm | undefined => (kindOf(column) === 'MySqlBoolean' ? 'flag' : undefined);

/** 'json': nobody can tell from the value of the app what the database holds. */
const typeOf = (column: Column): string => formOf(column) ?? (/^MySql(?:Json|Binary|VarBinary|CustomColumn)$/.test(kindOf(column)) ? 'json' : column.getSQLType());

// A row without values: whatever is read from it is the same again, and as a list it is empty. Drizzle turns it into the names alone.
const nothing: unknown = new Proxy([], { get: (_target, key) => (key === 'map' ? () => [] : nothing) });

/** `pg` sends the SQL of a relational query too, but there the rows inside a row are only JSON. */
function sendObjects(query: RelationalQuery, rows: unknown, isOwnPath: boolean, place?: ReturnType<typeof placeOfRows>): void {
  const { client } = query.session;
  const db = place?.db ?? ('connectionParameters' in client ? dbOf(client) : dbOfPool(client)), ownPath = place?.ownPath ?? isOwnPath;
  if (!db) return;                                           // not of `pg`, but an object of the app that only has `query`
  const model = query.tableConfig.tsName;
  const kept = { left: 200, truncated: false };
  const result = plain(rows, model, sendModels(db, query), kept);
  send({ t: 'objects', via: 'drizzle', db, tx: null, model, action: (query.queryMode ?? query.mode) === 'first' ? 'findFirst' : 'findMany', args: {}, result,
    truncated: kept.truncated, error: null, ...originOf(callOf(query)!), at: tick(), ...(ownPath && { ownPath }) });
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
    return [name, field?.kind === 'object' ? plain(value, field.type, models, kept) : stored(value, field?.type)];
  }));
}

function stored(value: unknown, type = ''): Stored {
  if (value === null) return null;
  if (/^(?:interval|json)/i.test(type)) return { omitted: true };   // both can be a text here
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > 2_000 ? { omitted: true } : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return String(value);
  if (types.isDate(value) && !Number.isNaN(value.getTime())) return value.toISOString();
  const { toFixed } = Object(value) as { toFixed?: unknown };       // a decimal number of some library
  return typeof toFixed === 'function' ? String(toFixed.call(value)) : { omitted: true };
}
