import { randomUUID } from 'node:crypto';
import type { SqlEvent, Stored } from '../shared/protocol.js';
import { leftOut, withSecrets } from '../shared/value.js';
import { current, originOf, takeCall, tick, type Call } from './context.js';
import { quietly } from './guard.js';
import { send } from './link.js';
import { statementsOf, txWord, type TxWord } from './pg.js';
import { callSites, framesOf } from './site.js';
import { placeOf, type Place } from './sqlite-reader.js';

/** What the app holds, and the object of the addon inside of it. All work of the library goes through the second one. */
export interface Database { readonly name: string; readonly memory: boolean; readonly open: boolean; readonly inTransaction: boolean; prepare(sql: string): Statement; close(): unknown }
interface Native { inTransaction: boolean }
export interface Options { verbose?: unknown; nativeBinding?: unknown }
interface Column { name: string; column: string | null; table: string | null; database: string | null }
export interface Statement { reader: boolean; readonly: boolean; columns(): Column[]; raw(): Statement; safeIntegers(): Statement; all(...params: unknown[]): unknown[][] }
type Method = (this: any, ...args: any[]) => any;
type Row = Record<string, unknown>;

interface Connection { native: Native; place: Place; tx: string | null;
  changed: number }                                          // how often the app has changed tables over it: a statement may then have other columns
type Mode = 'flat' | 'pluck' | 'expand' | 'raw';
type Given = Pick<SqlEvent, 'params' | 'names'>;
/** The columns of a result, and how to take their values out of a row that the app gets. */
interface Shape { mode: Mode; changed: number; names: Set<string>; count: number; columns: { name: string; table: string; index: number; from: SqlEvent['fields'][number]['from'] }[] }
interface Known { connection: Connection; text: string; word: TxWord | null; mode: Mode; bound: Given | null; shape?: Shape;
  names?: string[];                                          // of the parameters in the text
  isInsert?: boolean;
  callOf?: () => Call | undefined;                           // of Drizzle
  last?: { key: string; until: number; origin: Origin } }
type Origin = ReturnType<typeof originOf>;
/** Whose a query is. */
interface Asked { origin: Origin; via: SqlEvent['via']; call?: Call }
/** What came of a query. `rows`: taken out of what the app got. */
interface Outcome { rows?: Stored[][]; truncated?: boolean; rowCount: number | null; newId?: string; error?: unknown }
/** An iterator that the app has not finished yet. */
interface Reading { known: Known; asked: Asked; given: Given; rows: Stored[][]; count: number }

const MAX_ROWS = 200;
const MAX_TEXT = 2_000;
const MOMENT = 100;                                          // ms

const connections = new WeakMap<object, Connection>();       // by the app's object and by the addon's
const statements = new WeakMap<object, Known>();
const readings = new WeakMap<object, Reading>();
const watched = new WeakSet<object>();                       // prototypes
let preparing: Known['callOf'] | null = null;

/** A database was opened. `native`: the addon's object. */
export function watchSqlite(db: Database, native: Native, options: Options): void {
  if (current().owner === 'tool') return;
  watchNative(Object.getPrototypeOf(native));
  const connection: Connection = { native, place: placeOf(db, options), tx: null, changed: 0 };
  connections.set(db, connection);
  connections.set(native, connection);
}

/** The name of an open database, by the app's object. */
export const dbOfSqlite = (db: object): string | undefined => connections.get(db)?.place.db;

/**
 * Drizzle runs this statement for a query, and `callOf` knows its line: an awaited query runs when nothing of the app is on the stack.
 * Nothing is put around the statement, because its errors would show that.
 */
export function callFor(statement: object, callOf: () => Call | undefined): void {
  const known = statements.get(statement);
  if (known) known.callOf = callOf;
}

/** The same for one that is prepared from now on, in a method of the tool, in case that fails. Null: it is done. */
export function preparesFor(callOf: (() => Call | undefined) | null): void {
  preparing = callOf;
}

/** Puts a method in the place of the addon's. `make` gets that one. */
function replace(prototype: object, name: string, make: (own: Method) => Method): void {
  const { value, ...how } = Object.getOwnPropertyDescriptor(prototype, name)!, method = make(value);
  Object.defineProperty(method, 'name', { value: name, configurable: true });
  Object.defineProperty(prototype, name, { ...how, value: method });
}

function isNew(prototype: object): boolean {
  if (watched.has(prototype)) return false;
  watched.add(prototype);
  return true;
}

/** An error of the addon says where it was called. Without this, a line of the tool would stand there. One from a function of the app that SQL calls stays as it is. */
function cleanStack(error: unknown, method: Method): void {
  if (!(error instanceof Error) || typeof error.stack !== 'string' || Object.isFrozen(error)) return;
  if (!/^\s+at .*$/m.exec(error.stack)?.[0].match(/[\\/]preload[\\/]sqlite\.[jt]s\b/)) return;
  const { stackTraceLimit } = Error;
  if (preparing && stackTraceLimit > 0) quietly(() => { Error.stackTraceLimit = stackTraceLimit + 1; });                 // it throws in a process with --frozen-intrinsics
  Error.captureStackTrace(error, method);
  if (Error.stackTraceLimit !== stackTraceLimit) Error.stackTraceLimit = stackTraceLimit;
  if (preparing) error.stack = error.stack.replace(/\n\s+at .*[\\/]preload[\\/]drizzle\.[jt]s\b.*/, '');
}

/** Runs a method that has nothing to tell, for example without its object. */
function passOn(own: Method, self: unknown, args: unknown[], method: Method): unknown {
  try {
    return own.apply(self, args);
  } catch (error) {
    quietly(() => cleanStack(error, method));
    throw error;
  }
}

function watchNative(prototype: object): void {
  if (!isNew(prototype)) return;
  replace(prototype, 'prepare', (prepare) => function method(this, ...args) {
    const [text] = args, connection = current().owner !== 'tool' ? connections.get(this) : undefined;
    if (!connection) return passOn(prepare, this, args, method);
    let statement;
    try {
      statement = prepare.apply(this, args);
    } catch (error) {
      quietly(() => {
        cleanStack(error, method);
        if (typeof text === 'string') report({ connection, text }, ask(text), { params: [] }, connection.tx, { rowCount: null, error });
      });
      throw error;
    }
    quietly(() => {
      watchStatements(Object.getPrototypeOf(statement));
      statements.set(statement, { connection, text, word: wordOf(text), mode: 'flat', bound: null });
    });
    return statement;
  });
  replace(prototype, 'exec', (exec) => function method(this, ...args) {
    const [text] = args, connection = current().owner !== 'tool' ? connections.get(this) : undefined;
    if (!connection || typeof text !== 'string') return passOn(exec, this, args, method);
    let result;
    try {
      result = exec.apply(this, args);
    } catch (error) {
      quietly(() => {
        cleanStack(error, method);
        executed(connection, text, error);
      });
      throw error;
    }
    quietly(() => executed(connection, text));
    return result;
  });
  replace(prototype, 'close', (close) => function method(this, ...args) {
    try {
      return close.apply(this, args);
    } catch (error) {
      quietly(() => cleanStack(error, method));
      throw error;
    } finally {
      const connection = connections.get(this);
      if (connection) quietly(() => closed(connection, this as { open: boolean }));
    }
  });
}

function closed(connection: Connection, { open }: { open: boolean }): void {
  if (open) return;
  if (connection.tx) send({ t: 'tx', tx: connection.tx, state: 'rollback', savepoint: null, at: tick() });
  connection.tx = null;
  connection.place.closed();
}

function watchStatements(prototype: object): void {
  if (!isNew(prototype)) return;
  /** `outcomeOf`: from what the app gets. */
  const watch = (name: string, outcomeOf: (known: Known, statement: Statement, result: any) => Outcome): void =>
    replace(prototype, name, (own) => function method(this, ...args) {
      const known = statements.get(this);
      if (!known) return passOn(own, this, args, method);
      let result;
      try {
        result = own.apply(this, args);
      } catch (error) {
        quietly(() => {
          cleanStack(error, method);
          ran(known, args, { rowCount: null, error });
        });
        throw error;
      }
      quietly(() => ran(known, args, known.word ? { rowCount: null } : outcomeOf(known, this, result)));
      return result;
    });
  watch('run', (known, { readonly }, { changes, lastInsertRowid }) => (readonly ? { rowCount: null }
    : { rowCount: changes, ...(changes === 1 && Number.isSafeInteger(Number(lastInsertRowid)) && addsRows(known) && { newId: String(lastInsertRowid) }) }));
  watch('all', (known, statement, rows: unknown[]) => ({ ...taken(known, statement, rows), rowCount: rows.length }));
  // It stops at the first row. Whatever a statement writes is written by then, but how much that is, nobody says.
  watch('get', (known, statement, row) => ({ ...taken(known, statement, row === undefined ? [] : [row]), rowCount: row === undefined ? 0 : statement.readonly ? 1 : null }));

  replace(prototype, 'iterate', (iterate) => function method(this, ...args) {
    const known = statements.get(this);
    if (!known) return passOn(iterate, this, args, method);
    let iterator;
    try {
      iterator = iterate.apply(this, args);
    } catch (error) {
      quietly(() => {
        cleanStack(error, method);
        ran(known, args, { rowCount: null, error });
      });
      throw error;
    }
    quietly(() => {
      watchIterators(Object.getPrototypeOf(iterator));
      shapeOf(known, this);
      readings.set(iterator, { known, asked: ask(known.text, known), given: known.bound ?? givenIn(args, known), rows: [], count: 0 });
    });
    return iterator;
  });

  // These say how the next results look. An error changes nothing.
  const follow = (name: string, step: (known: Known, args: unknown[]) => void): void => replace(prototype, name, (own) => function method(this, ...args) {
    let result;
    try {
      result = own.apply(this, args);
    } catch (error) {
      quietly(() => cleanStack(error, method));
      throw error;
    }
    const known = statements.get(this);
    if (known) quietly(() => step(known, args));
    return result;
  });
  for (const mode of ['pluck', 'expand', 'raw'] as const) follow(mode, (known, [isOn = true]) => {
    if (isOn) known.mode = mode;
    else if (known.mode === mode) known.mode = 'flat';
  });
  follow('bind', (known, args) => { known.bound = givenIn(args, known); });
}

function watchIterators(prototype: object): void {
  if (!isNew(prototype)) return;
  for (const name of ['next', 'return']) replace(prototype, name, (own) => function method(this, ...args) {
    const reading = readings.get(this);
    if (!reading) return passOn(own, this, args, method);
    let result;
    try {
      result = own.apply(this, args);
    } catch (error) {
      quietly(() => {
        cleanStack(error, method);
        if (isBusy(error)) return;                           // it goes on
        readings.delete(this);
        finish({ ...reading, rows: [] }, { rowCount: null, error });
      });
      throw error;
    }
    quietly(() => {
      if (!result.done) {
        if (reading.count++ < MAX_ROWS) reading.rows.push(valuesIn(result.value, reading.known.shape!));
        return;
      }
      readings.delete(this);
      finish(reading, { rowCount: name === 'next' ? reading.count : null });
    });
    return result;
  });
}

const isBusy = (error: unknown): boolean => error instanceof TypeError && error.message.endsWith('is busy executing a query');

const finish = ({ known, asked, given, rows, count }: Reading, outcome: Outcome): void => ended(known, asked, given, { ...outcome, rows, truncated: count > MAX_ROWS });

function ran(known: Known, args: unknown[], outcome: Outcome): void {
  // What such a word did is told by its `tx` event.
  if (known.word && !outcome.error) return tell(settle(known.connection, [known.word], known.text, false).changes);
  ended(known, ask(known.text, known), known.bound ?? givenIn(args, known), outcome);
}

function ended(known: Known, asked: Asked, given: Given, outcome: Outcome): void {
  const { connection, text, word } = known, { tx, changes } = settle(connection, word ? [word] : [], text, outcome.error !== undefined);
  report(known, asked, given, tx, outcome);
  tell(changes);
  if (CHANGES_TABLES.test(text)) changedTables(connection, text);
}

/** `exec` tells nothing but that all of it went well. After an error, any of the statements before the bad one may have done its work. */
function executed(connection: Connection, text: string, error?: unknown): void {
  // The body of a trigger has statements of its own, and an `end`.
  const all = /\bcreate\s+(?:temp\w*\s+)?trigger\b/i.test(text) ? null : statementsOf(text), words = all?.map(wordOf) ?? [];
  const { tx, changes } = settle(connection, words.filter((word) => word !== null), text, error !== undefined);
  if (!words.length || words.some((word) => !word) || error) {
    const asked = ask(text), query = { connection, text };
    if (!error || (all?.length ?? 2) > 1) report(query, asked, { params: [] }, tx, { rowCount: null });
    if (error) report(query, asked, { params: [] }, tx, { rowCount: null, error });
  }
  tell(changes);
  if (CHANGES_TABLES.test(text)) changedTables(connection, text);
}

const CHANGES_TABLES = /\b(?:create|alter|drop|attach|detach)\b/i;

function changedTables(connection: Connection, text: string): void {
  connection.changed++;
  connection.place.changed(text);
}

type Change = Pick<Extract<Parameters<typeof send>[0], { t: 'tx' }>, 'tx' | 'state' | 'savepoint'>;

/** The names of savepoints are the same in any letters, and SQLite takes them in four kinds of quotes. */
function wordOf(text: string): TxWord | null {
  const word = txWord(text.replace(/`((?:[^`]|``)*)`|\[([^\]]*)\]|'((?:[^']|'')*)'/, (_all, one, two, three) => `"${one ?? two ?? three}"`));
  return word?.savepoint ? { ...word, savepoint: word.savepoint.toLowerCase() } : word;
}

/**
 * Follows the transaction of a connection. The words say what was asked for, `inTransaction` what came of it: SQLite also takes a transaction
 * back by itself after some errors. `tx`: the one that the statements ran in.
 */
function settle(connection: Connection, words: TxWord[], text: string, failed: boolean): { tx: string | null; changes: Change[] } {
  const isIn = connection.native.inTransaction, changes: Change[] = [];
  if (!connection.tx && !isIn && !words.length) return { tx: null, changes };
  let { tx } = connection, now = tx;
  for (const { state, savepoint } of failed ? [] : words) {
    if (state === 'begin' || state === 'savepoint') now ??= randomUUID();
    tx ??= now;
    if (state === 'begin' || !now) continue;
    changes.push({ tx: now, state, savepoint });
    if (state === 'commit' || state === 'rollback') now = null;
  }
  if (isIn) now ??= randomUUID();
  tx ??= now;
  if (!isIn && now) {                                        // `release` of a savepoint that began the transaction saves it
    const isSaved = !failed && /(?:^|;)\s*(?:commit|end|release)\b[^;]*;?\s*$/i.test(text);
    changes.push({ tx: now, state: isSaved ? 'commit' : 'rollback', savepoint: null });
    now = null;
  }
  connection.tx = now;
  return { tx, changes };
}

function tell(changes: Change[]): void {
  for (const change of changes) send({ t: 'tx', ...change, at: tick() });
}

/** Finding the line takes longer than SQLite takes for a row. In a loop, the answer of a moment ago still holds. */
function ask(text: string, known?: Known): Asked {
  const own = (known ? known.callOf : preparing)?.();
  if (own) return { origin: originOf(own, text), via: 'drizzle', call: own };
  const { requestId } = current();
  const sites = callSites(), now = performance.now(), { last } = known ?? {};
  let key = '';
  for (const site of sites) key += `${site.getPosition()} `;
  if (last && last.key === key && last.until > now) return { origin: { ...last.origin, requestId }, via: null };
  const origin = originOf(takeCall(framesOf(sites)), text);
  if (known) known.last = { key, until: now + MOMENT, origin };
  return { origin, via: null };
}

function report({ connection, text, shape }: Pick<Known, 'connection' | 'text' | 'shape'>, { origin, via, call }: Asked, given: Given, tx: string | null,
  { rows, truncated = false, rowCount, newId, error }: Outcome): void {
  connection.place.used();
  const { names = [], forms = [] } = shape && call?.names?.length === shape.count ? call : {};
  send(withSecrets({ t: 'sql', ...origin, at: tick(), via, db: connection.place.db, tx, dialect: 'sqlite', text, ...given,
    fields: !rows || !shape ? [] : shape.columns.map(({ name, index, from }) => ({ name, codeName: names[index] ?? null, tableId: 0, columnId: 0, ...(from && { from }), ...(forms[index] && { as: forms[index] }) })),
    rows: rows ?? [], truncated, rowCount, ...(newId !== undefined && { newId }), error: error ? failureOf(error) : null }));
}

function failureOf(error: unknown): NonNullable<SqlEvent['error']> {
  const { code, message } = Object(error) as { code?: unknown; message?: unknown };
  return { code: typeof code === 'string' ? code : null, message: String(message || code || error) };
}

/** Whether `lastInsertRowid` can be the number of a row that this statement added. */
function addsRows(known: Known): boolean {
  return known.isInsert ??= /^(?:\s|--.*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*(?:with\b[^]*?\)\s*)?(?:insert|replace)\b/i.test(known.text) && !/\bon\s+conflict\b/i.test(known.text);
}

// ---- Results

function taken(known: Known, statement: Statement, rows: unknown[]): Pick<Outcome, 'rows' | 'truncated'> {
  let shape = shapeOf(known, statement);
  // Somebody else can have changed the table since. SQLite notices when the statement runs.
  if (rows.length && !fits(rows[0], shape)) {
    known.shape = undefined;
    shape = shapeOf(known, statement);
  }
  return { rows: rows.slice(0, MAX_ROWS).map((row) => valuesIn(row, shape)), truncated: rows.length > MAX_ROWS };
}

function fits(row: unknown, { mode, names, count }: Shape): boolean {
  if (mode === 'raw') return (row as unknown[]).length === count;
  if (mode !== 'flat') return true;
  const own = Object.keys(row as Row);
  return own.length === names.size && own.every((name) => names.has(name));
}

function shapeOf(known: Known, statement: Statement): Shape {
  const { mode, connection: { changed }, shape } = known;
  if (shape?.mode === mode && shape.changed === changed) return shape;
  const all = statement.columns().map(({ name, column, table, database }, index) => ({ name, table: table ?? '$', index,
    // Without a column of that name, `rowid` is the number that every row has.
    from: table && column && database && column !== 'rowid' ? { schema: database, table, column } : undefined }));
  // An object has lost all but the last of the columns with one name.
  const last = new Map(all.map(({ name, table, index }) => [mode === 'expand' ? `${table}\n${name}` : name, index]));
  const columns = mode === 'raw' ? all : mode === 'pluck' ? all.slice(0, 1) : all.filter(({ index }) => new Set(last.values()).has(index));
  return known.shape = { mode, changed, names: new Set(all.map(({ name }) => name)), count: all.length, columns };
}

function valuesIn(row: unknown, { mode, columns }: Shape): Stored[] {
  switch (mode) {
    case 'pluck': return [stored(row)];
    case 'raw': return (row as unknown[]).map(stored);
    case 'expand': return columns.map(({ name, table }) => stored((row as Record<string, Row>)[table]![name]));
    default: return columns.map(({ name }) => stored((row as Row)[name]));
  }
}

function stored(value: unknown): Stored {
  switch (typeof value) {
    case 'string': return value.length > MAX_TEXT ? leftOut(value) : value;
    case 'number': return Number.isFinite(value) ? value : Number.isNaN(value) ? null : String(value);                // SQLite makes null of NaN
    case 'bigint': return String(value);
    default: return value === null || value === undefined ? null : leftOut(value);
  }
}

// ---- Parameters

const isNamed = (value: unknown): value is object => typeof value === 'object' && value !== null && !ArrayBuffer.isView(value);

/** The parameters in the order of their places: those without a name first, as the library binds them. */
function givenIn(args: unknown[], known: Known): Given {
  if (!args.length) return { params: [] };
  const named = args.find((arg) => isNamed(arg) && !Array.isArray(arg)) as object | undefined;
  const params = args.flatMap((arg) => (Array.isArray(arg) ? arg.map(stored) : isNamed(arg) ? [] : stored(arg)));
  if (!named) return { params };
  known.names ??= [...new Set([...known.text.matchAll(/[:@$]([\p{L}_][\p{L}\p{N}_$]*)|\?(\d+)/gu)].map(([, name, number]) => name ?? number!))];
  const names: string[] = params.map(() => '');
  for (const name of known.names) {
    const property = Object.getOwnPropertyDescriptor(named, name);
    if (!property) continue;
    names.push(name);
    params.push('value' in property ? stored(property.value) : { omitted: true });       // nobody calls a getter of the app twice
  }
  return { params, names };
}
