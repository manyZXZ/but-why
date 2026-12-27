import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { isDate } from 'node:util/types';
import type { AppEvent, Models } from '../shared/protocol.js';
import { current, runWithCall, tick, type Call } from './context.js';
import { quietly } from './guard.js';
import { send } from './link.js';
import { claimQueries, txWord, type Claim } from './pg.js';
import { CHANGED, prismaReached, readWithPrisma } from './reader.js';
import { framesOf, mapFrame, projectRoot, siteFromFrames, type Frame } from './site.js';

// What the tool uses of Prisma's own objects. None of it has public types; it is the same in 5, 6 and 7 where nothing is said.
interface Field { name: string; dbName?: string | null; kind: string; type: string }
interface Model { dbName: string | null; schema?: string | null; fields: Field[] }              // 5 has no schema
interface Enum { values: { name: string; dbName: string | null }[] }
interface DataModel { models: Record<string, Model>; enums: Record<string, Enum> }               // `enums` is empty in 7
interface EngineConfig {
  adapter?: { adapterName?: string; config?: object; options?: { schema?: string } };
  inlineSchema?: string;
  inlineDatasources?: Record<string, { url: { value?: string | null; fromEnvVar?: string | null } }>;       // not in 7
  overrideDatasources?: Record<string, { url?: string }>;
  env?: Record<string, string>;
}
interface Engine {
  transaction(action: 'start' | 'commit' | 'rollback', headers: unknown, info: { id: string; newTxId?: string }): Promise<{ id: string }>;
}
interface Client {
  _originalClient: Client;
  _clientVersion: string;
  _activeProvider: string;
  _runtimeDataModel: DataModel;
  _engine: Engine;
  _engineConfig: EngineConfig;
  _request(operation: Operation): Promise<unknown>;
  _createPrismaPromise(execute: Function): unknown;                                               // it runs when somebody waits for it
  [scope]?: { scopeState: { stack: unknown[] } };                                                 // only inside a transaction of 7
}
interface Operation {
  model?: string;
  action: string;
  args?: unknown;
  dataPath?: string[];
  transaction?: { kind: 'itx'; id: string } | { kind: 'batch'; index: number; lock: object };
}
type Execute = (this: Client, operation: Operation) => Promise<unknown>;
type Finish = (outcome: { result: unknown } | { error: unknown }) => void;

const scope = Symbol.for('prisma.client.transaction.scope_context');

// ---- Where a query was created

let born: { requestId: string | null; frames: Frame[] } | null = null;       // of the query that is being sent right now

/** The variables that held the address of a database when a client was made. Nothing of it leaves this process. */
type Made = Record<string, string>;
let made: Made | undefined;                               // of the client that sends a query right now
const askMade = (): void => {};

/** A client of Prisma 5 or 6 is being made. Its function for new queries hands over what this returns, each time. */
export const prismaMade = (): Made | undefined => quietly(() =>
  Object.fromEntries(Object.entries(process.env).filter(([, value]) => /^(postgres(ql)?|prisma(\+postgres)?):/.test(value!))) as Made);

/** A Prisma query was created in the code. The returned function gives that line back when it runs. */
export function prismaBorn(execute: Function, note?: Made): Function {
  if (execute === askMade) {
    made = note;
    return execute;
  }
  const birth = quietly(() => ({ requestId: current().requestId, frames: framesOf() }));
  if (!birth) return execute;
  return (...args: unknown[]): unknown => {
    const outer = born;
    born = birth;
    try {
      return execute(...args);
    } finally {
      born = outer;
    }
  };
}

const seen = new WeakSet<object>();

/** Undefined: Prisma goes its own way. */
export function watchPrisma(client: object, params: object): Promise<unknown> | undefined {
  const call = quietly(() => callOf(client as Client, params));
  return call && runWithCall(call, 'prisma', () => (client as Client)._request(params as Operation));
}

function callOf(client: Client, params: object): Call | undefined {
  if (seen.has(params) || current().owner === 'tool') return undefined;
  seen.add(params);
  client._originalClient._createPrismaPromise(askMade);      // not the client of a transaction: that one is made when the transaction begins
  const db = nameOf(client._originalClient);
  if (!db) return undefined;
  const { requestId, frames } = born ?? { requestId: null, frames: framesOf() };
  // A query that was created outside a request belongs to the request that awaits it.
  return { requestId: current().requestId ?? requestId, site: siteFromFrames(frames, projectRoot, true), db };
}

// ---- Clients

const names = new WeakMap<Client, string | null>();       // the `db` of a client; null: it cannot be watched
const told = new Set<string>();
const wrapped = new WeakSet<object>();

function nameOf(client: Client): string | null {
  const name = names.get(client);
  return name === undefined ? introduce(client) : name;
}

function introduce(client: Client): string | null {
  const { adapter } = client._engineConfig;
  let owner = Object.getPrototypeOf(client);
  while (owner && !Object.hasOwn(owner, '_executeRequest')) owner = Object.getPrototypeOf(owner);
  // The adapter of 5.22 keeps no config, so the tool could not open a connection of its own.
  const known = client._activeProvider === 'postgresql' && (!adapter || (adapter.adapterName === '@prisma/adapter-pg' && !!adapter.config))
    && !!owner && typeof client._engine.transaction === 'function';
  const db = known ? `prisma:${randomUUID()}` : null;
  names.set(client, db);
  hasAdapter ||= !!adapter;

  const watching = { t: 'watching', name: `Prisma ${client._clientVersion}`, known } as const;
  if (!told.has(JSON.stringify(watching))) send(watching);
  told.add(JSON.stringify(watching));
  if (!db) return null;

  if (!wrapped.has(owner)) {
    wrapped.add(owner);
    const execute = owner._executeRequest as Execute;
    owner._executeRequest = function (this: Client, operation: Operation) {
      return observe(this, operation, () => execute.call(this, operation));
    };
  }
  watchTransactions(client._engine);
  send({ t: 'models', db, models: modelsOf(client) });
  readWithPrisma(db, client, addressOf(client._engineConfig), reasonOf);
  return db;
}

function modelsOf({ _runtimeDataModel: { models, enums }, _engineConfig: config }: Client): Models {
  const blocks = blocksOf(config.inlineSchema ?? '');
  const usual = config.adapter ? config.adapter.options?.schema ?? 'public' : schemaOfConnection(config);
  const labelsOf = (type: string): Record<string, string> => Object.fromEntries(enums[type]
    ? enums[type].values.map(({ name, dbName }) => [name, dbName ?? name])
    : [...(blocks.get(type) ?? '').matchAll(/^[ \t]*(\w+)(?:[^\n]*@map\(\s*(?:name\s*:\s*)?("(?:[^"\\]|\\.)*"))?/gm)]
      .map(([, name, label]) => [name, label ? JSON.parse(label) : name]));
  return Object.fromEntries(Object.entries(models).map(([name, { dbName, schema, fields }]) => {
    const own = /@@schema\(\s*(?:map\s*:\s*)?("(?:[^"\\]|\\.)*")/.exec(blocks.get(name) ?? '')?.[1];
    return [name, {
      schema: schema ?? (own ? JSON.parse(own) : usual),
      table: dbName ?? name,
      fields: fields.flatMap(({ name: field, dbName: column, kind, type }) => (kind === 'scalar' || kind === 'enum' || kind === 'object'
        ? [{ name: field, column: column ?? field, kind, type, labels: kind === 'enum' ? labelsOf(type) : null }] : [])),
    }];
  }));
}

/** The text between the braces of every model and enum in a Prisma schema, without comments. */
function blocksOf(schema: string): Map<string, string> {
  const text = schema.replace(/("(?:[^"\\\n]|\\.)*")|\/\/.*|\/\*[\s\S]*?\*\//g, '$1');
  const blocks = text.matchAll(/^\s*(?:model|view|enum)\s+(\w+)\s*\{((?:"(?:[^"\\\n]|\\.)*"|[^"}])*)\}/gm);
  return new Map([...blocks].map(([, name, body]) => [name!, body!]));
}

/** Where a client of Prisma 5 or 6 goes. The variable is read now: an app with one client for each tenant sets it anew for the next one. */
function addressOf({ inlineDatasources = {}, overrideDatasources = {}, env }: EngineConfig): [source: string, address: string] {
  const [name = '', source] = Object.entries(inlineDatasources)[0] ?? [];
  const written = overrideDatasources[name]?.url ?? source?.url.value, variable = source?.url.fromEnvVar ?? '';
  const address = written ?? { ...env, ...process.env }[variable] ?? '';
  // The engine read the variable at some time after the client was made. `env`: from a file that Prisma itself read when it was made.
  const changed = !written && made && (made[variable] ?? env?.[variable] ?? '') !== address;
  return [name, changed ? CHANGED : address];
}

/** Prisma 5 and 6 do not follow the `search_path` of the database, only this parameter of the address. */
function schemaOfConnection(config: EngineConfig): string {
  const [, address] = addressOf(config);
  return (URL.canParse(address) && new URL(address).searchParams.get('schema')) || 'public';
}

// ---- Transactions

type State = Extract<AppEvent, { t: 'tx' }>['state'];
/** marks: one for each inner transaction that is open, with what `aborted` was at its start. */
interface Transaction { tx: string; used: boolean; aborted: boolean; marks: boolean[] }

const transactions = new Map<string, Transaction>();
const batches = new WeakMap<object, { tx: string; open: number; failed: boolean }>();

const tell = (tx: string, state: State, savepoint: string | null = null): void => send({ t: 'tx', tx, state, savepoint, at: tick() });

/** Prisma's codes for an answer of Postgres. All others come from Prisma itself, and the transaction lives on. */
const refusals = new Set(['P2000', 'P2002', 'P2003', 'P2004', 'P2007', 'P2010', 'P2011', 'P2020', 'P2021', 'P2022', 'P2034', 'P2039']);

/** Whether Postgres refused a statement. In a transaction, everything before it is lost then, also when Prisma's `commit` succeeds later. */
function refused(error: unknown): boolean {
  const { code, message = '' } = (error ?? {}) as { code?: string; message?: string };
  return code ? refusals.has(code) && !message.includes('Code: `N/A`') : message.includes('PostgresError');
}

function watchTransactions(engine: Engine): void {
  const { transaction } = engine;
  engine.transaction = function (this: Engine, ...args: Parameters<Engine['transaction']>) {
    const [action, , info] = args;
    return transaction.apply(this, args).then((result) => {
      quietly(() => (action === 'start' ? started(result.id, info.newTxId) : ended(nameIn(info.id), action, true)));
      return result;
    }, (error: unknown) => {
      if (action !== 'start') quietly(() => ended(nameIn(info.id), action, false));
      throw error;
    });
  };
}

/** The `tx` of an interactive transaction. */
const nameIn = (id: string): string => `prisma:${id}`;

function started(id: string, outer?: string): void {
  if (!outer) return void open(nameIn(id));
  const around = transactions.get(nameIn(outer));
  if (around) mark(around);            // if it is not known yet, its first operation tells how deep it is
}

function open(tx: string): Transaction {
  const transaction = { tx, used: false, aborted: false, marks: [] };
  transactions.set(tx, transaction);
  return transaction;
}

/** An inner transaction of 7 carries the id of the outer one. It is named by its depth. */
function mark(transaction: Transaction): void {
  transaction.used = true;
  transaction.marks.push(transaction.aborted);
  tell(transaction.tx, 'savepoint', `sp${transaction.marks.length}`);
}

/** Prisma leaves an inner transaction also when its commit fails. The rollback that comes next goes to the one around it. */
function ended(tx: string, action: 'commit' | 'rollback', succeeded: boolean): void {
  const transaction = transactions.get(tx);
  if (!transaction) return;
  const before = transaction.marks.pop();
  if (before === undefined || (action === 'rollback' && !succeeded)) {
    close(transaction, succeeded && action === 'commit' && !transaction.aborted ? 'commit' : 'rollback');
  } else if (action === 'rollback') {
    transaction.aborted = before;
    tell(tx, 'rollback-to', `sp${transaction.marks.length + 1}`);
  }
}

function close({ tx, used }: Transaction, state: 'commit' | 'rollback'): void {
  // Work that comes too late finds it closed already.
  if (transactions.delete(tx) && used) tell(tx, state);       // 7 also runs `$transaction([...])` this way, and its parts do not carry this id
}

/** The transaction that this client stands for. */
function transactionOf(client: Client, tx: string): Transaction {
  let transaction = transactions.get(tx);
  if (!transaction) {
    // It began before the tool knew this client, and so did the inner ones that are open by now.
    transaction = open(tx);
    const depth = client[scope]?.scopeState.stack.length ?? 1;
    while (transaction.marks.length < depth - 1) mark(transaction);
  }
  return transaction;
}

/** All parts of one `$transaction([...])` share this object, and all have come in before the first one runs. */
function batchOf(lock: object): { tx: string; open: number; failed: boolean } {
  let batch = batches.get(lock);
  if (!batch) batches.set(lock, batch = { tx: randomUUID(), open: 0, failed: false });
  return batch;
}

// ---- Operations

/** Between this function and `_request` lie the app's extensions. Here is what goes to the database and what comes back. */
function observe(client: Client, operation: Operation, run: () => Promise<unknown>): Promise<unknown> {
  const finish = quietly(() => begin(client, operation));
  if (!finish) return run();
  return run().then((result) => {
    quietly(() => finish({ result }));
    return result;
  }, (error: unknown) => {
    quietly(() => finish({ error }));
    throw error;
  });
}

function begin(client: Client, operation: Operation): Finish | undefined {
  const { call, owner } = current();
  const db = names.get(client._originalClient);
  if (!db || !call || owner !== 'prisma') return undefined;

  const { transaction, action } = operation;
  const inside = transaction?.kind === 'itx' ? transactionOf(client, nameIn(transaction.id)) : null;
  const batch = transaction?.kind === 'batch' ? batchOf(transaction.lock) : null;
  if (batch) batch.open++;

  const sql = operation.model ? null : sqlOf(operation);
  // Through an adapter, raw SQL is seen in `pg`, with its tables. There it is found again by what is kept here.
  const raw = sql && client._engineConfig.adapter ? { ...sql, call, db } : null;
  if (raw) waiting.add(raw);

  const { models } = client._runtimeDataModel;
  const asked = rowsOf(models, operation);
  const args = plain(asked.args, asked.model, models, 'arguments');

  return (outcome) => {
    const failed = 'error' in outcome;
    const error = (failed ? outcome.error : null) as { code?: string; message?: string; batchRequestIdx?: number } | null;
    // In 5 and 6 all parts of a batch are given the error of one of them.
    const at = error?.batchRequestIdx;
    const own = failed && (transaction?.kind !== 'batch' || at === undefined || at === transaction.index);
    if (!failed && !isEmpty(outcome.result)) prismaReached(db);
    if (raw) waiting.delete(raw);
    else {
      const result = plain('result' in outcome ? outcome.result : null, asked.model, models, 'row');
      send({ t: 'objects', via: 'prisma', db, tx: (inside ?? batch)?.tx ?? null, model: asked.model, action,
        args: args.data ?? {}, result: result.data ?? null, truncated: args.cut || result.cut,
        error: own ? { code: error?.code ?? null, message: reasonOf(error) } : null,
        requestId: call.requestId, site: call.site, at: tick() });
    }
    if (inside && error?.code === 'P2028') close(inside, 'rollback');            // it was closed before, after its timeout for example
    else if (inside && failed) inside.aborted ||= refused(error);
    else if (inside) {
      inside.used = true;
      const { state, savepoint = null } = (sql && txWord(sql.text)) ?? {};
      if (state === 'rollback-to') inside.aborted = false;
      if (state === 'savepoint' || state === 'rollback-to') tell(inside.tx, state, savepoint);
    }
    if (batch) {
      batch.failed ||= failed;
      if (--batch.open === 0) tell(batch.tx, batch.failed ? 'rollback' : 'commit');
    }
  };
}

/** Prisma gives these also without asking the database, for `take: 0` or `createMany` of nothing. */
const isEmpty = (result: unknown): boolean => !result || (Array.isArray(result) ? !result.length : (result as { count?: unknown }).count === 0);

/** `order.findUnique(...).user()` returns a user: the model of the rows, and what was asked of it. */
function rowsOf(models: DataModel['models'], { model = '', args, dataPath = [] }: Operation): { model: string | null; args: unknown } {
  let rows = model;
  let asked = args as { select?: Record<string, unknown>; where?: unknown } | true | undefined;
  for (let i = 1; i < dataPath.length; i += 2) {
    const name = dataPath[i]!;
    rows = models[rows]?.fields.find((field) => field.name === name)?.type ?? '';
    asked = (asked === true ? undefined : asked?.select?.[name]) as typeof asked;
  }
  if (!dataPath.length) return { model: rows || null, args };
  const { where, ...rest } = typeof asked === 'object' ? asked : {};      // it filters the relation, it does not name a row
  return { model: rows || null, args: rest };
}

const most = 200;
const longest = 2000;
const omitted = { omitted: true } as const;

/** What Prisma prints before the reason: the app's code up to the call, or an empty line, or the call with all its values. */
const beforeReason = /^\s*Invalid `.*` invocation(?: in\n.*|:)\n\n(?:(?:.*\n)*?→ .*\(\n|\n|[^]*\n\n)/;

/** Why a call failed, on one line. It is shown and given to an AI, so it must not repeat the values of the call or of the row. */
export function reasonOf(error: { message?: string; code?: string } | null): string {
  const text = stripVTControlCharacters(String(error?.message ?? error)).replace(beforeReason, '');
  // 5 and 6 print some errors as Rust does, with the row in `detail`.
  const inRust = /^ConnectorError\(.*?(?: message: |\bConversionError\()"((?:[^"\\]|\\.)*)"/m.exec(text)?.[1];
  const reason = inRust?.replace(/\\(.)/g, (_, letter: string) => ('nrt'.includes(letter) ? ' ' : letter)) ?? text
    .replace(/ Available options are (?:marked|listed) [^.]*\./, '')          // the marks are in the call
    .replace(/\nDETAIL: [^]*?(?=\nHINT: |`$)/, '')
    .replace(/(Code: `23502`[^(]*|\)=)\([^]*\)/, '$1(…)');                     // of a missing value and a taken key, 5 and 6 give only the detail
  return reason.replace(/\s+/g, ' ').trim().slice(0, longest) || (error?.code ?? 'unknown error');
}

/** What the keys of an object are: the fields of a row, fields in an argument, or arguments such as `where` and `data`. */
type Keys = 'row' | 'fields' | 'arguments';

/** Whether this argument holds arguments again, and not fields. */
function holdsArguments(key: string, value: unknown): boolean {
  if (key !== 'update') return ['connectOrCreate', 'createMany', 'updateMany', 'upsert'].includes(key);
  const one: unknown = Array.isArray(value) ? value[0] : value;
  return typeof one === 'object' && one !== null && 'where' in one && 'data' in one;
}

/** A copy that can be sent: at most 200 objects, and without long texts, binary data, JSON and lists in columns. */
function plain(top: unknown, topModel: string | null, models: DataModel['models'], topKeys: Keys): { data: unknown; cut: boolean } {
  let room = most;
  let cut = false;
  const copy = (value: unknown, model: string | null, keys: Keys): unknown => {
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
    if (typeof value === 'string') return value.length > longest ? omitted : value;
    if (typeof value === 'bigint') return String(value);
    if (typeof value !== 'object') return undefined;
    if (isDate(value)) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    if (ArrayBuffer.isView(value)) return omitted;
    if (Array.isArray(value)) {
      if (value.length > most && (value[0] === null || typeof value[0] !== 'object')) return omitted;      // `in: [ids]`, no rows
      const list: unknown[] = [];
      for (const item of value) {
        if (room <= 0) {
          cut = true;
          break;
        }
        list.push(copy(item, model, keys));
      }
      return list;
    }
    if ('toFixed' in value && typeof value.toFixed === 'function') return value.toFixed();       // Decimal
    if (room-- <= 0) {
      cut = true;
      return undefined;
    }
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const field = model === null || keys === 'arguments' ? undefined : models[model]?.fields.find(({ name }) => name === key);
      if (field?.kind === 'object') result[key] = copy(item, field.type, keys === 'row' ? 'row' : 'arguments');
      else if (field && (Array.isArray(item) || (field.type === 'Json' && item !== null && typeof item !== 'boolean'))) result[key] = omitted;
      else if (field) result[key] = copy(item, null, keys);
      else result[key] = copy(item, model, keys === 'arguments' && !holdsArguments(key, item) ? 'fields' : keys);
    }
    return result;
  };
  return { data: copy(top, topModel, topKeys), cut };
}

// ---- Raw SQL through @prisma/adapter-pg

interface Raw extends Claim { text: string; values: unknown[] }

const waiting = new Set<Raw>();
let hasAdapter = false;                                      // whether a client with an adapter is known

/** The arguments of `$queryRawUnsafe` are a list. The others give one object; only that of `$queryRawTyped` has no `text`. */
function sqlOf({ args }: Operation): { text: string; values: unknown[] } {
  if (Array.isArray(args)) return { text: String(args[0]), values: args.slice(1) };
  const { text, sql, values = [] } = (args ?? {}) as { text?: string; sql?: string; values?: unknown[] };
  return { text: text ?? sql ?? '', values };
}

/** A parameter the way adapter-pg writes it. */
function written(value: unknown): string {
  if (isDate(value)) return Number.isNaN(value.getTime()) ? 'null' : value.toISOString().slice(0, 23).replace('T', ' ').replace('.000', '');
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64');
  if (Array.isArray(value)) return `[${value.map(written)}]`;
  const isPlain = typeof value === 'object' && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value));
  return isPlain ? JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? String(item) : item)) : String(value ?? null);
}

const inAdapter = (file: string): boolean => /[\\/]@prisma[\\/]adapter-pg[\\/]/.test(file);
/** Next.js packs the adapter into files of its own, and only their source maps tell. */
const fromAdapter = (frame: Frame): boolean => inAdapter(frame.file) || (hasAdapter && inAdapter(mapFrame(frame).file));

// Prisma sends the transactions of one moment, and the reads it can join, in the context of the first query. So the stack says
// whether a query is Prisma's, and text and parameters say which raw call it belongs to. The context only decides between equal ones.
claimQueries((text, values, frames) => {
  if (!frames.some(fromAdapter)) return null;
  const { call } = current();
  const fits = (raw: Raw): boolean => raw.values.length === values.length && raw.values.every((value, i) => written(value) === written(values[i]));
  const rank = (raw: Raw): number => (fits(raw) ? 2 : 0) + (raw.call === call ? 1 : 0);
  const same = [...waiting].filter((raw) => text === raw.text || text.startsWith(`${raw.text} /*`));
  const [found] = same.sort((a, b) => rank(b) - rank(a));
  if (!found) return 'hidden';
  waiting.delete(found);
  return { call: found.call, db: found.db };
});
