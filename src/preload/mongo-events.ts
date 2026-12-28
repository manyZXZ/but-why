// What one command to MongoDB and its answer say, in the words of `docs.ts`. Only bytes come in, nothing of the app.
import type { DocsEvent, DocValue, DocWrite } from '../shared/docs.js';
import type { Failure } from '../shared/protocol.js';
import { budget, documentAt, elementsOf, fieldOf, fieldsOf, isDocument, isList, isSame, isScalar, isText, isYes, numberOf, textOf, valueOf, type Budget, type Raw } from './bson.js';

type Known = Pick<DocsEvent, 'database' | 'collection' | 'does' | 'writes' | 'asked' | 'docs' | 'shape' | 'truncated' | 'error'>;
/** A write whose row is not known. `touched`: the fields that it can have changed, null: any but `keeps`. */
export interface Wanted { filter: Raw; touched: string[] | null; keeps: string[] }
export interface Told extends Known {
  wanted: (Wanted | null)[];                                 // for each write
  touched: string[] | null;                                  // by all of them. null: documents came, went or were replaced, or nobody knows
  isAlone: boolean;                                          // the command had one write and no more
  isLast: boolean;                                           // a cursor has nothing behind these documents
  times: { own: Raw | null; answered: Raw | null } }         // in the clock of the server: of the last write in it, and of the answer
export type Opened = Pick<Known, 'does' | 'collection' | 'shape'>;

const MOST = 200;                                            // documents, writes
const NONE: DocWrite = { does: 'update', row: null, rowIsNew: null, filter: null, change: null, many: true, upsert: true, matched: null, changed: null, removed: null, returned: null };

interface Command { fields: Map<string, Raw>; lists: Map<string, Raw[]>; database: string }
interface Answer { fields: Map<string, Raw>; error: Failure | null; times: Told['times'] }
/** One write of a command. `error`: why it did not happen. `isSkipped`: one before it failed. */
interface Part { write: DocWrite; wanted: Wanted | null; error: Failure | null; isSkipped: boolean; touched: string[] | null }

function readCommand([body, sequences]: Buffer[]): Command {
  const fields = new Map(fieldsOf(documentAt(body!))), lists = new Map<string, Raw[]>();
  // Long lists do not stand in the command but behind it, each with its length and its name.
  for (let at = 0; sequences && at < sequences.length;) {
    const start = at + 1, end = start + sequences.readInt32LE(start), stop = sequences.indexOf(0, start + 4), list: Raw[] = [];
    for (let next = stop + 1; next < end; next = list.at(-1)!.end) list.push(documentAt(sequences, next));
    lists.set(sequences.toString('utf8', start + 4, stop), list);
    at = end;
  }
  return { fields, lists, database: textOf(fields.get('$db')) ?? '' };
}

const listIn = ({ fields, lists }: Command, name: string): Raw[] => lists.get(name) ?? elementsOf(fields.get(name));

function readAnswer(got: Buffer): Answer {
  const fields = new Map(fieldsOf(documentAt(got)));
  return { fields, error: numberOf(fields.get('ok')) === 1 ? null : failureIn(fields),
    times: { own: fieldOf(fields.get('opTime'), 'ts') ?? null, answered: fields.get('operationTime') ?? null } };
}

function failureIn(fields: Map<string, Raw>): Failure {
  const code = numberOf(fields.get('code')), name = textOf(fields.get('codeName'));
  return { code: code === 11000 ? 'E11000' : name ?? (code === null ? null : String(code)), message: textOf(fields.get('errmsg')) ?? 'MongoDB refused it' };
}

const failureAt = (error: Raw): Failure => failureIn(new Map(fieldsOf(error)));

/**
 * `sent`: the parts of the command. `got`: null when there was no answer. `failed`: what the app got then, null when it wanted no answer.
 * `opened`: of the command whose cursor goes on. `room`: how many documents may still be told.
 */
export function told(name: string, sent: Buffer[], got: Buffer | null, failed: Failure | null, opened: Opened | null, room: number, inTransaction: boolean): Told[] {
  const command = readCommand(sent), answer = got && readAnswer(got), { fields, database } = command;
  const collection = opened?.collection ?? textOf(fields.get(name)) ?? '';
  const does = opened?.does ?? (name === 'findandmodify' ? 'findAndModify' : name);
  const base: Told = { database, collection, does, writes: [], docs: [], shape: opened?.shape ?? 'computed', truncated: false, error: answer ? answer.error : failed, wanted: [], touched: [],
    isAlone: false, isLast: true, times: answer?.times ?? { own: null, answered: null } };
  if (name === 'bulkWrite') return bulkOf(command, answer, failed, base, inTransaction);
  if (!collection || fields.has('explain')) return [];       // the whole database, as for `$currentOp`
  switch (name) {
    case 'getMore': return [readOf(base, answer, room)];
    case 'find': return [readOf({ ...base, ...askedIn(fields.get('filter')), shape: shapeOf(fields.get('projection')) }, answer, room)];
    case 'aggregate': return aggregateOf(base, fields, answer, room);
    case 'count': {
      const n = answer && numberOf(answer.fields.get('n'));
      return [{ ...base, ...askedIn(fields.get('query')), docs: n === null ? [] : [{ doc: { n } }] }];
    }
    case 'distinct': {
      const key = textOf(fields.get('key')) ?? '', values = answer ? elementsOf(answer.fields.get('values')) : [], left = budget();
      return [{ ...base, ...askedIn(fields.get('query')), docs: values.slice(0, MOST).map((value) => ({ doc: { [key]: valueOf(value, left) } })), truncated: values.length > MOST }];
    }
    case 'insert': case 'update': case 'delete': return eventsOf(base, writesOf(name, command, answer), answer, failed, inTransaction);
    default: return modifyOf(base, command, answer, failed);
  }
}

/** A long list in a filter, as of ids, is left out: nobody looks for a secret in it. */
function askedIn(...filters: (Raw | undefined)[]): Pick<Told, 'asked'> {
  const left = budget(MOST), asked = filters.filter(isDocument).filter((filter) => !fieldsOf(filter).next().done).map((filter) => valueOf(filter, left));
  return asked.length ? { asked } : {};
}

function readOf(base: Told, answer: Answer | null, room: number): Told {
  const cursor = answer?.fields.get('cursor'), batch = elementsOf(fieldOf(cursor, 'firstBatch') ?? fieldOf(cursor, 'nextBatch')), left = budget();
  return { ...base, docs: batch.slice(0, room).map((doc) => valueOf(doc, left)), truncated: batch.length > room, isLast: !numberOf(fieldOf(cursor, 'id')) };
}

const isPlain = (value: Raw): boolean => numberOf(value) !== null || value.type === 8 || (isDocument(value) && Array.from(fieldsOf(value)).every(([name, inner]) => !name.startsWith('$') && isPlain(inner)));

function shapeOf(projection: Raw | undefined): Told['shape'] {
  const fields = isDocument(projection) ? Array.from(fieldsOf(projection)) : [];
  if (!fields.length) return 'whole';
  return fields.every(([name, value]) => !/(?:^|\.)\$/.test(name) && isPlain(value)) ? 'part' : 'computed';
}

function aggregateOf(base: Told, fields: Map<string, Raw>, answer: Answer | null, room: number): Told[] {
  const stages = elementsOf(fields.get('pipeline')).map((stage) => fieldsOf(stage).next().value as [string, Raw] | undefined);
  if (stages[0]?.[0] === '$changeStream') return [];
  const [last, target] = stages.at(-1) ?? [''];
  if (last === '$out' || last === '$merge') {
    const into = last === '$merge' && isDocument(target) ? fieldOf(target, 'into') : target;
    // What failed in the middle of `$merge` has written something all the same.
    return [{ ...base, database: textOf(fieldOf(into, 'db')) ?? base.database, collection: textOf(into) ?? textOf(fieldOf(into, 'coll')) ?? base.collection,
      writes: [NONE], wanted: [null], touched: null, error: last === '$merge' ? null : base.error }];
  }
  let shape: Told['shape'] = 'whole';
  for (const stage of stages) {
    const [name, value] = stage ?? [''];
    const own = name === '$project' ? shapeOf(value) : ['$match', '$sort', '$limit', '$skip', '$sample'].includes(name) ? 'whole' : 'computed';
    if (own !== 'whole' && shape !== 'computed') shape = own;
  }
  return [readOf({ ...base, ...askedIn(...stages.flatMap((stage) => (stage?.[0] === '$match' ? [stage[1]] : []))), shape }, answer, room)];
}

// ---- writes

/** The values that the filter asks for with an equality, by their fields. */
export function equalitiesIn(filter: Raw): Map<string, Raw> {
  const found = new Map<string, Raw>();
  for (const [name, value] of fieldsOf(filter)) {
    if (name === '$and') for (const part of elementsOf(value)) for (const [field, equal] of equalitiesIn(part)) found.set(field, equal);
    if (name.startsWith('$')) continue;
    const equal = isDocument(value) ? fieldOf(value, '$eq') ?? onlyIn(fieldOf(value, '$in')) : value;
    if (isScalar(equal)) found.set(name, equal);
  }
  return found;
}

function onlyIn(list: Raw | undefined): Raw | undefined {
  const all = elementsOf(list);
  return all.length === 1 ? all[0] : undefined;
}

/** The `_id` that the filter names. `isLoose`: the write compares texts in a way of its own, so another `_id` may be meant. */
function rowIn(filter: Raw, isLoose: boolean, left: Budget): DocValue | null {
  const id = equalitiesIn(filter).get('_id') ?? fieldOf(filter, '_id');
  if (!id || (isLoose && isText(id))) return null;
  if (isDocument(id)) return fieldsOf(id).next().value?.[0].startsWith('$') ? null : valueOf(id, left);
  return isScalar(id) ? valueOf(id, left) : null;
}

/** The fields that a change can have touched. null: any. */
function touchedBy(change: Raw | undefined): string[] | null {
  if (!isDocument(change)) return null;
  const all: string[] = [];
  for (const [operator, fields] of fieldsOf(change)) {
    if (!operator.startsWith('$') || !isDocument(fields)) return null;
    if (operator === '$setOnInsert') continue;               // a document that was there before never gets it
    for (const [name, value] of fieldsOf(fields)) all.push(name, ...(operator === '$rename' ? [textOf(value) ?? name] : []));
  }
  return all;
}

/** The fields whose value the filter names and the new document repeats. */
function keptBy(document: Raw, filter: Raw): string[] {
  return Array.from(equalitiesIn(filter)).filter(([name, value]) => {
    const now = name.split('.').reduce<Raw | undefined>(fieldOf, document);
    return now && isSame(now, value);
  }).map(([name]) => name);
}

function updateOf(filter: Raw, change: Raw | undefined, { many, upsert, elements, collation }: { many: boolean; upsert: boolean; elements: Raw | undefined; collation: Raw | undefined }, left: Budget): Part {
  const isOperators = isDocument(change) && (fieldsOf(change).next().value?.[0].startsWith('$') ?? false), row = rowIn(filter, collation !== undefined, left);
  const touched = isOperators ? touchedBy(change) : null, keeps = !isOperators && isDocument(change) ? keptBy(change, filter) : [];
  const write: DocWrite = { ...NONE, does: isOperators || !isDocument(change) ? 'update' : 'replace', row, rowIsNew: upsert ? null : false, filter: valueOf(filter, left),
    change: isDocument(change) ? valueOf(change, left) : null, ...(isList(elements) && { elements: valueOf(elements, left) }), many, upsert };
  return { write, wanted: row || collation ? null : { filter, touched, keeps }, error: null, isSkipped: false, touched };
}

function insertOf(document: Raw, left: Budget): Part {
  const id = fieldOf(document, '_id');
  return { write: { ...NONE, does: 'insert', row: id ? valueOf(id, left) : null, rowIsNew: true, change: valueOf(document, left), many: false, upsert: false },
    wanted: null, error: null, isSkipped: false, touched: null };
}

function deleteOf(filter: Raw, many: boolean, collation: Raw | undefined, left: Budget): Part {
  const row = rowIn(filter, collation !== undefined, left);
  return { write: { ...NONE, does: 'delete', row, rowIsNew: false, filter: valueOf(filter, left), many, upsert: false },
    wanted: row || collation ? null : { filter, touched: null, keeps: [] }, error: null, isSkipped: false, touched: null };
}

const empty = documentAt(Buffer.from([5, 0, 0, 0, 0]));

function writesOf(name: 'insert' | 'update' | 'delete', command: Command, answer: Answer | null): Part[] {
  const left = budget(), all = listIn(command, { insert: 'documents', update: 'updates', delete: 'deletes' }[name]);
  const parts = all.slice(0, MOST).map((each): Part => {
    if (name === 'insert') return insertOf(each, left);
    const fields = new Map(fieldsOf(each)), filter = fields.get('q') ?? empty, collation = fields.get('collation');
    if (name === 'delete') return deleteOf(filter, numberOf(fields.get('limit')) !== 1, collation, left);
    return updateOf(filter, fields.get('u'), { many: isYes(fields.get('multi')), upsert: isYes(fields.get('upsert')), elements: fields.get('arrayFilters'), collation }, left);
  });
  if (!answer || answer.error) return withRest(parts, all.length);
  const errors = new Map(elementsOf(answer.fields.get('writeErrors')).map((error) => [numberOf(fieldOf(error, 'index')) ?? 0, failureAt(error)]));
  const upserted = new Map(elementsOf(answer.fields.get('upserted')).map((each) => [numberOf(fieldOf(each, 'index')) ?? 0, fieldOf(each, '_id')!]));
  const happened = refuse(parts, errors, !command.fields.has('ordered') || isYes(command.fields.get('ordered'))), isAll = all.length <= MOST;
  const n = numberOf(answer.fields.get('n'));
  if (name === 'delete') share(happened, 'removed', n, isAll);
  if (name === 'update') {
    for (const [i, id] of upserted) if (parts[i]) isInserted(parts[i], valueOf(id, left));
    const old = happened.filter(({ write }) => !write.rowIsNew);
    for (const { write } of old) write.rowIsNew = false;
    share(old, 'matched', n === null ? null : n - upserted.size, isAll);
    share(old, 'changed', numberOf(answer.fields.get('nModified')), isAll);
  }
  return withRest(parts, all.length);
}

/** Notes which writes did not happen, and gives the others. `ordered`: nothing happens after the first one that fails. */
function refuse(parts: Part[], errors: Map<number, Failure>, ordered: boolean): Part[] {
  const first = Math.min(...errors.keys());
  for (const [i, part] of parts.entries()) [part.error, part.isSkipped] = [errors.get(i) ?? null, ordered && i > first];
  return parts.filter(({ error, isSkipped }) => !error && !isSkipped);
}

function isInserted(part: Part, row: DocValue): void {
  Object.assign(part.write, { row, rowIsNew: true, matched: 0, changed: 0 });
  [part.wanted, part.touched] = [null, null];
}

/** The answer has one number for all of them. It tells something about each only when it is nothing, all, or there is one. */
function share(parts: Part[], name: 'matched' | 'changed' | 'removed', sum: number | null, isAll: boolean): void {
  if (sum === null || !isAll) return;
  const each = parts.length === 1 || sum === 0 ? sum : sum === parts.length && parts.every(({ write }) => !write.many) ? 1 : null;
  for (const { write } of parts) write[name] = write.matched === 0 ? 0 : each;
}

/** One more that stands for all that are not told. */
function withRest(parts: Part[], count: number): Part[] {
  return count <= parts.length ? parts : [...parts, { write: { ...NONE, does: parts[0]?.write.does ?? 'update' }, wanted: null, error: null, isSkipped: false, touched: null }];
}

/** Two events when only some of the writes happened: in one with an error, nothing did. */
function eventsOf(base: Told, parts: Part[], answer: Answer | null, failed: Failure | null, inTransaction: boolean, isAlone = true): Told[] {
  // The connection broke before the answer: it may have happened.
  if (!answer && failed) return [{ ...base, error: null, writes: [NONE], wanted: [null], touched: null }];
  const isRefused = Boolean(answer?.error), good = isRefused ? [] : parts.filter(({ error, isSkipped }) => !error && !isSkipped), bad = parts.filter((part) => !good.includes(part));
  const error = answer?.error ?? bad.find((part) => part.error)?.error ?? null;
  // A write of many documents that fails has changed those that came before.
  const half = inTransaction ? [] : bad.filter(({ write, isSkipped }) => write.many && !isSkipped).map((part) => ({ ...part, wanted: null, write: { ...part.write, matched: null, changed: null, removed: null } }));
  const event = (some: Part[], error: Failure | null): Told => ({ ...base, error, writes: some.map(({ write }) => write), wanted: some.map(({ wanted }) => wanted),
    touched: some.some(({ touched }) => !touched) ? null : some.flatMap(({ touched }) => touched!), isAlone: parts.length === 1 && isAlone });
  const done = [...good, ...half];
  return [...(done.length ? [event(done, null)] : []), ...(bad.length ? [event(bad, error)] : [])];
}

function modifyOf(base: Told, command: Command, answer: Answer | null, failed: Failure | null): Told[] {
  const { fields } = command, left = budget(), filter = fields.get('query') ?? empty, collation = fields.get('collation'), isNew = isYes(fields.get('new'));
  const part = isYes(fields.get('remove')) ? deleteOf(filter, false, collation, left)
    : updateOf(filter, fields.get('update'), { many: false, upsert: isYes(fields.get('upsert')), elements: fields.get('arrayFilters'), collation }, left);
  if (!answer || answer.error) return eventsOf(base, [part], answer, failed, true);
  const { write } = part, last = answer.fields.get('lastErrorObject'), value = answer.fields.get('value'), upserted = fieldOf(last, 'upserted');
  const id = fieldOf(value, '_id'), count = numberOf(fieldOf(last, 'n')), shape = shapeOf(fields.get('fields'));
  if (write.does === 'delete') write.removed = count;
  else if (upserted) isInserted(part, valueOf(upserted, left));
  else [write.matched, write.changed, write.rowIsNew] = [count, count === 0 ? 0 : null, false];
  if (isDocument(value)) write.returned = isNew && write.does !== 'delete' ? 'after' : 'before';
  if (id && shape !== 'computed') write.row = valueOf(id, left);
  if (write.row) part.wanted = null;
  const [event] = eventsOf(base, [part], answer, failed, true) as [Told];
  return [{ ...event, shape, docs: isDocument(value) ? [valueOf(value, left)] : [] }];
}

/** `bulkWrite` of the client: writes to several collections, told as one event for each of them. */
function bulkOf(command: Command, answer: Answer | null, failed: Failure | null, base: Told, inTransaction: boolean): Told[] {
  const names = listIn(command, 'nsInfo').map((each) => textOf(fieldOf(each, 'ns')) ?? ''), all = listIn(command, 'ops'), left = budget(), groups = new Map<number, Part[]>();
  const parts = all.slice(0, MOST).map((op): Part => {
    const fields = new Map(fieldsOf(op)), [[kind, target] = ['', undefined]] = fields, filter = fields.get('filter') ?? empty, collation = fields.get('collation');
    const part = kind === 'insert' ? insertOf(fields.get('document') ?? empty, left) : kind === 'delete' ? deleteOf(filter, isYes(fields.get('multi')), collation, left)
      : updateOf(filter, fields.get('updateMods'), { many: isYes(fields.get('multi')), upsert: isYes(fields.get('upsert')), elements: fields.get('arrayFilters'), collation }, left);
    const group = groups.get(numberOf(target) ?? 0) ?? [];
    groups.set(numberOf(target) ?? 0, [...group, part]);
    return part;
  });
  if (answer && !answer.error) {
    const results = elementsOf(fieldOf(answer.fields.get('cursor'), 'firstBatch')).map((each) => new Map(fieldsOf(each)));
    const errors = new Map(results.filter((each) => numberOf(each.get('ok')) !== 1).map((each) => [numberOf(each.get('idx')) ?? 0, failureIn(each)]));
    const happened = refuse(parts, errors, !command.fields.has('ordered') || isYes(command.fields.get('ordered'))), isAll = all.length <= MOST;
    const sumOf = (name: string): number | null => numberOf(answer.fields.get(name)), ofKind = (...kinds: string[]): Part[] => happened.filter(({ write }) => kinds.includes(write.does));
    const isKnown = isYes(command.fields.get('errorsOnly')) === false;
    for (const each of isKnown ? results : []) {
      const part = parts[numberOf(each.get('idx')) ?? -1], upserted = fieldOf(each.get('upserted'), '_id'), n = numberOf(each.get('n'));
      if (!part || part.error) continue;
      if (upserted) isInserted(part, valueOf(upserted, left));
      else if (part.write.does === 'delete') part.write.removed = n;
      else if (part.write.does !== 'insert') Object.assign(part.write, { matched: n, changed: numberOf(each.get('nModified')), rowIsNew: false });
    }
    if (!isKnown) {
      const updates = ofKind('update', 'replace');
      share(ofKind('delete'), 'removed', sumOf('nDeleted'), isAll);
      if (sumOf('nUpserted') === 0) {
        for (const { write } of updates) write.rowIsNew = false;
        share(updates, 'matched', sumOf('nMatched'), isAll);
        share(updates, 'changed', sumOf('nModified'), isAll);
      } else for (const part of updates) if (part.write.upsert) [part.wanted, part.touched] = [null, null];
    }
  }
  return names.flatMap((name, i) => {
    const dot = name.indexOf('.'), mine = groups.get(i) ?? [], rest = all.length > MOST;
    const event = { ...base, database: name.slice(0, dot), collection: name.slice(dot + 1) };
    return mine.length || rest ? eventsOf(event, rest ? withRest(mine, Infinity) : mine, answer, failed, inTransaction, all.length === 1) : [];
  });
}
