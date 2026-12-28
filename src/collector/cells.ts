import type { Catalog, CatalogColumn, Cell, CellChanges, ColumnName, RowKey, Scalar, Seen, SqlEvent, Stored, TableName, TableWrite, ValueForm } from '../shared/protocol.js';
import { isWrite, readSql } from './sql.js';
import type { Given, Named, Query, Sent, Statement, TableRef, Term, Write } from './sql.js';
import { heldText, inForm, isExact, isPlainCast, isRounded, isText, storedText } from './stored.js';

/** A write of more rows than this is not taken apart: the rest is one write to the table. */
export const MOST_ROWS = 200;
/** Of a write of more rows than this, what it may have changed beside the named columns is one write to the table too: a card carries every one of them. */
const MOST_NAMED = 20;

export interface Table { name: TableName; columns: CatalogColumn[]; key: CatalogColumn[]; view: boolean; triggered: number }

export type RowEvent = 'insert' | 'delete' | 'update';
const BITS: Record<RowEvent, number> = { insert: 4, delete: 8, update: 16 };
/** Whether a trigger can change or stop a row before one of these things happens to it. */
export const isTriggered = (of: { triggered: number } | null | undefined, ...events: RowEvent[]): boolean => events.some((event) => ((of?.triggered ?? 0) & BITS[event]) !== 0);

/** The tables of a catalog, by name and by id. */
export class Tables {
  private readonly byId = new Map<number, Table>();
  private readonly byName = new Map<string, Table>();
  private readonly inAnyCase = new Map<string, Table | null>();                        // of MySQL and SQLite. Null: two names differ only in it

  constructor(private readonly catalog: Catalog) {
    for (const column of catalog.columns) {
      const name = JSON.stringify([column.schema, column.table]);
      const { view = false, triggered = 0 } = column;
      const table = this.byName.get(name) ?? { name: { db: catalog.identity, schema: column.schema, table: column.table }, columns: [], key: [], view, triggered };
      table.columns.push(column);
      if (column.primaryKey) table.key.push(column);
      this.byName.set(name, table);
      this.byId.set(column.tableId, table);
    }
    for (const { columns } of this.byName.values()) columns.sort((a, b) => a.columnId - b.columnId);
    if (catalog.dialect) for (const [name, table] of this.byName) this.inAnyCase.set(name.toLowerCase(), this.inAnyCase.has(name.toLowerCase()) ? null : table);
  }

  /** Without a schema: the first one on the search path that has the table. */
  find({ schema, table }: TableRef): Table | null {
    for (const place of schema === null ? this.catalog.searchPath : [schema]) {
      const name = JSON.stringify([place, table]), found = this.byName.get(name) ?? this.inAnyCase.get(name.toLowerCase());
      if (found) return found;
    }
    return null;
  }

  /** The column with this name. Only Postgres tells `Name` from `name`. */
  column(table: Table | null | undefined, name: string): CatalogColumn | undefined {
    return table?.columns.find(({ column }) => column === name || this.catalog.dialect !== undefined && column.toLowerCase() === name.toLowerCase());
  }

  withId(tableId: number): Table | undefined {
    return this.byId.get(tableId);
  }
}

/** The columns that Postgres computes from one of these. */
export function computedFrom(table: Table | null, names: string[]): string[] {
  return table?.columns.filter(({ generated }) => generated?.some((name) => names.includes(name))).map(({ column }) => column) ?? [];
}

const known = new WeakMap<Catalog, Tables>();

export function tablesOf(catalog: Catalog): Tables {
  const tables = known.get(catalog) ?? new Tables(catalog);
  known.set(catalog, tables);
  return tables;
}

/** What a query read and wrote, cell by cell. */
export async function sqlCells(event: SqlEvent, catalog: Catalog): Promise<CellChanges> {
  if (event.error) return { reads: [], writes: [], tableWrites: [] };
  const query = await readSql(event), cells = new SqlCells(event, query, catalog);
  if (!query) return cells.unreadable();
  const { statements: [first, ...more], inWith } = query;
  for (const write of inWith) cells.uncounted(write);
  if (first && !more.length) return cells.statement(first);
  // Several statements: which of them the result belongs to and how many rows each one changed is not known.
  for (const statement of query.statements) if (isWrite(statement)) cells.uncounted(statement);
  return cells.statement({ verb: 'select', tables: new Map(), only: null, equalities: [],
    sources: query.statements.flatMap((statement) => statement.sources.map((source) => ({ ...source, written: isWrite(statement) }))) });
}

/** Whether the query writes, also when the database refused it. */
export async function isSqlWrite(sent: Sent): Promise<boolean> {
  const query = await readSql(sent);
  return query ? query.inWith.length > 0 || query.statements.some(isWrite) : looksLikeWrite(sent.text);
}

/** Whether the catalog has every table and column that the query brings values from or writes to. If not, it is older than they are. */
export async function sqlIsKnown(event: SqlEvent, catalog: Catalog): Promise<boolean> {
  if (event.error) return true;
  const query = await readSql(event);
  return new SqlCells(event, query, catalog).isKnown(query ? [...query.inWith, ...query.statements.filter(isWrite)] : []);
}

/** Postgres gives its own tables smaller ids; the catalog does not have them. */
const FIRST_OWN_ID = 16_384;
/** Where MySQL and SQLite keep theirs. */
const isOfDatabase = ({ schema, table }: TableRef): boolean => /^(?:information_schema|performance_schema|mysql|sys)$/i.test(schema ?? '') || /^sqlite_/i.test(table);

const looksLikeWrite = (text: string) => /^\s*(insert|update|delete|merge|replace)\b/i.test(text);
const isGiven = (term: Term | undefined): term is Given => typeof term === 'object' && 'casts' in term;
const isKept = (value: Stored | undefined): value is Scalar => value === null || value !== undefined && typeof value !== 'object';

interface Field { index: number; table: Table; column: CatalogColumn; codeName: string; as?: ValueForm }
export type Text = string | null | undefined;                  // undefined: it cannot be told

class SqlCells {
  readonly changes: CellChanges = { reads: [], writes: [], tableWrites: [] };
  private readonly seen: Seen;
  private readonly tables: Tables;
  private readonly timeZone: string | null;
  private readonly fields: Field[];                          // the result columns that are a column of a table
  private readonly named: Set<Table | null>;                 // the tables that the text names with their schema
  private count: number | null;                              // of the rows a write changed

  constructor(private readonly event: SqlEvent, query: Query | null, catalog: Catalog) {
    const tables = tablesOf(catalog);
    this.seen = { requestId: event.requestId, site: event.site, at: event.at };
    this.tables = tables;
    this.timeZone = catalog.timeZone;
    this.count = event.rowCount;
    this.fields = event.fields.flatMap(({ name, codeName, tableId, columnId, from, as }, index) => {
      const table = from ? tables.find(from) : tables.withId(tableId), column = from ? tables.column(table, from.column) : table?.columns.find((one) => one.columnId === columnId);
      return table && column ? [{ index, table, column, codeName: codeName ?? name, ...(as && { as }) }] : [];
    });
    const sources = [...query?.statements ?? [], ...query?.inWith ?? []].flatMap((statement) => statement.sources);
    this.named = new Set(sources.filter(({ schema }) => schema !== null).map((ref) => tables.find(ref)));
  }

  isKnown(writes: Write[]): boolean {
    const has = (from: ColumnName): boolean => isOfDatabase(from) || this.tables.column(this.tables.find(from), from.column) !== undefined;
    return this.event.fields.every(({ tableId, columnId, from }) => from ? has(from) : tableId < FIRST_OWN_ID || this.tables.withId(tableId)?.columns.some((one) => one.columnId === columnId))
      && writes.every(({ target, columns, sets }) => {
        const table = target && this.find(target);
        if (!target || !table) return !target || target.schema === null && this.event.ownPath === true;           // there a newer catalog says no more
        return [...columns ?? [], ...sets.map((set) => set.column)].every((name) => this.tables.column(table, name));
      });
  }

  unreadable(): CellChanges {
    this.read(null);
    if (looksLikeWrite(this.event.text)) {
      this.changes.tableWrites.push({ ...this.seen, table: null, columns: null, rows: this.event.rowCount, zeroIsFine: true, key: null, how: 'change' });
    }
    return this.changes;
  }

  statement(statement: Statement): CellChanges {
    this.read(statement);
    if (!isWrite(statement)) return this.changes;
    const table = this.target(statement), count = this.count ??= this.onlyOne(statement, table);
    if (!table || !count || statement.verb === 'other') {
      this.toTable(statement, table, count);
      // A trigger can keep the row that should go, and change it.
      const kept = statement.verb === 'delete' && count === 0 && isTriggered(table, 'delete') ? this.keyInWhere(statement, table, 0) : null;
      if (table && kept) this.toTable(statement, table, null, table.columns.map(({ column }) => column), kept, 'change');
    } else if (statement.verb === 'insert') this.insert(statement, table, count);
    else if (statement.verb === 'update') this.update(statement, table, count);
    else this.remove(statement, table, count);
    return this.changes;
  }

  /** `get()` of better-sqlite3 gives the first row of a write and no count. Another one there cannot be when the query names this one. */
  private onlyOne(write: Write, table: Table | null): 1 | null {
    if (this.event.dialect !== 'sqlite' || this.event.rows.length !== 1) return null;
    return write.lists?.length === 1 || table?.key.length && table.key.every((column) => this.equality(write, table, column)) ? 1 : null;
  }

  /** A write whose number of rows is not known. */
  uncounted(write: Write): void {
    this.toTable(write, this.target(write), null);
  }

  /** The table behind a name. The result says it for sure. Once the connection has changed its search path, nothing else does. */
  private find(ref: TableRef): Table | null {
    if (ref.schema !== null) return this.tables.find(ref);
    const said = new Set(this.fields.map((field) => field.table).filter((table) => table.name.table === ref.table && !this.named.has(table)));
    if (said.size === 1) return [...said][0]!;
    return this.event.ownPath ? null : this.tables.find(ref);
  }

  /** The table a write goes to. Behind a view it is another one, which the text does not name. */
  private target({ target }: Write): Table | null {
    const table = target && this.find(target);
    return table?.view ? null : table;
  }

  private read(statement: Statement | null): void {
    const write = statement !== null && isWrite(statement) ? statement : null;
    for (const table of new Set(this.fields.map((field) => field.table))) {
      const fields = this.fields.filter((field) => field.table === table), keyOf = this.keyOf(table, statement);
      const fromWrite = write !== null || statement?.sources.find((ref) => this.find(ref) === table)?.written === true;
      const nameOf = (column: CatalogColumn) => fields.find((field) => field.column === column && !this.isOther(statement, field))?.codeName ?? column.column;
      const names = Object.fromEntries(table.key.map((column) => [column.column, nameOf(column)]));
      const isMoved = write !== null && this.target(write) === table && this.isMoved(write, table);
      for (const [index, row] of this.event.rows.entries()) {
        const rowKey = keyOf(row, index);
        for (const field of fields) {
          const { column, codeName, as } = field, raw = row[field.index], stored = this.back(raw, column), value = isKept(raw) ? inForm(raw, as) : raw, isOther = this.isOther(statement, field);
          // Without the form Postgres holds, every comparison with this value would be wrong.
          if (!isKept(value) || stored === undefined) continue;
          // There is no `new.column` of a row that is gone, and no `old.column` of a new one.
          if (isOther && value === null && write?.verb !== 'update') continue;
          const key = isOther && isMoved ? null : rowKey;                                        // the old values had the old key
          this.changes.reads.push({ ...this.seen, cell: { ...table.name, key, column: column.column }, codeName, keyNames: key ? names : {}, value, stored, fromWrite, ...(as && { as }) });
        }
      }
    }
  }

  private insert(write: Write, table: Table, count: number): void {
    const updates = write.conflict?.update === true, sets = this.sets(write, table).map((set) => set.column), left = new Set<string>(), isMoved = this.isMoved(write, table);
    const keys = this.eachRow(write, table, count, write.lists?.length === count, updates && !isMoved ? sets : this.columnsOf(write, table), (key, row, index) => {
      for (const column of table.columns) {
        const inserted = this.inserted(write, table, column.column, index);
        const term = updates ? this.eitherWay(write, table, column, inserted, index) : inserted;
        if (term === 'kept') left.add(column.column);
        else this.write({ ...table.name, key, column: column.column }, column, term, row, write);
      }
    });
    if (!updates) return;
    // The row may be new, then these columns were written too.
    for (const { column } of table.columns) if (!sets.includes(column)) left.add(column);
    if (keys.length === count) this.others(write, table, keys, [...left], isMoved);
    else if (!isMoved && left.size) this.toTable(write, table, null, [...left], null);
  }

  /** What VALUES gives a column of its row `index`. When a conflict left rows out, it is not known which. */
  private inserted(write: Write, table: Table, column: string, index: number): Term {
    if (write.lists?.length !== this.count) return 'computed';
    const place = write.columns ? write.columns.indexOf(column) : table.columns.findIndex((one) => one.column === column);
    const term = write.lists?.[index]?.[place], { newId, dialect } = this.event;
    const isLeftOut = !term || isGiven(term) && (term.value === null || term.value === 0 && dialect === 'mysql');
    // Several new rows of one statement are numbered without a gap.
    if (newId !== undefined && isLeftOut && !write.conflict && this.tables.column(table, column)?.auto) return { value: String(BigInt(newId) + BigInt(index)), casts: [] };
    return term ?? 'computed';
  }

  /** What DO UPDATE leaves in a column, whether the row was there before or not. 'kept': perhaps nothing was written. */
  private eitherWay(write: Write, table: Table, column: CatalogColumn, inserted: Term, index: number): Term {
    if (column.generated) {
      const sources = table.columns.filter((one) => column.generated!.includes(one.column));
      return sources.some((one) => this.eitherWay(write, table, one, this.inserted(write, table, one.column, index), index) !== 'kept') ? 'computed' : 'kept';
    }
    const set = write.sets.find((one) => one.column === column.column)?.term ?? 'kept';
    const fromValues = typeof set === 'object' && 'excluded' in set ? set : null;
    const updated = fromValues ? this.inserted(write, table, fromValues.excluded, index) : set;
    if (updated === 'kept' || fromValues?.orKept && isGiven(updated) && updated.value === null) return 'kept';
    if (updated === inserted || !isGiven(updated)) return updated;
    if (!isGiven(inserted)) return 'computed';
    const [one, other] = [this.held(updated, column), this.held(inserted, column)];
    return one === other && (one !== undefined || updated.value === inserted.value) ? updated : { value: undefined, casts: [] };
  }

  private update(write: Write, table: Table, count: number): void {
    const sets = this.sets(write, table), hasTrigger = isTriggered(table, 'update');
    if (!sets.length && !hasTrigger) return;
    const keys = this.eachRow(write, table, count, count === 1, this.columnsOf(write, table), (key, row) => {
      for (const { column: name, term } of sets) {
        const column = table.columns.find((one) => one.column === name);
        if (column) this.write({ ...table.name, key, column: name }, column, term, row, write);
      }
    });
    if (keys.length < count) return;                         // the write to the table says all of it
    const isLost = this.isMoved(write, table) && !this.rowKey(table, (column) => this.equal(write, table, column));
    const others = isLost || hasTrigger ? table.columns.map(({ column }) => column).filter((name) => !sets.some((set) => set.column === name)) : [];
    this.others(write, table, keys, others, isLost);
  }

  /**
   * What else may have changed in the rows of a write that names all of them, so that no other row is in doubt.
   * `isLost`: they are gone under the key they had, which nobody named, and brought these columns along to the new one.
   */
  private others(write: Write, table: Table, keys: RowKey[], columns: string[], isLost: boolean): void {
    if (isLost) this.toTable(write, table, null, null, null, 'delete');
    if (columns.length) for (const key of keys.length > MOST_NAMED ? [null] : keys) this.toTable(write, table, null, columns, key);
  }

  private remove(write: Write, table: Table, count: number): void {
    this.eachRow(write, table, count, count === 1, null, (key) => {
      for (const { column } of table.columns) {
        this.changes.writes.push({ ...this.seen, cell: { ...table.name, key, column }, value: undefined, stored: undefined, how: 'deleted', ranAt: this.event.at });
      }
    });
  }

  /** Calls `each` for the rows whose key is known, and gives those keys; the others become one write to the table. `named`: the query itself can say which rows they are. */
  private eachRow(write: Write, table: Table, count: number, named: boolean, columns: string[] | null, each: (key: RowKey, row: Stored[] | null, index: number) => void): RowKey[] {
    const keyOf = this.keyOf(table, write), { rows, fields } = this.event, keys: RowKey[] = [];
    for (let index = 0; index < Math.min(count, MOST_ROWS); index++) {
      const row = fields.length ? rows[index] : null;
      if (row === undefined || row === null && !named) break;
      const key = keyOf(row, index);
      if (!key) continue;
      each(key, row, index);
      keys.push(key);
    }
    if (keys.length < count) this.toTable(write, table, count - keys.length, columns);
    return keys;
  }

  private write(cell: Cell, column: CatalogColumn, term: Term, row: Stored[] | null, write: Write): void {
    const field = row && this.fields.find((one) => one.column === column && !this.isOther(write, one));
    const events: RowEvent[] = write.verb === 'insert' ? write.conflict?.update ? ['insert', 'update'] : ['insert'] : ['update'];
    // What a trigger made of it, only the result can tell. In SQLite it comes too late for the result.
    const back = field && !(this.event.dialect === 'sqlite' && isTriggered(column, ...events)) ? row[field.index] : undefined;
    const given = isGiven(term) ? term : undefined;
    const value = isKept(back) ? back : given?.value;
    const stored = isKept(back) ? this.back(back, column) : given && !isTriggered(column, ...events) ? this.held(given, column) : undefined;
    // A row that an INSERT meets may as well be new.
    const isAdded = typeof term === 'object' && 'added' in term && stored === undefined && write.verb === 'update' && !isTriggered(column, 'update') && isExact(term.added, column);
    this.changes.writes.push({ ...this.seen, cell, value, stored, how: given ? 'literal' : 'computed', ranAt: this.event.at, ...(isAdded && { added: term.added }) });
  }

  private toTable(write: Write, table: Table | null, rows: number | null, columns = this.columnsOf(write, table, rows), key = this.keyInWhere(write, table, rows), how = this.howOf(write)): void {
    this.changes.tableWrites.push({ ...this.seen, table: table?.name ?? null, columns, rows, zeroIsFine: this.zeroIsFine(write, table), key, how });
  }

  /** Only a DELETE, and an INSERT that leaves alone the rows it meets, change no row that stays. Instead of a write to a view a trigger can do anything. */
  private howOf({ verb, target, conflict }: Write): TableWrite['how'] {
    if (conflict?.update || target && this.find(target)?.view) return 'change';
    return verb === 'insert' || verb === 'delete' ? verb : 'change';
  }

  /** The key of the row that WHERE names, unless the write has given it another one. */
  private keyInWhere(write: Write, table: Table | null, rows: number | null): RowKey | null {
    if (!table || rows !== 0 && this.isMoved(write, table) || !this.once(table, write)) return null;
    return this.rowKey(table, (column) => this.equal(write, table, column));
  }

  /** Whether SET can give a row another key than the one it had. */
  private isMoved(write: Write, table: Table): boolean {
    const sets = this.sets(write, table);
    return table.key.some((column) => {
      const term = sets.find((one) => one.column === column.column)?.term;
      if (term === undefined) return false;
      if (!write.conflict) return !this.isAsked(write, table, column, term);
      // The row that a new one met on its primary key had the key of the new one, unless that is a text in other letters.
      const isSame = typeof term === 'object' && 'excluded' in term ? term.excluded === column.column : write.lists?.length === 1 && this.said(write, table, column, 0) !== undefined;
      return !isSame || column.type === 'citext' || !isPrimaryKey(write.conflict, table);
    });
  }

  /** SET gives the column what WHERE says it is, so it stays as it was. */
  private isAsked(write: Write, table: Table, column: CatalogColumn, term: Term): boolean {
    const asked = this.equal(write, table, column);
    return asked !== undefined && asked === this.held(term, column);
  }

  /** What an UPDATE sets, and the columns that Postgres computes from these. Those can only be set to DEFAULT, which changes nothing. */
  private sets(write: Write, table: Table | null): { column: string; term: Term }[] {
    const generated = table?.columns.filter((column) => column.generated).map(({ column }) => column) ?? [];
    const sets = write.sets.filter(({ column, term }) => term !== 'kept' && !generated.includes(column));
    return [...sets, ...computedFrom(table, sets.map(({ column }) => column)).map((column) => ({ column, term: 'computed' as const }))];
  }

  /**
   * The columns a write may have changed, or would have if it had found a row. A trigger can change any of them.
   * Null: not known, as behind a view with names of its own, or the row can be gone: after a DELETE, or because it has another key now.
   */
  private columnsOf(write: Write, table: Table | null, rows: number | null = null): string[] | null {
    if (table && rows !== 0 && this.isMoved(write, table) || write.target && this.find(write.target)?.view) return null;
    if (table && (write.verb === 'insert' || write.verb === 'update' && isTriggered(table, 'update') && rows !== 0)) return table.columns.map(({ column }) => column);
    if (write.verb === 'update') return this.sets(write, table).map(({ column }) => column);
    return write.verb === 'insert' ? write.columns : null;
  }

  private zeroIsFine(write: Write, table: Table | null): boolean {
    if (write.verb === 'insert') return write.conflict !== null || write.ifMissing;
    if (write.verb === 'delete') return !table?.key.length || isTriggered(table, 'delete') || !table.key.every((column) => this.equality(write, table, column));
    return write.verb === 'other' || write.asked.some(({ column: name, is, given }) => {
      const set = write.sets.find((one) => one.column === name), column = table?.columns.find((one) => one.column === name);
      if (!set || !column) return false;
      return isOtherState(is, this.held(given, column, -1), this.held(set.term, column), column.type);
    });
  }

  private isOther(statement: Statement | null, { index }: Field): boolean {
    return statement !== null && isWrite(statement) && statement.isOther(index, this.event.fields.length);
  }

  /** Finds the key of a row: from the result, for the columns it lacks from the query. */
  private keyOf(table: Table, statement: Statement | null): (row: Stored[] | null, index: number) => RowKey | null {
    if (!statement || !this.once(table, statement)) return () => null;
    const places = new Map(table.key.map((column) => [column, this.fields.find((field) => field.column === column && !this.isOther(statement, field))?.index]));
    return (row, index) => this.rowKey(table, (column) => {
      const text = this.back(row?.[places.get(column) ?? -1], column);
      return text === undefined ? this.said(statement, table, column, index) : text;
    });
  }

  private rowKey(table: Table, textOf: (column: CatalogColumn) => Text): RowKey | null {
    const key: RowKey = {};
    for (const column of table.key) {
      const text = textOf(column);
      if (text === null || text === undefined) return null;
      key[column.column] = text;
    }
    return table.key.length ? key : null;
  }

  /** Whether the rows of this table stand in the result only once. After a self-join nobody can tell whose value it is. */
  private once(table: Table, statement: Statement): boolean {
    // SQLite names the tables behind a view, but not how often it joins them.
    if (this.event.dialect === 'sqlite' && statement.sources.some((ref) => this.find(ref)?.view)) return false;
    return statement.sources.filter((ref) => {
      const found = this.find(ref);
      return found ? found === table : ref.table === table.name.table;
    }).length <= 1;
  }

  /** What the query says about a column of its row `index`, as it is afterwards. */
  private said(statement: Statement, table: Table, column: CatalogColumn, index: number): Text {
    const write = isWrite(statement) && this.target(statement) === table ? statement : null;
    if (write?.verb === 'insert') {
      // A trigger may have written another text.
      if (isTriggered(table, 'insert') && isText(column.type)) return undefined;
      const inserted = this.inserted(write, table, column.column, index);
      if (!write.conflict?.update) return this.held(inserted, column);
      const term = this.eitherWay(write, table, column, inserted, index);
      if (isPrimaryKey(write.conflict, table) && column.type !== 'citext') return this.held(term === 'kept' ? inserted : term, column);
      // After a conflict on something else the row in the table may have another key than the one in VALUES, or the same one in other letters. Only SET can make it that one.
      // A trigger before the INSERT can give the new row, and so `excluded`, any other key, also a number.
      return term === 'kept' || isTriggered(table, 'insert') || isTriggered(table, 'update') && isText(column.type) ? undefined : this.held(term, column);
    }
    const set = write && this.sets(write, table).find((one) => one.column === column.column);
    if (!write || !set || this.isAsked(write, table, column, set.term)) return this.equal(statement, table, column);
    return isTriggered(table, 'update') && isText(column.type) ? undefined : this.held(set.term, column);
  }

  /** What WHERE says a column of this table is equal to. To `citext` other letters are equal too. */
  private equal(statement: Statement, table: Table, column: CatalogColumn): Text {
    const equality = this.equality(statement, table, column);
    return equality && column.type !== 'citext' ? this.held(equality.given, column, -1) : undefined;
  }

  private equality(statement: Statement, table: Table, column: CatalogColumn) {
    return statement.equalities.find((one) => one.column === column.column && this.tableOf(statement, one) === table);
  }

  private tableOf(statement: Statement, { schema, name }: Named): Table | null {
    const ref = name === null ? statement.only : statement.tables.get(name);
    const table = ref ? this.find(ref) : null;
    return table && (schema === null || schema === table.name.schema) ? table : null;
  }

  /** A value of the result in the form Postgres holds. */
  private back(value: Stored | undefined, { type }: CatalogColumn): Text {
    return !isKept(value) || typeof value === 'number' && isRounded(value, type) ? undefined : storedText(value, type, this.timeZone);
  }

  /** A parameter or a constant as the column holds it after it was written there. `modifier` -1: it is only compared with the column. */
  private held(term: Term, { type, modifier }: CatalogColumn, asked = modifier): Text {
    if (!isGiven(term) || term.value === undefined) return undefined;
    const { value, casts } = term;
    if (this.event.dialect === 'sqlite' && typeof value === 'number' && isText(type)) return undefined;                       // 5 from the driver is a float there, so '5.0'
    return casts.every((cast, index) => isPlainCast(cast, value, casts[index + 1] ?? type)) ? heldText(value, { type, modifier: asked }, this.timeZone) : undefined;
  }
}

/** WHERE asks for the empty or the opposite state of what the column is set to, so 0 rows mean that everything was in that state already. */
export function isOtherState(is: boolean, asked: Text, wanted: Text, type: string): boolean {
  if (asked === undefined) return false;
  if (!is) return asked === wanted;
  const isFlag = type === 'bool' || type === 'any' && [asked, wanted].every((text) => text === '0' || text === '1');
  return asked === null ? wanted !== null : isFlag && typeof wanted === 'string' && asked !== wanted;
}

/** The conflict is one of the primary key, so the row of VALUES has the key of the row in the table. */
function isPrimaryKey(conflict: NonNullable<Write['conflict']>, table: Table): boolean {
  if (conflict.constraint !== null) return conflict.constraint === `${table.name.table}_pkey`;
  return conflict.on.length === table.key.length && table.key.every((column) => conflict.on.includes(column.column));
}
