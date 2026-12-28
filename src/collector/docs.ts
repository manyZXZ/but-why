import type { AnyStep, DocsEvent, DocValue, DocWrite, Step } from '../shared/docs.js';
import { covers, lastName, pathOf, patternOf } from '../shared/docs.js';
import type { Catalog, Cell, CellChanges, RowKey, Scalar, Seen, TableName, TableWrite } from '../shared/protocol.js';
import { isOtherState, MOST_ROWS } from './cells.js';
import { amountOf } from './stored.js';

type Doc = Record<string, DocValue>;
/** The `_id` of every element of a list, in their order. Null: it has none. */
export type Ids = (string | null)[];
/** What the history knows of a place in a document: it is a single value, holds fields, or is a list with these elements, or with others by now. Undefined: it is not sure. */
export type Shape = 'value' | 'doc' | 'list' | Ids | undefined;
/** What stood below `cell.column` and is not among the writes of the same query is gone. deleted: with the whole document. */
export interface Wipe extends Seen { cell: Cell; how: 'literal' | 'deleted'; ranAt: number }
/** The elements of the list at `cell.column`. Null: a write may have moved them, there and below, or in the list that has this element. One that only adds to the end moves none. */
export interface List { cell: Cell; ids: Ids | null }
export interface DocChanges extends CellChanges { wipes: Wipe[]; lists: List[] }

/** One of the places that a path can stand for, and what is known to be there. */
interface Target { steps: AnyStep[]; node: DocValue | undefined; mayLack?: boolean }           // mayLack: the document may have no such element
interface Condition { path: string; is: boolean; value: DocValue; isExists?: true }

const LONGEST_PLACE = 7;                                     // digits: a longer number is a name, like the id of a user on Discord
const VERSION = '__v';                                       // Mongoose counts here how often a list has changed. Nobody shows it, and most documents have the same few numbers

const isDoc = (value: DocValue | null | undefined): value is { doc: Doc } => typeof value === 'object' && value !== null && 'doc' in value;
const isList = (value: DocValue | null | undefined): value is { list: DocValue[] } => typeof value === 'object' && value !== null && 'list' in value;
const isOmitted = (value: DocValue): boolean => typeof value === 'object' && value !== null && 'omitted' in value;
const isNumber = (value: DocValue | undefined): value is number => typeof value === 'number';
const isRegex = (value: DocValue): boolean => typeof value === 'object' && value !== null && 'is' in value && /^reg/i.test(value.is);
const fieldsOf = (value: DocValue | null | undefined): [string, DocValue][] => (isDoc(value) ? Object.entries(value.doc) : []);

/** A value that is no document and no list, and its text in the database. */
function scalarOf(value: DocValue | undefined): { value: Scalar; stored: string | null } | undefined {
  if (value === undefined) return undefined;
  if (value === null) return { value, stored: null };
  if (typeof value !== 'object') return { value, stored: String(value) };
  return 'is' in value ? { value: value.as, stored: value.as } : undefined;
}

const idText = (value: DocValue | undefined): string | null => scalarOf(value)?.stored || null;

/** The same `_id` twice in a list names neither of them. */
function idsOf(list: DocValue[]): Ids {
  const ids = list.map((one) => (isDoc(one) ? idText(one.doc._id) : null)), times = new Map<string | null, number>();
  for (const id of ids) times.set(id, (times.get(id) ?? 0) + 1);
  return ids.map((id) => (id !== null && times.get(id) === 1 && pathOf(['x', { id }]) !== null ? id : null));
}

function stepTo(ids: Ids, at: number): Step {
  const id = ids[at] ?? null;
  return id === null ? { at } : { id };
}

/** The value at a place of this document. Undefined: there is none. */
function valueAt(from: DocValue | undefined, steps: AnyStep[]): DocValue | undefined {
  let value = from;
  for (const step of steps) {
    if (typeof step === 'string') value = isDoc(value) && Object.hasOwn(value.doc, step) ? value.doc[step] : undefined;
    else if (!isList(value) || 'any' in step) return undefined;
    else value = 'at' in step ? value.list[step.at] : value.list[idsOf(value.list).indexOf(step.id)];
  }
  return value;
}

/** `{ $eq: 5 }` and 5 ask for the same. */
function equalTo(value: DocValue | undefined): DocValue | undefined {
  const fields = fieldsOf(value);
  if (!fields.some(([name]) => name.startsWith('$'))) return value === undefined || isRegex(value) ? undefined : value;
  return fields.length === 1 && fields[0]![0] === '$eq' ? fields[0]![1] : undefined;
}

/** What a filter says of single fields, for all documents that it finds. */
function conditionsIn(filter: DocValue | null): Condition[] {
  return fieldsOf(filter).flatMap(([path, value]): Condition[] => {
    if (path === '$and') return isList(value) ? value.list.flatMap(conditionsIn) : [];
    if (path.startsWith('$') || isRegex(value)) return [];
    if (!fieldsOf(value).some(([name]) => name.startsWith('$'))) return [{ path, is: true, value }];
    return fieldsOf(value).flatMap(([operator, asked]): Condition[] => {
      if (operator === '$eq' || operator === '$ne') return [{ path, is: operator === '$eq', value: asked }];
      return operator === '$exists' && typeof asked === 'boolean' ? [{ path, is: !asked, value: null, isExists: true }] : [];
    });
  });
}

/** Every field that a filter names, wherever it stands in it. */
function allConditionsIn(filter: DocValue | null): [string, DocValue][] {
  return fieldsOf(filter).flatMap(([path, value]) => (path.startsWith('$') ? isList(value) ? value.list.flatMap(allConditionsIn) : [] : [[path, value]]));
}

/** What an operation of MongoDB read and wrote, field by field. `shapeOf`: what the history is sure of at a place of a document, at the moment of this operation. */
export function docCells(event: DocsEvent, { identity }: Pick<Catalog, 'identity'>, shapeOf: (cell: Cell) => Shape = () => undefined): DocChanges {
  return new DocCells(event, identity, shapeOf).changes;
}

/** Whether the operation writes, also when the database refused it. */
export const isDocWrite = ({ does, writes }: Pick<DocsEvent, 'does' | 'writes'>): boolean => writes.length > 0 || /^(?:insert|update|delete|bulkWrite|findAndModify)$/.test(does);

const howOf = ({ does }: DocWrite): TableWrite['how'] => (does === 'insert' || does === 'delete' ? does : 'change');

class DocCells {
  readonly changes: DocChanges = { reads: [], writes: [], tableWrites: [], wipes: [], lists: [] };
  readonly seen: Seen;
  readonly table: TableName;

  constructor(readonly event: DocsEvent, db: string, private readonly shapeOf: (cell: Cell) => Shape) {
    const { requestId, site, at, database, collection, error, writes } = event;
    this.seen = { requestId, site, at };
    this.table = { db, schema: database, table: collection, dialect: 'mongodb' };
    if (error) return;
    this.read();
    for (const write of writes.slice(0, MOST_ROWS)) new DocumentWrite(this, write).read();
    const more = writes.slice(MOST_ROWS);
    for (const how of new Set(more.map(howOf))) this.toTable(how, null, { columns: how === 'delete' ? null : [''] });
  }

  private read(): void {
    const { docs, shape, writes } = this.event, only = writes.length === 1 && docs.length === 1 ? idText(writes[0]!.row ?? undefined) : null;
    if (shape === 'computed') return;
    for (const doc of docs) {
      if (!isDoc(doc)) continue;
      const id = idText(doc.doc._id) ?? only, key = id === null ? null : { _id: id }, keyNames: Record<string, string> = key ? { _id: '_id' } : {};
      this.walk(doc, [], (steps, value) => {
        const column = pathOf(steps), scalar = scalarOf(value);
        if (column === null || !scalar || column === VERSION) return;
        this.changes.reads.push({ ...this.seen, cell: { ...this.table, key, column }, codeName: lastName(column), keyNames, ...scalar, fromWrite: writes.length > 0 });
      }, (steps, ids) => {
        const column = pathOf(steps);
        if (key && column !== null && !writes.length) this.changes.lists.push({ cell: { ...this.table, key, column }, ids });
      });
    }
  }

  /** Every field in a value, also in the documents and lists in it. */
  walk(value: DocValue, steps: Step[], each: (steps: Step[], value: DocValue) => void, list: (steps: Step[], ids: Ids) => void): void {
    if (isDoc(value)) for (const [name, inner] of Object.entries(value.doc)) this.walk(inner, [...steps, name], each, list);
    else if (isList(value)) {
      const ids = idsOf(value.list);
      list(steps, ids);
      value.list.forEach((inner, at) => this.walk(inner, [...steps, stepTo(ids, at)], each, list));
    } else each(steps, value);
  }

  /** A write before this one in the same operation may have changed what the history knows. */
  shapeNow(cell: Cell): Shape {
    const shape = this.shapeOf(cell), { writes, tableWrites } = this.changes, id = cell.key?._id;
    if (!writes.some(({ cell: { key } }) => key?._id === id) && !tableWrites.some(({ key }) => key === null || key._id === id)) return shape;
    return Array.isArray(shape) ? 'list' : undefined;
  }

  toTable(how: TableWrite['how'], rows: number | null, { columns = null, key = null, zeroIsFine = false }: Partial<Pick<TableWrite, 'columns' | 'key' | 'zeroIsFine'>>): void {
    this.changes.tableWrites.push({ ...this.seen, table: this.table, columns, rows, zeroIsFine, key, how });
  }
}

/** One write of an operation. */
class DocumentWrite {
  private readonly key: RowKey | null;
  private readonly asked: RowKey | null;                     // the `_id` that the filter asks for
  private readonly isNew: boolean;
  private readonly before: DocValue | undefined;             // the document as it was before or after this write, if it came back
  private readonly after: DocValue | undefined;
  private readonly conditions: Condition[];
  private readonly first: number;                            // where the cells of this write begin
  private readonly doubts = new Set<string>();               // what may have changed in a way that nobody knows

  constructor(private readonly all: DocCells, private readonly write: DocWrite) {
    const { event } = all, { does, returned } = write, id = idText(write.row ?? undefined);
    this.first = all.changes.writes.length;
    this.conditions = conditionsIn(write.filter);
    const asked = idText(this.conditions.find(({ path, is }) => path === '_id' && is)?.value);
    this.key = id === null ? null : { _id: id };
    this.asked = asked === null ? null : { _id: asked };
    this.isNew = does === 'insert' || write.rowIsNew === true;
    const back = event.shape === 'computed' ? undefined : event.docs[0];
    this.before = returned === 'before' ? back : undefined;
    this.after = returned === 'after' ? back : undefined;
  }

  read(): void {
    const { all } = this, { does, matched, changed, upsert, rowIsNew } = this.write;
    if (does === 'delete') return this.remove();
    if (!this.isNew) {
      if (matched === 0 && (!upsert || rowIsNew === false)) return all.toTable('change', 0, { columns: this.named(), key: this.key ?? this.asked, zeroIsFine: this.isDone() });
      // It was found, and everything was as it should be already.
      if (matched && changed === 0) return all.toTable('change', 0, { columns: this.named(), key: this.key, zeroIsFine: true });
    }
    const how = this.isNew ? 'insert' : 'change', count = this.isNew ? 1 : changed ?? matched;
    if (!this.key || !(count === 1 || matched === 1 || this.before || this.after)) {
      const columns = this.named();
      if (this.key && !this.isNew) this.unknownLists(columns);
      return all.toTable(how, count, { columns, key: count !== null && count > 1 ? null : this.key });
    }
    if (this.isNew) this.create();
    else if (does === 'replace') this.replace();
    else this.update();
    if (this.doubts.size) all.toTable(how, 1, { columns: [...this.doubts], key: this.key });
  }

  private remove(): void {
    const { removed, many } = this.write;
    if (removed !== 1 || !this.key) return this.all.toTable('delete', removed, { key: many && removed !== 0 ? null : this.key ?? this.asked, zeroIsFine: this.asked === null });
    this.all.changes.writes.push({ ...this.all.seen, cell: this.cell('_id'), value: undefined, stored: undefined, how: 'deleted', ranAt: this.all.event.at });
    this.wipe([], 'deleted');
  }

  private create(): void {
    this.scalar(['_id'], this.write.row!, 'literal');
    if (this.write.does !== 'update') return this.replace();
    this.wipe([]);
    // The new document begins with what the filter wants its fields to be equal to.
    for (const { path, is, isExists, value } of this.conditions) if (is && !isExists && path !== '_id') this.set(this.targets(path), value);
    this.update();
  }

  private replace(): void {
    const { change } = this.write;
    this.wipe([]);
    if (!isDoc(change)) this.unknown('');
    for (const [name, value] of fieldsOf(change)) if (name !== '_id') this.put([name], value);
  }

  private update(): void {
    const { change } = this.write;
    if (!isDoc(change)) this.unknown('');
    for (const [operator, fields] of fieldsOf(change)) for (const [path, given] of fieldsOf(fields)) {
      if (path !== '_id') this.operate(operator, this.targets(path), given);
    }
  }

  private operate(operator: string, targets: Target[], given: DocValue): void {
    const { rowIsNew, upsert } = this.write, steps = sureOf(targets);
    if (operator === '$setOnInsert') {
      if (this.isNew) this.set(targets, given);
      else if (upsert && rowIsNew === null) this.unknownIn(targets);
      return;
    }
    if (operator === '$set') return this.set(targets, given);
    if (!steps) return this.unknownIn(targets);
    const was = valueAt(this.before, steps), isMissing = this.isNew || (this.before !== undefined && this.all.event.shape === 'whole' && was === undefined);
    const compute = (value: DocValue | undefined, added?: number): void => this.scalar(steps, valueAt(this.after, steps) ?? value, 'computed', added);
    const both = isNumber(was) && isNumber(given) ? [was, given] as const : null;
    switch (operator) {
      case '$inc': return compute(isMissing ? given : both ? both[0] + both[1] : undefined, amountOf(scalarOf(given)?.value));
      case '$mul': return compute(isMissing ? 0 : both ? both[0] * both[1] : undefined);
      case '$min': return compute(isMissing ? given : both ? Math.min(...both) : undefined);
      case '$max': return compute(isMissing ? given : both ? Math.max(...both) : undefined);
      case '$bit': case '$currentDate': return compute(undefined);
      case '$unset':
        this.wipe(steps);
        this.unknownLists([patternOf(steps)]);
        return this.scalar(steps, null, 'literal');
      case '$rename': {
        const to = this.targets(String(scalarOf(given)?.value)), value = valueAt(this.after, to[0]!.steps) ?? was;
        if (this.isNew) return;
        this.wipe(steps);
        this.unknownLists([patternOf(steps)]);
        this.scalar(steps, null, 'literal');
        return this.set(to, value ?? { omitted: true });
      }
      case '$push': case '$addToSet': return this.add(operator, steps, given);
      case '$pull': return this.pull(steps, given);
      case '$pullAll': return this.unknown(isList(given) && given.list.every((one) => scalarOf(one)) ? `${patternOf(steps)}[#]` : patternOf(steps));
      case '$pop': {
        const list = valueAt(this.before, steps), ids = isList(list) ? idsOf(list.list) : [], id = given === -1 ? ids[0] : ids.at(-1);
        return id ? this.drop(steps, [id]) : this.unknown(patternOf(steps));
      }
      default: return this.unknownIn(targets);
    }
  }

  // ---- Lists

  private add(operator: string, steps: Step[], given: DocValue): void {
    const list = patternOf(steps), options: Doc = isDoc(given) && '$each' in given.doc ? given.doc : { $each: { list: [given] } }, { $each, $position, $slice, $sort } = options;
    if ($slice !== undefined || !isList($each)) return this.unknown(list);
    const ids = idsOf($each.list), known = this.idsAt(steps), isAtEnd = operator === '$push' && $position === undefined && $sort === undefined;
    if (!isAtEnd) this.unknownLists([`${list}[*]`]);
    $each.list.forEach((one, at) => {
      const id = ids[at] ?? null;
      if (id !== null && operator === '$push' && !known?.includes(id)) this.put([...steps, { id }], one);
      else this.doubts.add(id === null ? `${list}[#]` : patternOf([...steps, { id }]));
    });
    if (!isAtEnd) this.doubts.add(`${list}[#]`);
  }

  private pull(steps: Step[], given: DocValue): void {
    const list = patternOf(steps);
    if (!isDoc(given)) return this.unknown(`${list}[#]`);
    const [[name, asked] = [], ...more] = fieldsOf(given);
    if (name !== '_id' || asked === undefined) return this.unknown(list);
    const $in = isDoc(asked) && Object.keys(asked.doc).length === 1 ? asked.doc.$in : undefined, ids = isList($in) ? $in.list.map(idText) : [idText(equalTo(asked))];
    if (ids.includes(null)) return this.unknown(list);
    if (!more.length) return this.drop(steps, ids as string[]);
    this.unknownLists([`${list}[*]`]);
    for (const id of ids) this.doubts.add(patternOf([...steps, { id: id! }]));
  }

  /** These elements are gone, and the others may stand at another place. */
  private drop(steps: Step[], ids: string[]): void {
    for (const id of ids) this.wipe([...steps, { id }]);
    this.unknown(`${patternOf(steps)}[#]`);
  }

  private idsAt(steps: Step[]): Ids | undefined {
    if (this.isNew) return [];
    const back = valueAt(this.before, steps), column = pathOf(steps), shape = isList(back) ? idsOf(back.list) : column === null ? undefined : this.all.shapeNow(this.cell(column));
    return Array.isArray(shape) ? shape : undefined;
  }

  // ---- Values

  private set(targets: Target[], value: DocValue): void {
    const steps = sureOf(targets), last = steps?.at(-1), id = isDoc(value) ? idText(value.doc._id) : null;
    // Another element, or none, may have stood in the place of a list. The document as it is after the write does not say which.
    if (!steps || (typeof last === 'object' && this.after !== undefined)) return this.unknown(...targets.map((target) => patternOf(target.steps).replace(/\[[^\]]*\]$/, '[*]')));
    if (typeof last !== 'object' || !('id' in last) || last.id === id) return this.put(steps, value);
    const list = steps.slice(0, -1);
    this.wipe(steps);
    this.unknown(`${patternOf(list)}[#]`);
    if (id !== null) this.put([...list, { id }], value);
  }

  /** Writes a value and everything in it. */
  private put(steps: Step[], given: DocValue): void {
    const value = isOmitted(given) ? valueAt(this.after, steps) ?? given : given;
    this.wipe(steps);
    if (typeof steps.at(-1) === 'string') this.unknownLists([patternOf(steps)]);
    this.all.walk(value, steps, (path, one) => {
      if (isOmitted(one)) this.doubts.add(patternOf(path));
      if (!path.some((step) => typeof step === 'object' && 'at' in step)) this.scalar(path, one, 'literal');
    }, (path) => { this.doubts.add(`${patternOf(path)}[#]`); });
  }

  private scalar(steps: Step[], given: DocValue | undefined, how: 'literal' | 'computed', added?: number): void {
    const column = pathOf(steps), { value, stored } = scalarOf(given) ?? {};
    if (column === null || column === VERSION) return;
    this.all.changes.writes.push({ ...this.all.seen, cell: this.cell(column), value, stored, how, ranAt: this.all.event.at, ...(added !== undefined && stored === undefined && { added }) });
  }

  private wipe(steps: Step[], how: Wipe['how'] = 'literal'): void {
    const { changes, seen, event } = this.all, place = patternOf(steps), nothing = how === 'deleted' ? undefined : null;
    // Also what a write before this one in the same operation had put there.
    const earlier = changes.writes.slice(0, this.first).filter(({ cell: { key, column } }) => key?._id === this.key!._id && column !== '_id' && covers(place, column));
    for (const { cell } of earlier) changes.writes.push({ ...seen, cell, value: nothing, stored: nothing, how, ranAt: event.at });
    changes.wipes.push({ ...seen, cell: this.cell(place), how, ranAt: event.at });
  }

  private cell(column: string): Cell {
    return { ...this.all.table, key: this.key, column };
  }

  private unknown(...patterns: string[]): void {
    for (const pattern of patterns) this.doubts.add(pattern);
    this.unknownLists(patterns);
  }

  private unknownIn(targets: Target[]): void {
    this.unknown(...targets.map(({ steps }) => patternOf(steps)));
  }

  private unknownLists(patterns: string[]): void {
    for (const pattern of patterns) this.all.changes.lists.push({ cell: this.cell(pattern), ids: null });
  }

  // ---- Where it goes

  /** What the write names, also if it found nothing. */
  private named(): string[] {
    const { does, change, upsert } = this.write;
    if (!isDoc(change) || does === 'replace') return [''];
    if (does === 'insert') return Object.keys(change.doc);
    const paths = fieldsOf(change).flatMap(([operator, fields]) => (operator === '$setOnInsert' && !upsert ? []
      : fieldsOf(fields).flatMap(([path, to]) => (operator === '$rename' ? [path, String(scalarOf(to)?.value)] : [path]))));
    return [...new Set(paths.flatMap((path) => this.targets(path).map(({ steps }) => patternOf(steps))))];
  }

  /** A path as an update writes it: `items.0.count`, `items.$.count`, `items.$[].count`. */
  private targets(path: string): Target[] {
    const parts = path.split('.');
    return parts.reduce<Target[]>((targets, part, i) => targets.flatMap((target) => this.next(target, part, parts.slice(0, i).join('.'))
      .map((step) => ({ steps: [...target.steps, step], node: valueAt(target.node, [step]), mayLack: target.mayLack || this.mayLack(target, part, step) }))), [{ steps: [], node: this.before ?? this.after }]);
  }

  /** What one part of a path can stand for. `before`: the parts before it. */
  private next({ steps, node }: Target, part: string, before: string): AnyStep[] {
    if (part.startsWith('$')) {
      const id = part === '$' ? this.foundIn(before) : this.elementOf(part.slice(2, -1));
      return [id === null ? { any: true } : { id }];
    }
    if (!/^(?:0|[1-9]\d*)$/.test(part) || part.length > LONGEST_PLACE || this.isNew) return [part];
    const isKnown = this.key !== null && !steps.some((step) => typeof step === 'object' && !('id' in step)), column = isKnown ? pathOf(steps as Step[]) : null;
    const shape = isList(node) ? idsOf(node.list) : isDoc(node) ? 'doc' : column === null ? undefined : this.all.shapeNow(this.cell(column));
    if (shape === 'doc') return [part];
    if (shape === 'list') return [{ any: true }];
    if (!shape || shape === 'value') return [part, { any: true }];
    return [Number(part) < shape.length ? stepTo(shape, Number(part)) : { any: true }];              // it was added after the list was seen
  }

  /** `$[name]` also finds nothing without a word. */
  private mayLack({ steps, node }: Target, part: string, step: AnyStep): boolean {
    if (!part.startsWith('$[') || !('id' in (step as object))) return false;
    if (isList(node)) return !idsOf(node.list).includes((step as { id: string }).id);
    const column = pathOf([...steps, step] as Step[]);
    return column === null || this.key === null || this.all.shapeNow(this.cell(column)) !== 'doc';
  }

  /** The element that the filter has found in this list, if it asks for its `_id` and for nothing else in it. With a second list in the filter, `$` may be a place in that one. */
  private foundIn(list: string): string | null {
    const all = allConditionsIn(this.write.filter), isIn = ([path]: [string, DocValue]): boolean => path === list || path.startsWith(`${list}.`), [only, ...more] = all.filter(isIn);
    if (!only || more.length || all.some((asked) => !isIn(asked) && !this.isSingle(asked[0]))) return null;
    const [path, value] = only, match = isDoc(value) && path === list ? value.doc.$elemMatch : undefined;
    return idText(equalTo(isDoc(match) ? match.doc._id : path === `${list}._id` ? value : undefined));
  }

  /** This field is known to be no list, and to be in none. */
  private isSingle(path: string): boolean {
    const doc = this.before ?? this.after;
    return path === '_id' || scalarOf(valueAt(doc, path.split('.'))) !== undefined || (this.key !== null && this.all.shapeNow(this.cell(path)) === 'value');
  }

  /** The element that `arrayFilters` calls by this name. */
  private elementOf(name: string): string | null {
    const { elements } = this.write, isIt = (path: string): boolean => path === name || path.startsWith(`${name}.`);
    const asked = isList(elements) ? elements.list.filter((one) => fieldsOf(one).some(([path]) => isIt(path) || path.startsWith('$'))).flatMap(fieldsOf) : [];
    return name && asked.length === 1 && asked[0]![0] === `${name}._id` ? idText(equalTo(asked[0]![1])) : null;
  }

  /** The filter asks for the empty or the opposite state of what the write brings about, so no match means that everything was in that state already. */
  private isDone(): boolean {
    return fieldsOf(this.write.change).some(([operator, fields]) => fieldsOf(fields).some(([path, given]) => this.conditions.some((asked) => {
      if (asked.path !== path) return false;
      const was = scalarOf(asked.value)?.stored, wanted = operator === '$unset' ? null : scalarOf(given)?.stored;
      if (operator === '$push' || operator === '$addToSet') return !asked.is && was !== undefined && was === wanted;
      return (operator === '$set' || operator === '$unset') && isOtherState(asked.is, was, wanted, typeof asked.value === 'boolean' ? 'bool' : '');
    })));
  }
}

/** The one place where a write surely goes. */
function sureOf([only, ...more]: Target[]): Step[] | null {
  return only && !more.length && !only.mayLack && only.steps.every((step) => typeof step === 'string' || 'id' in step) ? only.steps as Step[] : null;
}
