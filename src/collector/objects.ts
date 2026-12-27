import type { Catalog, CatalogColumn, CellChanges, Models, ObjectsEvent, RowKey, Scalar, Seen, TableWrite } from '../shared/protocol.js';
import { computedFrom, isOtherState, tablesOf } from './cells.js';
import type { Table, Text } from './cells.js';
import { heldText, isRounded, storedText } from './stored.js';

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
      if (!isWrite || error.code !== 'P2025') return;
      if (chained) this.toUnknownTable(hidden, 0); else this.toTable(place, howOf(action), 0, this.columnsOf(place, args.data, 0), args);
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
    const { action, result, truncated } = this.event, row = isRow(result) ? result : null;
    const count = typeof row?.count === 'number' ? row.count : null;
    if (!place.table) {
      this.toUnknownTable(howOf(action), truncated ? null : count ?? (Array.isArray(result) ? result.length : 1));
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
    else if (!Array.isArray(result)) this.toTable(place, howOf(action), null, null, args);
    else {
      const rows = rowsOf(result), isNew = action.startsWith('create'), known = rows.filter((one) => this.key(place, one, isNew ? {} : args));
      for (const one of known) if (isNew) this.create(place, {}, one); else this.update(place, args, one);
      if (truncated || !rows.length || known.length < rows.length) this.manyRows(place, truncated ? null : rows.length - known.length, args);
    }
    // `updateMany` and its like only give a number back.
    if (count === null) this.read(place, result, action === 'upsert' ? this.sameKey(place, args) : args, true);
  }

  /** A write to rows that are not known. */
  private manyRows(place: Place, rows: number | null, args: Row): void {
    const how = howOf(this.event.action), isNew = how === 'insert';
    this.toTable(place, how, rows, isNew ? this.allColumns(place) : this.columnsOf(place, args.data, rows), args);
    if (!isNew && rows !== 0) this.unnamed(place, args.data, null);
  }

  private create(place: Place, data: Row, row: Row | null): void {
    const key = this.key(place, row, { data });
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
      for (const { field, column } of sets) this.cell(place, key, column, field, given(data, field).value, row, given(data, field).how);
      this.generated(place, key, sets, row);
    } else if (sets.length) this.toTable(place, 'change', 1, this.columnsOf(place, data), args);
    this.unnamed(place, data, key, row);
    this.nested(place, data, row, false, true, key);
  }

  /** The row may be new, so for sure only the columns in `update` are written, and with a known value only if `create` gives the same. */
  private upsert(place: Place, args: Row, row: Row | null): void {
    const update = isRow(args.update) ? args.update : {}, create = isRow(args.create) ? args.create : {};
    const sets = this.sets(place, update), key = this.key(place, row, this.sameKey(place, args)), written = this.columnsOf(place, update);
    if (key) {
      for (const { field, column } of sets) {
        const { value, how } = given(update, field), other = given(create, field);
        this.cell(place, key, column, field, other.how === 'literal' && other.value === value ? value : undefined, row, how);
      }
      this.generated(place, key, sets, row);
    } else if (sets.length) this.toTable(place, 'change', 1, written, {});
    // In a new row a time without a value is null.
    const isOld = ({ field, column }: Column) => isTime(field, column) && !names(create, field.name) && row?.[field.name] !== null && this.isOld(row?.[field.name], column);
    const old = place.table?.triggered ? [] : place.columns.filter(isOld);
    const others = this.allColumns(place)?.filter((name) => !written?.includes(name) && !old.some(({ column }) => column.column === name)) ?? null;
    if (others?.length !== 0) this.toTable(place, 'change', null, others, {}, key);
    this.nested(place, create, null, true, false, key);
    this.nested(place, update, null, false, false, key);
  }

  /** The values that name the row of an upsert, if a new row and one that was there have the same key. A new one may get its key from the database. */
  private sameKey(place: Place, { where, update, create }: Row): Row {
    const before = this.key(place, null, { where, data: update }), made = this.key(place, null, { data: create });
    return before && JSON.stringify(before) === JSON.stringify(made) ? { data: create } : {};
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

  /** What an update may write without naming it: any column if the table has a trigger, else the times and what is computed from them. */
  private unnamed(place: Place, data: unknown, key: RowKey | null, row: Row | null = null): void {
    const written = isRow(data) ? this.written(place, data) : [];
    const others = (place.table?.triggered ? this.allColumns(place) : this.changedWith(place, [], row))?.filter((name) => !written.includes(name)) ?? [];
    if (written.length && others.length) this.toTable(place, 'change', null, others, {}, key);
  }

  /** The times of a row that Prisma may have set by itself: one of them can be the `@updatedAt` field, which the models do not mark. */
  private times(place: Place, row: Row | null): string[] {
    return place.columns.filter(({ field, column }) => isTime(field, column) && !this.isOld(row?.[field.name], column)).map(({ column }) => column.column);
  }

  /** Whether a time came back that is not of this moment, so Prisma has not set it in this write. */
  private isOld(value: unknown, { type }: CatalogColumn): boolean {
    return value === null || Math.abs(Date.parse(String(value)) - this.event.at) > (type === 'date' ? DAY : MINUTE);
  }

  /** The columns that an UPDATE of these ones may change: also the times, and what is computed from all of them. Null: not known. */
  private changedWith(place: Place, columns: string[] | null, row: Row | null = null): string[] | null {
    if (!columns || !place.table || place.table.triggered) return null;
    const all = [...columns, ...this.times(place, row)];
    return [...new Set([...all, ...computedFrom(place.table, all)])];
  }

  /**
   * Writes to other models inside `data`. Of what came back, only rows below a new row are surely new too. `ran`: false if perhaps none of it happened.
   * `key`: of the row that `data` is for, if it was there before.
   */
  private nested(place: Place, data: Row, row: Row | null, isNew: boolean, ran = true, key: RowKey | null = null): void {
    for (const field of place.relations) {
      const operations = data[field.name];
      if (!isRow(operations)) continue;
      const related = this.place(field.type), { create, createMany, ...others } = operations, { here, there } = foreignKey(place, field, related);
      const many = isRow(createMany) ? createMany : {}, made = [...rowsOf(create), ...rowsOf(many.data)];
      const back = isNew && !Object.keys(others).length ? rowsOf(row?.[field.name]) : [];
      for (const one of back) this.create(related, {}, one);
      const isCounted = ran && many.skipDuplicates !== true && !this.event.truncated;
      if (made.length > back.length) this.toTable(related, 'insert', isCounted ? made.length - back.length : null, this.allColumns(related), {});
      for (const one of made) this.nested(related, one, null, true, ran);
      for (const [name, value] of Object.entries(others)) {
        const rows = rowsOf(value), [first] = rows;
        // If it is only one row. `set` also lets go of rows that it does not name.
        const where = rows.length !== 1 || name === 'set' ? undefined : name === 'connectOrCreate' ? first!.where : first;
        if (name === 'update' || name === 'updateMany') for (const one of rows) {
          const changes = isRow(one.data) ? one.data : one, columns = this.columnsOf(related, changes);
          if (columns?.length !== 0) this.toTable(related, 'change', null, this.changedWith(related, columns), { where: one.where });
          this.nested(related, changes, null, false, ran);
        } else if (name === 'upsert' || name === 'connectOrCreate') {
          this.toTable(related, name === 'upsert' ? 'change' : 'insert', null, this.allColumns(related), {});
          for (const one of rows) for (const [inner, isMade] of [[one.create, true], [one.update, false]] as const) if (isRow(inner)) this.nested(related, inner, null, isMade, false);
        }
        else if (name.startsWith('delete')) this.toTable(related, 'delete', null, null, { where });
        // These only change the foreign key.
        if (/connect|^set$/.test(name) && there?.length !== 0) this.toTable(related, 'change', null, this.changedWith(related, there), { where });
      }
      // In a relation of one to one the child that was there loses its parent. The models do not say which ones are lists.
      const isOne = [create, others.connect, others.connectOrCreate].some(isRow) && !Array.isArray(row?.[field.name]);
      if (isOne && !isNew && there?.length) this.toTable(related, 'change', null, there, {});
      // A list means that the key is in the other table.
      const isMoved = Object.entries(operations).some(([name, value]) => !/^update|Many$/.test(name) && !Array.isArray(value));
      if (isMoved && !isNew && place.table && here?.length !== 0) this.toTable(place, 'change', null, this.changedWith(place, here, row), {}, key);
    }
  }

  /** `rounded`: the rows came through JSON, where JavaScript rounds long numbers. */
  private read(place: Place, result: unknown, args: Row, fromWrite: boolean, rounded = false): void {
    for (const row of rowsOf(result)) {
      const key = this.key(place, row, args, rounded);
      const keyNames = key ? Object.fromEntries(place.columns.filter(({ column }) => column.primaryKey).map(({ field, column }) => [column.column, field.name])) : {};
      for (const { field, column } of place.table ? place.columns : []) {
        const value = row[field.name];
        const stored = isScalar(value) ? this.back(value, field, column, rounded) : undefined;
        if (!isScalar(value) || stored === undefined) continue;
        this.changes.reads.push({ ...this.seen, cell: { ...place.table!.name, key, column: column.column }, codeName: field.name, keyNames, value, stored, fromWrite });
      }
      for (const field of place.relations) {
        if (row[field.name]) this.read(this.place(field.type), row[field.name], {}, fromWrite, this.event.via === 'drizzle');
      }
    }
  }

  private cell(place: Place, key: RowKey, column: CatalogColumn, field: Field | undefined, said: Scalar | undefined, row: Row | null, how: 'literal' | 'computed'): void {
    const back = field && row?.[field.name], value = isScalar(back) ? back : said;
    // What a trigger made of it, only the result can tell.
    const stored = !field || value === undefined ? undefined : isScalar(back) ? this.back(back, field, column) : column.triggered ? undefined : this.held(value, field, column);
    this.changes.writes.push({ ...this.seen, cell: { ...place.table!.name, key, column: column.column }, value, stored, how, ranAt: this.event.at });
  }

  /** The key of a row: from the result, else from the values it was given, else from `where`. */
  private key(place: Place, row: Row | null, { data, where }: Row, rounded = false): RowKey | null {
    const key: RowKey = {};
    for (const column of place.table?.key ?? []) {
      const field = fieldOf(place, column);
      if (!field) return null;
      const back = row?.[field.name];
      const text = isScalar(back) ? this.back(back, field, column, rounded)
        : isRow(data) && names(data, field.name) ? this.held(given(data, field).value, field, column) : this.asked(equal(place, where, field.name), field, column);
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
    if (this.event.via === 'drizzle') return inForm(value, type, timeZone);
    // Prisma gives money without its sign and a `timetz` without its zone.
    if (type === 'money' || type === 'timetz') return undefined;
    const at = kind === 'DateTime' ? Date.parse(String(value)) : null;
    if (Number.isNaN(at)) return undefined;
    // A text in `data` can have any offset, Prisma writes it in UTC.
    return inForm(at === null ? value : new Date(at).toISOString(), type, timeZone);
  }

  private toTable(place: Place, how: How, rows: number | null, columns: string[] | null, args: Row, key = this.key(place, null, { where: args.where })): void {
    // Behind a view is another table, and a trigger can do anything instead.
    const isView = place.table?.view === true, table = isView ? null : place.table;
    this.changes.tableWrites.push({ ...this.seen, table: table?.name ?? null, columns: table && columns, rows, zeroIsFine: this.zeroIsFine(place, args), key, how: isView ? 'change' : how });
  }

  private toUnknownTable(how: How, rows: number | null): void {
    this.changes.tableWrites.push({ ...this.seen, table: null, columns: null, rows, zeroIsFine: rows !== 0 || this.event.model === null, key: null, how });
  }

  private zeroIsFine(place: Place, { where, data, skipDuplicates }: Row): boolean {
    const { action } = this.event;
    if (action.startsWith('create')) return skipDuplicates === true;
    if (action === 'delete') return false;
    if (action === 'deleteMany') return !place.table?.key.length || !place.table.key.every((column) => {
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

  /** The columns an update with this `data` writes, or would write if it had found a row. Null: not known. A trigger can change any of them. */
  private columnsOf(place: Place, data: unknown, rows: number | null = null): string[] | null {
    return !isRow(data) || !place.table || place.table.triggered && rows !== 0 ? null : this.written(place, data);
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
 * The columns of the two tables that can be the foreign key of a relation. The models do not say it, but its usual name does: `userId` belongs to `user`.
 * Null: any column.
 */
function foreignKey(place: Place, { name, type }: Field, related: Place): { here: string[] | null; there: string[] | null } {
  const plain = (one: string) => one.replaceAll('_', '').toLowerCase();
  const keys = (from: Place, relation: string, to: Place) => (to.table?.key.length !== 1 ? []
    : from.columns.filter(({ field }) => plain(field.name) === `${plain(relation)}id`).map(({ column }) => column.column));
  const own = keys(place, name, related);
  if (own.length) return { here: own, there: [] };
  const back = related.relations.filter((one) => one.type === place.model && !(type === place.model && one.name === name)).map((one) => keys(related, one.name, place));
  return back.length && back.every((one) => one.length) ? { here: [], there: back.flat() } : { here: null, there: null };
}

/** What `data` gives a field. The value is undefined if it was not kept or if it is computed. */
function given(data: Row, { name }: Field): { value: Scalar | undefined; how: 'literal' | 'computed' } {
  const said = data[name], value = isRow(said) && 'set' in said ? said.set : said;
  return { value: isScalar(value) ? value : undefined, how: said === undefined || isRow(said) && COMPUTES.some((one) => one in said) ? 'computed' : 'literal' };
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
