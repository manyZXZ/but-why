import type { Catalog, CatalogColumn, CellChanges, Models, ObjectsEvent, RowKey, Scalar, Seen, TableWrite } from '../shared/protocol.js';
import { isNotFound } from '../shared/rules.js';
import { computedFrom, isOtherState, isTriggered, MOST_ROWS, tablesOf } from './cells.js';
import type { RowEvent, Table, Text } from './cells.js';
import { amountOf, formOf, heldText, isExact, isRounded, isText, outOfForm, storedText } from './stored.js';

type Row = Record<string, unknown>;
type Field = Models[string]['fields'][number];
type How = TableWrite['how'];
interface Column { field: Field; column: CatalogColumn }
/** Where the rows of a model live. `complete`: the catalog has its table and every column. */
interface Place { model: string; table: Table | null; columns: Column[]; relations: Field[]; names: Set<string>; complete: boolean }

const WRITES = /^(create|update|upsert|delete)/;
const NO_CELLS = new Set(['aggregate', 'count', 'groupBy', 'queryRaw']);
const COMPUTES = ['increment', 'decrement', 'multiply', 'divide', 'push'];
const MINUTE = 60_000, DAY = 86_400_000;

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);
const isScalar = (value: unknown): value is Scalar => value === null || ['string', 'number', 'boolean'].includes(typeof value);
const rowsOf = (value: unknown): Row[] => (Array.isArray(value) ? value : [value]).filter(isRow);
/** Whether `data` names a field. `Prisma.skip` arrives as an object without anything in it. */
const names = (data: Row, name: string) => Object.hasOwn(data, name) && data[name] !== undefined && !(isRow(data[name]) && !Object.keys(data[name]).length);
/** What an operation, also a nested one, does to the rows of its own model. */
const howOf = (action: string): How => (action.startsWith('create') ? 'insert' : action.startsWith('delete') ? 'delete' : 'change');

/** What an operation of Prisma or a relational query of Drizzle read and wrote, cell by cell. */
export function objectCells(event: ObjectsEvent, models: Models, catalog: Catalog): CellChanges {
  return new ObjectCells(event, models, catalog).changes;
}

/** Whether the operation writes, also when the database refused it. */
export function isObjectWrite({ action }: Pick<ObjectsEvent, 'action'>): boolean {
  return WRITES.test(action) || action === 'executeRaw';
}

/** Whether the catalog has every table and column of the models in this operation. If not, it is older than they are. */
export function objectsAreKnown(event: ObjectsEvent, models: Models, catalog: Catalog): boolean {
  return new ObjectCells(event, models, catalog).isComplete();
}

class ObjectCells {
  readonly changes: CellChanges = { reads: [], writes: [], tableWrites: [] };
  private readonly seen: Seen;
  private readonly places = new Map<string, Place>();

  constructor(private readonly event: ObjectsEvent, private readonly models: Models, private readonly catalog: Catalog) {
    const { requestId, site, at, action, model, result, error } = event;
    this.seen = { requestId, site, at };
    const args = isRow(event.args) ? event.args : {};
    if (model === null) {
      if (action === 'executeRaw' && !error) this.toUnknownTable('change', typeof result === 'number' ? result : null);
      return;
    }
    const place = this.place(model), isWrite = WRITES.test(action);
    // `prisma.order.delete(…).user()` gives a row of another model than the one it writes, and the arguments of the write are not here.
    const chained = action === 'create' ? !isRow(args.data) : ['update', 'upsert', 'delete'].includes(action) && !isRow(args.where), hidden = action === 'delete' ? 'delete' : 'change';
    if (error) {
      if (!isWrite || !isNotFound(error.code)) return;
      if (chained) this.toUnknownTable(hidden, 0); else this.toTable(place, howOf(action), 0, this.columnsOf(place, args, 0), args);
      if (action === 'delete') this.kept(place, args);
    } else if (chained) {
      this.toUnknownTable(hidden, null);
      this.read(place, result, args, true);
    } else if (isWrite) this.write(place, args);
    else if (action.startsWith('find')) this.read(place, result, args, false);
    else if (!NO_CELLS.has(action)) this.toTable(place, 'change', null, null, args);
  }

  isComplete(): boolean {
    return [...this.places.values()].every((place) => place.complete);
  }

  private write(place: Place, args: Row): void {
    // Only these give back how many rows it were. The row of the others can have a field that is called `count`.
    const { action, result, truncated } = this.event, isCounted = action.endsWith('Many'), back = isRow(result) ? result : null;
    const row = isCounted ? null : back, count = isCounted && typeof back?.count === 'number' ? back.count : null;
    if (!place.table) {
      this.toUnknownTable(howOf(action), isCounted ? count : truncated ? null : Array.isArray(result) ? result.length : 1);
      for (const data of [args.data, args.create, args.update]) for (const one of rowsOf(data)) this.nested(place, one, null, false);
    } else if (action === 'createMany') this.toTable(place, 'insert', count, this.allColumns(place), args);
    else if (action === 'updateMany' || action === 'deleteMany') {
      if (count !== 1 || !this.key(place, null, args)) this.manyRows(place, count, args);
      else if (action === 'updateMany') this.update(place, args, null);
      else this.remove(place, args, null);
    } else if (action === 'create') this.create(place, isRow(args.data) ? args.data : {}, row);
    else if (action === 'update') this.update(place, args, row);
    else if (action === 'upsert') this.upsert(place, args, row);
    else if (action === 'delete') this.remove(place, args, row);
    else if (!Array.isArray(result)) this.manyRows(place, null, args);
    else {
      const rows = rowsOf(result), isNew = action.startsWith('create'), known = rows.filter((one) => this.key(place, one, isNew ? {} : args));
      for (const one of known) if (isNew) this.create(place, {}, one); else this.update(place, args, one);
      if (truncated || !rows.length || known.length < rows.length) this.manyRows(place, truncated ? null : rows.length - known.length, args);
    }
    if (!isCounted) this.read(place, result, action === 'upsert' ? this.sameKey(place, args) : action.startsWith('create') ? { create: args.data } : args, true);
  }

  /** A write to rows that are not known. */
  private manyRows(place: Place, rows: number | null, args: Row): void {
    const how = howOf(this.event.action), isNew = how === 'insert';
    this.toTable(place, how, rows, isNew ? this.allColumns(place) : this.columnsOf(place, args, rows), args);
    if (!isNew && rows !== 0) this.unnamed(place, args, null);
    if (how === 'delete' && rows === 0) this.kept(place, args);
  }

  /** A trigger can keep the row that should go, and change it. */
  private kept(place: Place, args: Row): void {
    const key = isTriggered(place.table, 'delete') ? this.key(place, null, args) : null;
    if (key) this.toTable(place, 'change', null, this.allColumns(place), {}, key);
  }

  private create(place: Place, data: Row, row: Row | null): void {
    const key = this.key(place, row, { create: data });
    if (!key) this.toTable(place, 'insert', 1, this.allColumns(place), {});
    else for (const column of place.table?.columns ?? []) {
      const field = fieldOf(place, column);
      const isKnown = field !== undefined && (isScalar(row?.[field.name]) || names(data, field.name));
      this.cell(place, key, column, field, field && given(data, field).value, row, isKnown ? 'literal' : 'computed');
    }
    this.nested(place, data, row, true);
  }

  private update(place: Place, args: Row, row: Row | null): void {
    const data = isRow(args.data) ? args.data : {}, sets = this.sets(place, data), key = this.key(place, row, args);
    if (key) {
      for (const { field, column } of sets) this.cell(place, key, column, field, given(data, field).value, row, given(data, field).how, addedTo(data, field));
      this.generated(place, key, sets, row);
    } else if (sets.length) this.toTable(place, 'change', 1, this.columnsOf(place, args), args);
    this.unnamed(place, args, key, row);
    this.nested(place, data, row, false, true, key);
  }

  /** The row may be new, so for sure only the columns in `update` are written, and with a known value only if `create` gives the same. */
  private upsert(place: Place, args: Row, row: Row | null): void {
    const update = isRow(args.update) ? args.update : {}, create = isRow(args.create) ? args.create : {}, change = { where: args.where, data: update };
    const sets = this.sets(place, update), key = this.key(place, row, this.sameKey(place, args)), written = this.written(place, update);
    if (key) {
      for (const { field, column } of sets) {
        const { value, how } = given(update, field), other = given(create, field);
        this.cell(place, key, column, field, other.how === 'literal' && other.value === value ? value : undefined, row, how);
      }
      this.generated(place, key, sets, row);
    } else if (sets.length) this.toTable(place, 'change', 1, this.columnsOf(place, change), {});
    // In a new row a time without a value is null.
    const isOld = ({ field, column }: Column) => isTime(field, column) && !names(create, field.name) && row?.[field.name] !== null && this.isOld(row?.[field.name], column);
    const old = isTriggered(place.table, 'insert', 'update') ? [] : place.columns.filter(isOld);
    const others = this.allColumns(place)?.filter((name) => !written.includes(name) && !old.some(({ column }) => column.column === name)) ?? null;
    this.others(place, change, key, others);
    this.nested(place, create, null, true, false, key);
    this.nested(place, update, row, false, false, key);
  }

  /** The values that name the row of an upsert, if a new row and one that was there have the same key. A new one may get its key from the database. */
  private sameKey(place: Place, { where, update, create }: Row): Row {
    const before = this.key(place, null, { where, data: update }), made = this.key(place, null, { create });
    return before && JSON.stringify(before) === JSON.stringify(made) ? { create } : {};
  }

  private remove(place: Place, args: Row, row: Row | null): void {
    const key = this.key(place, row, args);
    if (!key) return this.toTable(place, 'delete', 1, null, args);
    for (const { column } of place.table?.columns ?? []) {
      this.changes.writes.push({ ...this.seen, cell: { ...place.table!.name, key, column }, value: undefined, stored: undefined, how: 'deleted', ranAt: this.event.at });
    }
  }

  /** The columns that the database computes from the ones that were set. */
  private generated(place: Place, key: RowKey, sets: Column[], row: Row | null): void {
    const computed = computedFrom(place.table, sets.map(({ column }) => column.column));
    for (const column of place.table?.columns ?? []) if (computed.includes(column.column)) this.cell(place, key, column, fieldOf(place, column), undefined, row, 'computed');
  }

  /** What an update may write without naming it: any column if a trigger runs before it, else the times and what is computed from them. */
  private unnamed(place: Place, args: Row, key: RowKey | null, row: Row | null = null): void {
    const written = isRow(args.data) ? this.written(place, args.data) : [];
    if (written.length) this.others(place, args, key, this.changedWith(place, [], row)?.filter((name) => !written.includes(name)) ?? []);
  }

  /** The columns beside the ones that an update names. */
  private others(place: Place, args: Row, key: RowKey | null, columns: string[] | null): void {
    const isMoved = this.isMoved(place, args);
    if (isMoved && !key) return;                                                                 // the write to the table says so already
    if (isMoved && !this.key(place, null, { where: args.where })) this.moved(place, args, key!, isRow(args.data) ? this.written(place, args.data) : []);
    else if (columns?.length !== 0) this.toTable(place, 'change', null, columns, {}, key);
  }

  /** An update gave a row another key: it is gone under the one it had, which only `where` can tell, and brought the columns that were not `written` along to this one. */
  private moved(place: Place, { where }: Row, key: RowKey, written: string[]): void {
    this.toTable(place, 'delete', null, null, {}, this.key(place, null, { where }));
    const columns = this.allColumns(place)?.filter((name) => !written.includes(name));
    if (columns?.length !== 0) this.toTable(place, 'change', null, columns ?? null, {}, key);
  }

  /** The times of a row that Prisma may have set by itself: one of them can be the `@updatedAt` field, which the models do not mark. */
  private times(place: Place, row: Row | null): string[] {
    return place.columns.filter(({ field, column }) => isTime(field, column) && !this.isOld(row?.[field.name], column)).map(({ column }) => column.column);
  }

  /** Whether a time came back that is not of this moment, so Prisma has not set it in this write. */
  private isOld(value: unknown, { type }: CatalogColumn): boolean {
    return value === null || Math.abs(Date.parse(String(value)) - this.event.at) > (type === 'date' ? DAY : MINUTE);
  }

  /** The columns that an UPDATE of these ones may change: also the times, and what is computed from all of them. A trigger can change any column. Null: any, the table is not known. */
  private changedWith(place: Place, columns: string[] | null, row: Row | null = null): string[] | null {
    if (!columns || !place.table || isTriggered(place.table, 'update')) return this.allColumns(place);
    const all = [...columns, ...this.times(place, row)];
    return [...new Set([...all, ...computedFrom(place.table, all)])];
  }

  /**
   * Writes to other models inside `data`. Of what came back, only rows below a new row are surely new too. `ran`: false if perhaps none of it happened.
   * `key`: of the row that `data` is for, if it was there before.
   */
  private nested(place: Place, data: Row, row: Row | null, isNew: boolean, ran = true, key: RowKey | null = null): void {
    for (const field of place.relations) {
      const given = data[field.name];
      if (!isRow(given)) continue;
      const operations = Object.entries(given).filter(([, value]) => value !== false);           // `disconnect: false` does nothing
      const related = this.place(field.type), { create, createMany, ...others } = Object.fromEntries(operations), usual = usualKey(place, field, related), link = this.linkTable(place, related);
      const many = isRow(createMany) ? createMany : {}, made = [...rowsOf(create), ...rowsOf(many.data)];
      const back = isNew && !Object.keys(others).length ? rowsOf(row?.[field.name]) : [];
      for (const one of back) this.create(related, {}, one);
      const isCounted = ran && many.skipDuplicates !== true && !this.event.truncated;
      if (made.length > back.length) this.toTable(related, 'insert', isCounted ? made.length - back.length : null, this.allColumns(related), {});
      for (const one of made) this.nested(related, one, null, true, ran);
      for (const [name, value] of Object.entries(others)) {
        const rows = rowsOf(value), wheres = rows.length > MOST_ROWS ? [] : rows.map((one) => (name === 'connectOrCreate' ? one.where : one));
        // `set` also lets go of rows that it does not name.
        const each = name === 'set' || !wheres.length ? [...wheres, undefined] : wheres;
        if (name === 'update' || name === 'updateMany') for (const one of rows) {
          const changes = changesOf(one, related), args = { where: one.where, data: changes }, columns = changes ? this.columnsOf(related, args) : this.allColumns(related);
          const newKey = this.isMoved(related, args) ? this.key(related, null, args) : null;
          if (newKey) this.moved(related, args, newKey, []);
          else if (columns?.length !== 0) this.toTable(related, 'change', null, columns && this.changedWith(related, columns), args);
          for (const inner of changes ? [changes] : [one, one.data]) if (isRow(inner)) this.nested(related, inner, null, false, ran);
        } else if (name === 'upsert' || name === 'connectOrCreate') {
          this.toTable(related, name === 'upsert' ? 'change' : 'insert', null, this.allColumns(related), {});
          for (const one of rows) for (const [inner, isMade] of [[one.create, true], [one.update, false]] as const) if (isRow(inner)) this.nested(related, inner, null, isMade, false);
        }
        else if (name.startsWith('delete')) for (const where of each) this.toTable(related, 'delete', null, null, { where });
        // These only change the foreign key. Which column that is, the related row does not tell: it does not come back.
        if (/connect|^set$/.test(name) && !usual.here && !link) for (const where of each) {
          const named = this.key(related, null, { where });
          this.toTable(related, 'change', null, this.changedWith(related, named ? null : usual.there), {}, named);
        }
      }
      if (link && operations.some(([name]) => !name.startsWith('update'))) {
        this.changes.tableWrites.push({ ...this.seen, table: link.name, columns: link.columns.map(({ column }) => column), rows: null, zeroIsFine: true, key: null, how: 'change' });
      }
      // In a relation of one to one the child that was there loses its parent. The models do not say which ones are lists.
      const isOne = [create, others.connect, others.connectOrCreate].some(isRow) && !Array.isArray(row?.[field.name]);
      if (isOne && !isNew && usual.there) this.toTable(related, 'change', null, usual.there, {});
      // A list means that the key is in the other table.
      if (!isNew && !usual.there && !link && place.table) for (const [name, value] of operations) {
        if (!/^update|Many$/.test(name) && !Array.isArray(value)) this.toTable(place, 'change', null, this.changedWith(place, this.foreignKey(place, row, related, name, value), row), {}, key);
      }
    }
  }

  /** The table that Prisma keeps between two models with a relation of many to many, if they have no other relation: a write to that one changes nothing else. */
  private linkTable(place: Place, related: Place): Table | null {
    const isOnly = (from: Place, to: Place) => from.relations.filter(({ type }) => type === to.model).length === 1;
    if (!isOnly(place, related) || !isOnly(related, place)) return null;
    const table = `_${[place.model, related.model].sort().join('To')}`, schemas = [place, related].flatMap((one) => one.table?.name.schema ?? []);
    return schemas.map((schema) => tablesOf(this.catalog).find({ schema, table })).find((one) => one !== null) ?? null;
  }

  /** The columns of a row that hold the key of the row it was connected with, or null after `disconnect`: one of them is the foreign key. Null: it did not come back. */
  private foreignKey(place: Place, row: Row | null, related: Place, name: string, value: unknown): string[] | null {
    if (!row || !place.columns.every(({ field }) => Object.hasOwn(row, field.name))) return null;
    const isCut = name === 'disconnect' || name === 'delete';
    const args = name === 'create' ? { create: value } : { where: name === 'connect' ? value : name === 'connectOrCreate' && isRow(value) ? value.where : undefined };
    const key = isCut ? null : this.key(related, null, args);
    if (!isCut && !key) return null;
    const holds = ({ field, column }: Column) => {
      const back = row[field.name], text = isScalar(back) ? this.back(back, field, column) : undefined;
      return !column.primaryKey && related.columns.some((one) => one.column.primaryKey && one.field.type === field.type && text === (key ? key[one.column.column] : null));
    };
    const columns = place.columns.filter(holds).map(({ column }) => column.column);
    return columns.length ? columns : null;
  }

  /** `rounded`: the rows came through JSON, where JavaScript rounds long numbers. */
  private read(place: Place, result: unknown, args: Row, fromWrite: boolean, rounded = false): void {
    for (const row of rowsOf(result)) {
      const key = this.key(place, row, args, rounded);
      const keyNames = key ? Object.fromEntries(place.columns.filter(({ column }) => column.primaryKey).map(({ field, column }) => [column.column, field.name])) : {};
      for (const { field, column } of place.table ? place.columns : []) {
        const value = row[field.name], as = this.event.via === 'drizzle' ? formOf(field.type) : undefined;
        const stored = isScalar(value) ? this.back(value, field, column, rounded) : undefined;
        if (!isScalar(value) || stored === undefined) continue;
        this.changes.reads.push({ ...this.seen, cell: { ...place.table!.name, key, column: column.column }, codeName: field.name, keyNames, value, stored, fromWrite, ...(as && { as }) });
      }
      for (const field of place.relations) {
        if (row[field.name]) this.read(this.place(field.type), row[field.name], {}, fromWrite, this.event.via === 'drizzle');
      }
    }
  }

  private cell(place: Place, key: RowKey, column: CatalogColumn, field: Field | undefined, said: Scalar | undefined, row: Row | null, how: 'literal' | 'computed', added?: number): void {
    const back = field && row?.[field.name], value = isScalar(back) ? back : said;
    const { action } = this.event, events: RowEvent[] = action === 'upsert' ? ['insert', 'update'] : action === 'create' ? ['insert'] : ['update'];
    // What a trigger made of it, only the result can tell.
    const stored = !field || value === undefined ? undefined : isScalar(back) ? this.back(back, field, column) : isTriggered(column, ...events) ? undefined : this.held(value, field, column);
    this.changes.writes.push({ ...this.seen, cell: { ...place.table!.name, key, column: column.column }, value, stored, how, ranAt: this.event.at,
      ...(added !== undefined && stored === undefined && !isTriggered(column, ...events) && isExact(added, column) && { added }) });
  }

  /** The key of a row: from the result, else from the values it was given, in `create` or in `data` of an update, else from `where`. */
  private key(place: Place, row: Row | null, { where, data, create }: Row, rounded = false): RowKey | null {
    const key: RowKey = {}, values = isRow(create) ? create : isRow(data) ? data : {}, written = this.written(place, values);
    for (const column of place.table?.key ?? []) {
      const field = fieldOf(place, column);
      if (!field) return null;
      const back = row?.[field.name], asked = this.asked(equal(place, where, field.name), field, column);
      const said = written.includes(column.column) ? this.held(given(values, field).value, field, column) : asked;
      // A trigger may have written another text, but has no reason to touch the one that was there.
      const isSure = said === asked || !isText(column.type) || !isTriggered(place.table, isRow(create) ? 'insert' : 'update');
      const text = isScalar(back) ? this.back(back, field, column, rounded) : isSure ? said : undefined;
      if (text === null || text === undefined) return null;
      key[column.column] = text;
    }
    return place.table?.key.length ? key : null;
  }

  /** A value of the result in the form the database holds. */
  private back(value: Scalar, field: Field, column: CatalogColumn, rounded = false): Text {
    return rounded && isRounded(value, column.type) ? undefined : this.text(value, field, column, storedText);
  }

  /** A value of `data` as the column holds it afterwards. */
  private held(value: Scalar | undefined, field: Field, column: CatalogColumn): Text {
    if (value === undefined) return undefined;
    const held = (one: Scalar) => this.text(one, field, column, (plain, _type, timeZone) => heldText(plain, column, timeZone));
    // Prisma 5 and 6 send 16 digits of a number.
    return typeof value === 'number' && column.type === 'numeric' && held(Number(value.toPrecision(16))) !== held(value) ? undefined : held(value);
  }

  /** A value of `where`, which is only compared with the column. To `citext` other letters are equal too. */
  private asked(value: unknown, field: Field, column: CatalogColumn): Text {
    return isScalar(value) && column.type !== 'citext' ? this.held(value, field, { ...column, modifier: -1 }) : undefined;
  }

  private text(value: Scalar, { type: kind, labels }: Field, { type }: CatalogColumn, inForm: typeof storedText): Text {
    const { timeZone } = this.catalog;
    if (value === null) return inForm(null, type);
    if (type === 'enum') return labels?.[String(value)] ?? String(value);
    if (this.event.via === 'drizzle') return inForm(outOfForm(value, kind), type, timeZone);
    // Prisma gives money without its sign and a `timetz` without its zone.
    if (type === 'money' || type === 'timetz') return undefined;
    const at = kind === 'DateTime' ? Date.parse(String(value)) : null;
    if (Number.isNaN(at)) return undefined;
    // A text in `data` can have any offset, Prisma writes it in UTC.
    return inForm(at === null ? value : new Date(at).toISOString(), type, timeZone);
  }

  private toTable(place: Place, how: How, rows: number | null, columns: string[] | null, args: Row, key = this.keyInWhere(place, args, rows)): void {
    // Behind a view is another table, and a trigger can do anything instead.
    const isView = place.table?.view === true, table = isView ? null : place.table;
    this.changes.tableWrites.push({ ...this.seen, table: table?.name ?? null, columns: table && columns, rows, zeroIsFine: this.zeroIsFine(place, args), key, how: isView ? 'change' : how });
  }

  /** The key of the row that `where` names, unless the write has given it another one. */
  private keyInWhere(place: Place, args: Row, rows: number | null): RowKey | null {
    return rows !== 0 && this.isMoved(place, args) ? null : this.key(place, null, { where: args.where });
  }

  /** Whether `data` can give a row another key than the one it had. The same text as in `where` is no other key. */
  private isMoved(place: Place, { where, data }: Row): boolean {
    if (!isRow(data)) return false;
    const written = this.written(place, data);
    return place.columns.some(({ field, column }) => {
      const asked = this.asked(equal(place, where, field.name), field, column);
      return column.primaryKey && written.includes(column.column) && (asked === undefined || asked !== this.held(given(data, field).value, field, column));
    });
  }

  private toUnknownTable(how: How, rows: number | null): void {
    this.changes.tableWrites.push({ ...this.seen, table: null, columns: null, rows, zeroIsFine: rows !== 0 || this.event.model === null, key: null, how });
  }

  private zeroIsFine(place: Place, { where, data, skipDuplicates }: Row): boolean {
    const { action } = this.event;
    if (action.startsWith('create')) return skipDuplicates === true;
    if (action === 'delete') return isTriggered(place.table, 'delete');
    if (action === 'deleteMany') return !place.table?.key.length || isTriggered(place.table, 'delete') || !place.table.key.every((column) => {
      const field = fieldOf(place, column);
      return field && equal(place, where, field.name) !== undefined;
    });
    if (!action.startsWith('update')) return true;
    return isRow(data) && asked(where, false).some(({ name, is, value }) => {
      const set = place.columns.find(({ field }) => field.name === name && names(data, name));
      return set !== undefined && isOtherState(is, this.asked(value, set.field, set.column), this.held(given(data, set.field).value, set.field, set.column), set.column.type);
    });
  }

  /** The columns that `data` names. */
  private sets(place: Place, data: Row): Column[] {
    return place.columns.filter(({ field }) => names(data, field.name));
  }

  /** The columns that `data` names, and the ones that are computed from them. */
  private written(place: Place, data: Row): string[] {
    const sets = this.sets(place, data).map(({ column }) => column.column);
    return [...sets, ...computedFrom(place.table, sets)];
  }

  /** The columns an update writes, or would write if it had found a row. A trigger can change any of them. Null: not known, no update, or the row has another key now. */
  private columnsOf(place: Place, args: Row, rows: number | null = null): string[] | null {
    if (!isRow(args.data) || !place.table || rows !== 0 && this.isMoved(place, args)) return null;
    return rows !== 0 && isTriggered(place.table, 'update') ? this.allColumns(place) : this.written(place, args.data);
  }

  private allColumns(place: Place): string[] | null {
    return place.table?.columns.map((column) => column.column) ?? null;
  }

  private place(model: string): Place {
    const found = this.places.get(model);
    if (found) return found;
    const { schema = null, table: name = '', fields = [] } = this.models[model] ?? {};
    // Once the connection has changed its search path, a name without a schema tells nothing. Prisma always writes the schema.
    const isHidden = this.event.ownPath === true && this.event.via === 'drizzle' && schema === null;
    const table = isHidden ? null : tablesOf(this.catalog).find({ schema, table: name }), relations = fields.filter((field) => field.kind === 'object');
    const columns = fields.flatMap((field) => {
      const column = field.kind === 'object' ? undefined : table?.columns.find((one) => one.column === field.column);
      return column ? [{ field, column }] : [];
    });
    // Of a hidden table a newer catalog says no more.
    const complete = isHidden || table !== null && columns.length + relations.length === fields.length;
    const place = { model, table, columns, relations, names: new Set(fields.map((field) => field.name)), complete };
    this.places.set(model, place);
    return place;
  }
}

const fieldOf = (place: Place, column: CatalogColumn) => place.columns.find((one) => one.column === column)?.field;
/** Whether Prisma may set the column to the time of a write. */
const isTime = (field: Field, column: CatalogColumn) => field.type === 'DateTime' && !column.generated;

/**
 * Which of the two tables has the usual foreign key of a relation, like `userId` for `user`. The models do not say which column the key is, so the name decides only that,
 * and what may change in rows that a write does not name. Neither: the key has another name.
 */
function usualKey(place: Place, { name, type }: Field, related: Place): { here: boolean; there: string[] | null } {
  const plain = (one: string) => one.replaceAll('_', '').toLowerCase();
  const keyOf = (from: Place, relation: string) => from.columns.filter(({ field }) => plain(field.name) === `${plain(relation)}id`).map(({ column }) => column.column);
  if (keyOf(place, name).length) return { here: true, there: null };
  const back = related.relations.filter((one) => one.type === place.model && !(type === place.model && one.name === name)).map((one) => keyOf(related, one.name));
  return { here: false, there: back.length && back.every((one) => one.length) ? back.flat() : null };
}

/** What a nested `update` sets: it holds `where` and `data`, or for a single row also the fields themselves. Null: both are possible, because the model has a field that is called `data`. */
function changesOf(update: Row, { names }: Place): Row | null {
  if (!isRow(update.data)) return update;
  if (!names.has('data') || Object.hasOwn(update, 'where') && !names.has('where')) return update.data;
  return Object.keys(update).some((name) => name !== 'where' && name !== 'data') ? update : null;
}

/** What `data` gives a field. The value is undefined if it was not kept or if it is computed. */
function given(data: Row, { name }: Field): { value: Scalar | undefined; how: 'literal' | 'computed' } {
  const said = data[name], value = isRow(said) && 'set' in said ? said.set : said;
  return { value: isScalar(value) ? value : undefined, how: said === undefined || isRow(said) && COMPUTES.some((one) => one in said) ? 'computed' : 'literal' };
}

function addedTo(data: Row, { name }: Field): number | undefined {
  const said = data[name], more = isRow(said) ? amountOf(said.increment) : undefined, less = isRow(said) ? amountOf(said.decrement) : undefined;
  return more ?? (less && -less);
}

/** What `where` wants a field to be equal to: directly, in AND, or in the object that names a key of several columns. */
function equal(place: Place, where: unknown, name: string): unknown {
  if (!isRow(where)) return undefined;
  const value = where[name];
  if (isRow(value)) return 'mode' in value ? undefined : 'equals' in value ? value.equals : Array.isArray(value.in) && value.in.length === 1 ? value.in[0] : undefined;
  if (value !== undefined) return value;
  for (const [key, inner] of Object.entries(where)) {
    if (key === 'OR' || key === 'NOT' || place.names.has(key)) continue;
    for (const part of rowsOf(inner)) {
      const found = equal(place, part, name);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** The states `where` wants fields to be in. `not`: a NOT stands around it. */
function asked(where: unknown, not: boolean): { name: string; is: boolean; value: unknown }[] {
  if (!isRow(where)) return [];
  return Object.entries(where).flatMap(([name, value]) => {
    if (name === 'AND' || name === 'OR' || name === 'NOT') return rowsOf(value).flatMap((part) => asked(part, name === 'NOT' ? !not : not));
    if (!isRow(value)) return [{ name, is: !not, value }];
    if ('equals' in value) return [{ name, is: !not, value: value.equals }];
    return 'not' in value ? [{ name, is: not, value: isRow(value.not) ? value.not.equals : value.not }] : [];
  });
}
