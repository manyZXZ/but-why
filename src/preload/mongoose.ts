import type { DocsEvent, DocValue, DocWrite } from '../shared/docs.js';
import { budget, bufferOf, documentAt, valueOf } from './bson.js';
import { originOf, tick, type Call } from './context.js';
import { send } from './link.js';
import { callNow, enterCall, inRequest } from './mongo-call.js';
import { nameOfDatabase, type Client } from './mongo-reader.js';

// ---- What this file uses of Mongoose.
interface Connection { name?: string; client?: Client }
interface Model { db: Connection; collection: { name: string }; base: { mongo: { BSON: { serialize(value: object): Uint8Array } } } }
interface Document { constructor: Model; $isNew?: boolean; _id?: unknown; $toObject(options: object): Record<string, unknown>; directModifiedPaths(): string[] }
interface Query { model: Model; op?: string; _conditions?: object; _update?: object; options?: { upsert?: boolean } }

const made = new WeakMap<object, Call>();                    // by query, aggregate or document
const waits = new WeakMap<object, Call>();                   // by the arguments of a call that waits for the connection
const REFUSALS = new Set(['ValidationError', 'CastError', 'StrictModeError']);
const UPDATES = /^(?:update|replace|findOneAnd(?:Update|Replace))/;

/** A query, an aggregate or a save begins in the code. */
export function madeNow(object: object): void {
  made.set(object, callNow());
}

export const callOf = (object: object | undefined): Call => (object && made.get(object)) ?? callNow();

/** Mongoose now does what this object stands for. */
export function runsNow(object: object | undefined): void {
  enterCall(inRequest(callOf(object)));
}

/** An operation waits until Mongoose is connected. Then Mongoose starts it from its connection, where nobody knows whose it was. */
export function waitsNow(args: object | undefined): void {
  if (args) waits.set(args, callNow());
}

export function goesOn(args: object | undefined): void {
  enterCall((args && waits.get(args)) ?? callNow());
}

/** Mongoose does not send this document, because it does not fit its schema. */
export function documentRefused(document: Document, error: unknown): void {
  if (nameIn(error) !== 'ValidationError') return;
  const { constructor: model } = document, isNew = document.$isNew !== false, id = told(model, () => ({ _id: plainOf(document)._id })), row = docIn(id)._id ?? null;
  const change = told(model, () => {
    const plain = plainOf(document), wrong = notCast(error);
    return isNew ? { ...plain, ...wrong } : { $set: { ...Object.fromEntries(document.directModifiedPaths().map((path) => [path, valueAt(plain, path)])), ...wrong } };
  });
  refused(model, error, callOf(document), { does: isNew ? 'insert' : 'update', row, rowIsNew: isNew, filter: isNew ? null : id, change, many: false, upsert: false });
}

/** The values of another type than the schema wants: the document does not hold them. */
const notCast = (error: unknown): Record<string, unknown> =>
  Object.fromEntries(Object.entries((error as { errors?: Record<string, { name?: string; value?: unknown }> }).errors ?? {}).flatMap(([path, { name, value }]) => (name === 'CastError' && typeof value !== 'object' ? [[path, value]] : [])));

/** What Mongoose sends of it. Not `toObject`: the app may have one of its own. */
const plainOf = (document: Document): Record<string, unknown> => document.$toObject({ transform: false, virtuals: false, getters: false, depopulate: true, flattenMaps: false, flattenObjectIds: false });

/** The same for an update that does not fit it. */
export function queryRefused(query: Query, error: unknown): void {
  if (!REFUSALS.has(nameIn(error)) || !UPDATES.test(query.op ?? '')) return;
  const { model, _conditions = {}, _update, options } = query, filter = told(model, () => _conditions), id = docIn(filter)._id;
  refused(model, error, callOf(query), { does: /replace/i.test(query.op!) ? 'replace' : 'update', row: id === undefined || isPlainDocument(id) ? null : id, rowIsNew: null, filter,
    change: _update && !Array.isArray(_update) ? told(model, () => _update) : null, many: query.op === 'updateMany', upsert: options?.upsert === true });
}

function refused(model: Model, error: unknown, call: Call, write: Pick<DocWrite, 'does' | 'row' | 'rowIsNew' | 'filter' | 'change' | 'many' | 'upsert'>): void {
  const { db: { name = '', client }, collection } = model;
  if (!client) return;
  const event: DocsEvent = { t: 'docs', ...originOf(call), at: tick(), db: nameOfDatabase(client, name), tx: null, database: name, collection: collection.name, does: write.does === 'replace' ? 'update' : write.does,
    writes: [{ ...write, matched: null, changed: null, removed: null, returned: null }], docs: [], shape: 'computed', truncated: false,
    error: { code: nameIn(error), message: String((error as Error).message) } };
  send(event);
}

const nameIn = (error: unknown): string => String((error as Error | null)?.name);
const docIn = (value: DocValue | null): Record<string, DocValue> => (value && typeof value === 'object' && 'doc' in value ? value.doc : {});
const isPlainDocument = (value: DocValue): boolean => typeof value === 'object' && value !== null && !('is' in value);
const valueAt = (value: unknown, path: string): unknown => path.split('.').reduce<unknown>((inner, name) => (inner as Record<string, unknown> | null | undefined)?.[name], value);

/** As the driver would send it. Null: it cannot be sent, which may be the very reason. */
function told(model: Model, value: () => object): DocValue | null {
  try {
    return valueOf(documentAt(bufferOf(model.base.mongo.BSON.serialize(value()))), budget());
  } catch {
    return null;
  }
}
