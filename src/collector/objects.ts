import type { Catalog, CatalogColumn, CellChanges, Models, ObjectsEvent, RowKey, Scalar, Seen } from '../shared/protocol.js';
import { isOtherState, tablesOf } from './cells.js';
import type { Table, Text } from './cells.js';
import { isKeptAs, storedText } from './stored.js';

type Row = Record<string, unknown>;
type Field = Models[string]['fields'][number];
interface Column { field: Field; column: CatalogColumn }
/** Where the rows of a model live. `complete`: the catalog has its table and every column. */
interface Place { table: Table | null; columns: Column[]; relations: Field[]; names: Set<string>; complete: boolean }

const WRITES = /^(create|update|upsert|delete)/;
const NO_CELLS = new Set(['aggregate', 'count', 'groupBy', 'queryRaw']);
const COMPUTES = ['increment', 'decrement', 'multiply', 'divide', 'push'];

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);
const isScalar = (value: unknown): value is Scalar => value === null || ['string', 'number', 'boolean'].includes(typeof value);
const rowsOf = (value: unknown): Row[] => (Array.isArray(value) ? value : [value]).filter(isRow);
/** Whether `data` names a field. `Prisma.skip` arrives as an object without anything in it. */
const names = (data: Row, name: string) => Object.hasOwn(data, name) && data[name] !== undefined && !(isRow(data[name]) && !Object.keys(data[name]).length);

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
      if (action === 'executeRaw' && !error) this.toUnknownTable(typeof result === 'number' ? result : null);
      return;
    }
    const place = this.place(model), isWrite = WRITES.test(action);
    // `prisma.order.delete(…).user()` gives a row of another model than the one it writes, and the arguments of the write are not here.
    const chained = action === 'create' ? !isRow(args.data) : ['update', 'upsert', 'delete'].includes(action) && !isRow(args.where);
    if (error) {
      if (!isWrite || error.code !== 'P2025') return;
      if (chained) this.toUnknownTable(0); else this.toTable(place, 0, this.written(place, args), args);
    } else if (chained) {
      this.toUnknownTable(null);
      this.read(place, result, args, true);
    } else if (isWrite) this.write(place, args);
    else if (action.startsWith('find')) this.read(place, result, args, false);
    else if (!NO_CELLS.has(action)) this.toTable(place, null, null, args);
  }

  isComplete(): boolean {
    return [...this.places.values()].every((place) => place.complete);
  }

  private write(place: Place, args: Row): void {
    const { action, result, truncated } = this.event, row = isRow(result) ? result : null;
    const count = typeof row?.count === 'number' ? row.count : null;
    if (!place.table) {
      this.toUnknownTable(truncated ? null : count ?? (Array.isArray(result) ? result.length : 1));
      for (const data of [args.data, args.create, args.update]) for (const one of rowsOf(data)) this.nested(place, one, null, false);
    } else if (action === 'createMany') this.toTable(place, count, this.allColumns(place), args);
    else if (action === 'updateMany' || action === 'deleteMany') {
      if (count !== 1 || !this.key(place, null, args)) this.toTable(place, count, this.written(place, args), args);
      else if (action === 'updateMany') this.update(place, args, null);
      else this.remove(place, args, null);
    } else if (action === 'create') this.create(place, isRow(args.data) ? args.data : {}, row);
    else if (action === 'update') this.update(place, args, row);
    else if (action === 'upsert') this.upsert(place, args, row);
    else if (action === 'delete') this.remove(place, args, row);
    else if (!Array.isArray(result)) this.toTable(place, null, null, args);
    else {
      const rows = rowsOf(result), isNew = action.startsWith('create'), known = rows.filter((one) => this.key(place, one, isNew ? {} : args));
      for (const one of known) if (isNew) this.create(place, {}, one); else this.update(place, args, one);
      if (truncated || !rows.length || known.length < rows.length) this.toTable(place, truncated ? null : rows.length - known.length, this.written(place, args), args);
    }
    // `updateMany` and its like only give a number back.
    if (count === null) this.read(place, result, action === 'upsert' ? { where: args.where, data: args.update } : args, true);
  }

  private create(place: Place, data: Row, row: Row | null): void {
    const key = this.key(place, row, { data });
    if (!key) this.toTable(place, 1, this.allColumns(place), {});
    else for (const column of place.table?.columns ?? []) {
      const field = place.columns.find((one) => one.column === column)?.field;
      const isKnown = field !== undefined && (isScalar(row?.[field.name]) || names(data, field.name));
      this.cell(place, key, column, field, field && given(data, field).value, row, isKnown ? 'literal' : 'computed');
    }
    this.nested(place, data, row, true);
  }

  private update(place: Place, args: Row, row: Row | null): void {
    const data = isRow(args.data) ? args.data : {}, sets = this.sets(place, data), key = this.key(place, row, args);
    if (key) for (const { field, column } of sets) this.cell(place, key, column, field, given(data, field).value, row, given(data, field).how);
    else if (sets.length) this.toTable(place, 1, this.written(place, args), args);
    this.nested(place, data, row, false);
  }

  /** The row may be new, so for sure only the columns in `update` are written, and with a known value only if `create` gives the same. */
  private upsert(place: Place, args: Row, row: Row | null): void {
    const update = isRow(args.update) ? args.update : {}, create = isRow(args.create) ? args.create : {};
    const sets = this.sets(place, update), key = this.key(place, row, { where: args.where, data: update });
    if (key) for (const { field, column } of sets) {
      const { value, how } = given(update, field), other = given(create, field);
      this.cell(place, key, column, field, other.how === 'literal' && other.value === value ? value : undefined, row, how);
    } else if (sets.length) this.toTable(place, 1, sets.map(({ column }) => column.column), args);
    const others = this.allColumns(place)?.filter((name) => !sets.some(({ column }) => column.column === name)) ?? null;
    if (others?.length !== 0) this.toTable(place, null, others, args);
    for (const data of [create, update]) this.nested(place, data, null, false, false);
  }

  private remove(place: Place, args: Row, row: Row | null): void {
    const key = this.key(place, row, args);
    if (!key) return this.toTable(place, 1, null, args);
    for (const { column } of place.table?.columns ?? []) {
      this.changes.writes.push({ ...this.seen, cell: { ...place.table!.name, key, column }, value: undefined, stored: undefined, how: 'deleted', ranAt: this.event.at });
    }
  }

  /** Writes to other models inside `data`. Of what came back, only rows below a new row are surely new too. `ran`: false if perhaps none of it happened. */
  private nested(place: Place, data: Row, row: Row | null, isNew: boolean, ran = true): void {
    for (const field of place.relations) {
      const operations = data[field.name];
      if (!isRow(operations)) continue;
      const related = this.place(field.type), { create, createMany, ...others } = operations;
      const many = isRow(createMany) ? createMany : {}, made = [...rowsOf(create), ...rowsOf(many.data)];
      const back = isNew && !Object.keys(others).length ? rowsOf(row?.[field.name]) : [];
      for (const one of back) this.create(related, {}, one);
      const isCounted = ran && many.skipDuplicates !== true && !this.event.truncated;
      if (made.length > back.length) this.toTable(related, isCounted ? made.length - back.length : null, this.allColumns(related), {});
      for (const one of made) this.nested(related, one, null, true, ran);
      for (const [name, value] of Object.entries(others)) {
        if (name === 'update' || name === 'updateMany') {
          const changed = rowsOf(value).map((one) => isRow(one.data) ? one.data : one);
          this.toTable(related, null, changed.flatMap((one) => this.sets(related, one).map(({ column }) => column.column)), {});
          for (const one of changed) this.nested(related, one, null, false, ran);
        } else if (name === 'upsert' || name === 'connectOrCreate') this.toTable(related, null, this.allColumns(related), {});
        else if (name.startsWith('delete')) this.toTable(related, null, null, {});
        // `connect`, `disconnect` and `set` only change a foreign key, and the models do not say which column that is.
        else if (!isNew) this.toTable(place, null, [], {});
      }
    }
  }

  /** `rounded`: the rows came through JSON, where JavaScript rounds long numbers. */
  private read(place: Place, result: unknown, args: Row, fromWrite: boolean, rounded = false): void {
    for (const row of rowsOf(result)) {
      const key = this.key(place, row, args, rounded);
      const keyNames = key ? Object.fromEntries(place.columns.filter(({ column }) => column.primaryKey).map(({ field, column }) => [column.column, field.name])) : {};
      for (const { field, column } of place.table ? place.columns : []) {
        const value = row[field.name];
        const stored = isScalar(value) ? this.text(value, field, column, rounded) : undefined;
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
    const stored = field && value !== undefined && (isScalar(back) || isKeptAs(value, column.type)) ? this.text(value, field, column) : undefined;
    this.changes.writes.push({ ...this.seen, cell: { ...place.table!.name, key, column: column.column }, value, stored, how, ranAt: this.event.at });
  }

  /** The key of a row: from the result, else from the values it was given, else from `where`. */
  private key(place: Place, row: Row | null, { data, where }: Row, rounded = false): RowKey | null {
    const key: RowKey = {};
    for (const column of place.table?.key ?? []) {
      const field = place.columns.find((one) => one.column === column)?.field;
      if (!field) return null;
      const back = row?.[field.name], said = isRow(data) && names(data, field.name) ? given(data, field).value : equal(place, where, field.name);
      const value = isScalar(back) ? back : said, text = isScalar(value) ? this.text(value, field, column, rounded) : undefined;
      if (text === null || text === undefined) return null;
      key[column.column] = text;
    }
    return place.table?.key.length ? key : null;
  }

  private text(value: Scalar, { type: kind, labels }: Field, { type }: CatalogColumn, rounded = false): Text {
    if (value === null) return null;
    if (type === 'enum') return labels?.[String(value)] ?? String(value);
    if (rounded && (type === 'int8' ? !Number.isSafeInteger(Number(value)) : type === 'numeric' && String(value).replace(/^0+|\D/g, '').length > 15)) return undefined;
    if (this.event.via === 'drizzle') return storedText(value, type, this.catalog.timeZone);
    // Prisma gives money without its sign and a `timetz` without its zone.
    if (type === 'money' || type === 'timetz') return undefined;
    const at = kind === 'DateTime' ? Date.parse(String(value)) : null;
    if (Number.isNaN(at)) return undefined;
    // A text in `data` can have any offset, Prisma writes it in UTC.
    return storedText(at === null ? value : new Date(at).toISOString(), type, this.catalog.timeZone);
  }

  private toTable(place: Place, rows: number | null, columns: string[] | null, args: Row): void {
    this.changes.tableWrites.push({ ...this.seen, table: place.table?.name ?? null, columns: place.table && columns, rows, zeroIsFine: this.zeroIsFine(place, args),
      key: this.key(place, null, { where: args.where }) });
  }

  private toUnknownTable(rows: number | null): void {
    this.changes.tableWrites.push({ ...this.seen, table: null, columns: null, rows, zeroIsFine: rows !== 0 || this.event.model === null, key: null });
  }

  private zeroIsFine(place: Place, { where, data, skipDuplicates }: Row): boolean {
    const { action } = this.event;
    if (action.startsWith('create')) return skipDuplicates === true;
    if (action === 'delete') return false;
    if (action === 'deleteMany') return !place.table?.key.length || !place.table.key.every((column) => {
      const field = place.columns.find((one) => one.column === column)?.field;
      return field && equal(place, where, field.name) !== undefined;
    });
    if (!action.startsWith('update')) return true;
    return isRow(data) && asked(where, false).some(({ name, is, value }) => {
      const set = place.columns.find(({ field }) => field.name === name && names(data, name));
      if (!set || !isScalar(value)) return false;
      const { value: wanted } = given(data, set.field);
      return isOtherState(is, this.text(value, set.field, set.column), wanted === undefined ? undefined : this.text(wanted, set.field, set.column), set.column.type);
    });
  }

  /** The columns an update writes. Prisma also sets the `@updatedAt` field; the models do not mark it, so it is known by its name. */
  private sets(place: Place, data: Row): Column[] {
    const named = place.columns.filter(({ field }) => names(data, field.name));
    const own = place.columns.filter((one) => one.field.type === 'DateTime' && /^(last_?)?(updated|modified)/i.test(one.field.name) && !named.includes(one));
    return named.length ? [...named, ...own] : [];
  }

  private written(place: Place, { data }: Row): string[] | null {
    if (this.event.action.startsWith('create')) return this.allColumns(place);
    return isRow(data) && place.table ? this.sets(place, data).map(({ column }) => column.column) : null;
  }

  private allColumns(place: Place): string[] | null {
    return place.table?.columns.map((column) => column.column) ?? null;
  }

  private place(model: string): Place {
    const found = this.places.get(model);
    if (found) return found;
    const { schema = null, table: name = '', fields = [] } = this.models[model] ?? {};
    const table = tablesOf(this.catalog).find({ schema, table: name }), relations = fields.filter((field) => field.kind === 'object');
    const columns = fields.flatMap((field) => {
      const column = field.kind === 'object' ? undefined : table?.columns.find((one) => one.column === field.column);
      return column ? [{ field, column }] : [];
    });
    const place = { table, columns, relations, names: new Set(fields.map((field) => field.name)), complete: table !== null && columns.length + relations.length === fields.length };
    this.places.set(model, place);
    return place;
  }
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
