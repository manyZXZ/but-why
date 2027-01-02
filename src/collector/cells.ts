import type { Catalog, CatalogColumn, Cell, CellChanges, ColumnName, Dialect, RowKey, Scalar, Seen, SqlEvent, Stored, TableName, TableWrite, ValueForm } from '../shared/protocol.js';
import { isSecret } from '../shared/value.js';
import { isWrite, readSql } from './sql.js';
import type { Equality, Given, Named, Query, Sent, Statement, TableRef, Term, Write } from './sql.js';
import { heldText, inForm, IS_DATE, isExact, isPlainCast, isRounded, isText, storedText } from './stored.js';

/** A write of more rows than this is not taken apart: the rest is one write to the table. */
export const MOST_ROWS = 200;
/** Of a write of more rows than this, what it may have changed beside the named columns is one write to the table too: a card carries every one of them. */
const MOST_NAMED = 20;

export interface Table { name: TableName; columns: CatalogColumn[]; key: CatalogColumn[]; view: boolean; triggered: number; onlyKey: boolean }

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
      const { view = false, triggered = 0, onlyKey = false } = column;
      const table = this.byName.get(name) ?? { name: { db: catalog.identity, schema: column.schema, table: column.table }, columns: [], key: [], view, triggered, onlyKey };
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
    return table?.columns.find(({ column }) => column === name) ?? (this.catalog.dialect && table?.columns.find(({ column }) => column.toLowerCase() === name.toLowerCase()));
  }

  /** Whether a text means this table by this name. */
  isCalled({ name: { schema, table } }: Table, name: string): boolean {
    return table === name || table.toLowerCase() === name.toLowerCase() && Boolean(this.inAnyCase.get(JSON.stringify([schema, table]).toLowerCase()));
  }

  /** A column as the catalog spells it. SQLite has three more names for the number of a row. */
  spelled(table: Table | null, name: string): string {
    const isNumber = this.catalog.dialect === 'sqlite' && table?.key.length === 1 && table.key[0]!.auto && /^(?:rowid|_rowid_|oid)$/i.test(name);
    return this.column(table, name)?.column ?? (isNumber ? table.key[0]!.column : name);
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

/** `key` alone is a word of SQL, and the name of a setting. `session_id = 120` is the number of a row, which stands in many texts by chance. */
export const isSecretWord = (name: string): boolean => isSecret(name) && !/^(?:key|anahtar)s?$/i.test(name);
export const isRowNumber = (column: string, value: string): boolean => /(?:key|id|anahtar)$/i.test(column) && /^\d{1,3}$/.test(value);

/** A filter can be the only place where the token in a link has a name. */
function rememberFilters(query: Query, secrets: Set<string>): void {
  for (const statement of [...query.inWith, ...query.statements]) for (const { column, given: { value } } of statement.equalities) {
    if (secrets.size >= 100) return;
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const text = String(value);
    if (text.length >= 3 && text.length <= 2000 && isSecretWord(column) && !isRowNumber(column, text)) secrets.add(text);
  }
}

/** What a query read and wrote, cell by cell. `isMet`: whether this very row has been read or written before, and is not gone. */
export async function sqlCells(event: SqlEvent, catalog: Catalog, isMet: IsMet = () => false, secrets?: Set<string>): Promise<CellChanges> {
  if (event.error) return { reads: [], writes: [], tableWrites: [] };
  const cells = new SqlCells(event, await readSql(event), catalog, isMet), { query } = cells;
  if (!query) return cells.unreadable();
  if (secrets) rememberFilters(query, secrets);
  const { statements: [first, ...more], inWith } = query;
  for (const write of inWith) cells.uncounted(write);
  if (first && !more.length) return cells.statement(first);
  // Several statements: which of them the result belongs to and how many rows each one changed is not known.
  for (const statement of query.statements) if (isWrite(statement)) cells.uncounted(statement);
  return cells.statement({ verb: 'select', tables: new Map(), only: null, equalities: [],
    sources: query.statements.flatMap((statement) => statement.sources.map((source) => ({ ...source, written: isWrite(statement) }))) });
}

/** Whether the query writes, also when the database refused it. */
export async function isSqlWrite(sent: Sent, secrets?: Set<string>): Promise<boolean> {
  const query = await readSql(sent);
  if (query && secrets) rememberFilters(query, secrets);
  return query ? query.inWith.length > 0 || query.statements.some(isWrite) : looksLikeWrite(sent.text);
}

/** Whether the catalog has every table and column that the query brings values from or writes to. If not, it is older than they are. */
export async function sqlIsKnown(event: SqlEvent, catalog: Catalog): Promise<boolean> {
  if (event.error) return true;
  const cells = new SqlCells(event, await readSql(event), catalog), { query } = cells;
  return cells.isKnown(query ? [...query.inWith, ...query.statements.filter(isWrite)] : []);
}

/** Postgres gives its own tables smaller ids; the catalog does not have them. */
const FIRST_OWN_ID = 16_384;
/** Where MySQL and SQLite keep theirs. */
export const isOfDatabase = ({ schema, table }: TableRef): boolean => /^(?:information_schema|performance_schema|mysql|sys)$/i.test(schema ?? '') || /^sqlite_/i.test(table);

const looksLikeWrite = (text: string) => /^(?:\s|--.*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*(insert|update|delete|merge|replace)\b/i.test(text);
/** A text that nobody writes in other letters: it has none, or a program made it, as it makes a UUID, a CUID or a Nano ID. Some programs write a UUID in capitals, and others then make small ones of them. */
const hasOneSpelling = (text: string) => /^[!-@[-`{-~]*$/.test(text) || /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(text) || /^(?=.*\d)[a-z\d]{20,}$/i.test(text) || /^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])[\w-]{21}$/.test(text);
/** Whether a column that is equal to this value holds it in the same letters. To `citext` others are equal too, and in MySQL to nearly every text. */
export const isSpelled = ({ type, anyCase, labels }: CatalogColumn, value: unknown): boolean => type !== 'citext' && (!anyCase || labels !== undefined || hasOneSpelling(String(value)));
const isGiven = (term: Term | undefined): term is Given => typeof term === 'object' && 'casts' in term;
const isKept = (value: Stored | undefined): value is Scalar => value === null || value !== undefined && typeof value !== 'object';

/** MySQL takes a time with an offset for one of that zone. A date of the app is noted in this form too, but the driver sends it without the offset. */
const HAS_OFFSET = /^(?!\d{4,}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d$).*[+-]\d\d:\d\d\s*$/;
/** With IGNORE, MySQL makes the largest number of one that is too large. */
const LARGEST: Record<string, number> = { int2: 2 ** 15, int4: 2 ** 31, int8: 2 ** 63 };

interface Field { index: number; table: Table; column: CatalogColumn; codeName: string; as?: ValueForm }
export type Text = string | null | undefined;                  // undefined: it cannot be told
type IsMet = (row: TableName & { key: RowKey }, isWrite: boolean) => boolean;

class SqlCells {
  readonly changes: CellChanges = { reads: [], writes: [], tableWrites: [] };
  readonly query: Query | null;                              // with every name as the catalog spells it
  private readonly dialect: Dialect | undefined;
  private readonly newId: string | undefined;                // MySQL says 0 when there is none
  private readonly seen: Seen;
  private readonly tables: Tables;
  private readonly timeZone: string | null;
  private readonly fields: Field[];                          // the result columns that are a column of a table
  private readonly named: Set<Table | null>;                 // the tables that the text names with their schema
  private readonly leftOut = new Map<Write, boolean>();      // whether every row of an INSERT leaves its number to the database

  constructor(private readonly event: SqlEvent, query: Query | null, catalog: Catalog, private readonly isMet: IsMet = () => false) {
    const tables = tablesOf(catalog);
    // What a query reads was there when it ran, however late the app takes the rows.
    this.seen = { requestId: event.requestId, site: event.site, at: event.ranAt ?? event.at };
    this.dialect = catalog.dialect;
    this.newId = event.newId === '0' ? undefined : event.newId;
    this.tables = tables;
    this.timeZone = catalog.timeZone;
    this.fields = event.fields.flatMap(({ name, codeName, tableId, columnId, from, as }, index) => {
      const table = from ? tables.find(from) : tables.withId(tableId), column = from ? tables.column(table, from.column) : table?.columns.find((one) => one.columnId === columnId);
      return table && column ? [{ index, table, column, codeName: codeName ?? name, ...(as && { as }) }] : [];
    });
    const sources = [...query?.statements ?? [], ...query?.inWith ?? []].flatMap((statement) => statement.sources);
    this.named = new Set(sources.filter(({ schema }) => schema !== null).map((ref) => tables.find(ref)));
    this.query = query && this.dialect ? { statements: query.statements.map((statement) => this.spelled(statement)), inWith: query.inWith.map((write) => this.spelled(write)) } : query;
  }

  /** MySQL and SQLite find a name in any letters. From here on it is the one of the catalog. */
  private spelled<One extends Statement>(statement: One): One {
    const ref = <Ref extends TableRef>(one: Ref): Ref => {
      const table = this.find(one);
      return table ? { ...one, schema: one.schema && table.name.schema, table: table.name.table } : one;
    };
    const named = ({ schema, name, ...rest }: Equality): Equality => {
      const from = name === null ? statement.only : statement.tables.get(name), table = from ? this.find(from) : null, isOwn = schema?.toLowerCase() === table?.name.schema.toLowerCase();
      return { ...rest, name, schema: schema && isOwn ? table!.name.schema : schema, column: this.tables.spelled(table, rest.column) };
    };
    const all = { ...statement, tables: new Map([...statement.tables].map(([name, one]) => [name, ref(one)])), only: statement.only && ref(statement.only),
      sources: statement.sources.map(ref), equalities: statement.equalities.map(named) };
    if (!isWrite(statement)) return all;
    const { target, columns, sets, conflict, asked } = statement, table = target && this.find(target), column = (name: string) => this.tables.spelled(table, name);
    return { ...all, target: target && ref(target), columns: columns && columns.map(column), conflict: conflict && { ...conflict, on: conflict.on.map(column) },
      sets: sets.map(({ column: name, term }) => ({ column: column(name), term: typeof term === 'object' && 'excluded' in term ? { ...term, excluded: column(term.excluded) } : term })),
      asked: asked.map((one) => ({ ...one, column: column(one.column) })) };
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
    const table = this.target(statement), count = this.countOf(statement, table);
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

  /** How many rows a write changed, or an INSERT left in the table. Null: not known. */
  private countOf(write: Write, table: Table | null): number | null {
    const { event: { rowCount, rows, even }, dialect } = this, { verb, conflict, lists } = write;
    // Who asks for one row does not hear of more.
    const isSingle = verb === 'insert' ? lists?.length === 1 : table !== null && table.key.length > 0 && table.key.every((column) => this.equality(write, table, column));
    // Of sets that change one row at most, none can make up for another. In MySQL a row that was there counts twice, and the number 5 finds '5' and '05'.
    // In SQLite many rows can have NULL in their key, and IS finds all of them.
    const isEven = even === true && verb !== 'other' && (dialect !== 'mysql' || verb === 'insert' && !conflict?.update && !conflict?.replaces)
      && (verb === 'insert' || !table?.key.some((column) => this.equality(write, table, column)?.byIs));
    if (rowCount === null) return isSingle && (isEven || rows.length === 1) ? 1 : null;
    // SQLite does not count what a trigger does in the place of a write to a view, MySQL not what TRUNCATE and CALL do.
    if (!rowCount && (dialect === 'sqlite' && !table || dialect !== undefined && verb === 'other')) return null;
    // For a new row that met another one, MySQL counts 2: if it changed that one, or took its place. For one that stayed as it was: 0 or 1.
    if (rowCount && dialect === 'mysql' && (conflict?.update || conflict?.replaces)) return lists?.length ?? (rowCount === 1 ? 1 : null);
    return rowCount;
  }

  /** Whether each row of an INSERT met one that was there, and changed it. */
  private hasMet({ conflict, lists }: Write): boolean {
    return this.dialect === 'mysql' && conflict?.update === true && lists !== null && this.event.rowCount === 2 * lists.length;
  }

  /** A write whose number of rows is not known. */
  uncounted(write: Write): void {
    this.toTable(write, this.target(write), null);
  }

  /** The table behind a name. The result says it for sure. Once the connection has changed its search path, nothing else does. */
  private find(ref: TableRef): Table | null {
    if (ref.schema !== null) return this.tables.find(ref);
    const said = new Set(this.fields.map((field) => field.table).filter((table) => this.tables.isCalled(table, ref.table) && !this.named.has(table)));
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
      if (!this.isSourceOf(statement, table)) continue;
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

  /** SQLite names the columns of one half of a UNION for the rows of both, and those behind a view, which can have such halves too. */
  private isSourceOf(statement: Statement | null, table: Table): boolean {
    if (this.dialect !== 'sqlite') return true;
    const own = statement?.sources.filter((ref) => this.find(ref) === table) ?? [];
    return own.length > 0 && !own.some(({ mixed }) => mixed);
  }

  private insert(write: Write, table: Table, count: number): void {
    const updates = write.conflict?.update === true, sets = this.sets(write, table).map((set) => set.column), left = new Set<string>(), isMoved = this.isMoved(write, table), hasMet = this.hasMet(write);
    const isNamed = write.lists?.length === count || count === 1 && this.numberOf(write, count) !== undefined;
    const keys = this.eachRow(write, table, count, isNamed, updates && !isMoved ? sets : this.columnsOf(write, table), (key, row, index) => {
      for (const column of table.columns) {
        const inserted = this.inserted(write, table, column.column, index);
        const term = updates ? this.eitherWay(write, table, column, inserted, index) : inserted;
        if (term !== 'kept') this.write({ ...table.name, key, column: column.column }, column, term, row, write);
        else if (!hasMet) left.add(column.column);
      }
    });
    // The rows it met are gone, and it does not name them. One with its own key can have had that in other letters.
    const isSameRow = table.onlyKey && keys.every((key) => table.key.every((column) => isSpelled(column, key[column.column])));
    if (write.conflict?.replaces && keys.length === count && !isSameRow) this.toTable(write, table, null, null, null, 'delete');
    if (!updates) return;
    // The row may be new, then these columns were written too.
    for (const column of hasMet ? this.besides(write, table) : table.columns.map(({ column }) => column)) if (!sets.includes(column)) left.add(column);
    if (keys.length === count) this.others(write, table, keys, [...left], isMoved);
    else if (!isMoved && left.size) this.toTable(write, table, null, [...left], null);
  }

  /** What VALUES gives a column of its row `index`. When a conflict left rows out, it is not known which. */
  private inserted(write: Write, table: Table, column: string, index: number): Term {
    const count = this.countOf(write, table), isWhole = write.lists?.length === count, isBent = this.event.warned && write.conflict && !write.conflict.update && !write.conflict.replaces;
    const term = isWhole && !isBent ? this.listed(write, table, column, index) : 'computed';
    if (!this.dialect || !table.columns.some((one) => one.column === column && one.auto)) return term ?? 'computed';
    const newId = this.numberOf(write, count), isNew = newId !== undefined && !write.conflict?.update && !write.hasOwnNumber;
    if (count === 1 ? isGiven(term) && !this.isLeftOut(term) : !this.isLeftOut(term)) return term!;
    // The one new row has this number, also when a query gave it. Several are numbered without a gap, if none of them came with a number of its own.
    const isSure = isNew && (count === 1 || isWhole && !(this.dialect === 'sqlite' && isTriggered(table, 'insert')) && this.areLeftOut(write, table, column));
    return isSure ? { value: String(BigInt(newId) + BigInt(index)), casts: [] } : 'computed';
  }

  /** The number of the first new row. After INSERT IGNORE, MySQL can name one that it left out. */
  private numberOf({ conflict, lists }: Write, count: number | null): string | undefined {
    return this.dialect === 'mysql' && conflict && !conflict.update && lists?.length !== count ? undefined : this.newId;
  }

  private listed(write: Write, table: Table, column: string, index: number): Term | undefined {
    const list = write.lists?.[index];
    if (write.columns) return list?.[write.columns.indexOf(column)];
    // SQLite expects no value for a computed column. A list of another length is one for a table with invisible columns.
    const own = this.dialect === 'sqlite' ? table.columns.filter(({ generated }) => !generated) : table.columns;
    return this.dialect && list?.length && list.length !== own.length ? 'computed' : list?.[own.findIndex((one) => one.column === column)];
  }

  /** Whether the database numbers the row itself. */
  private isLeftOut(term: Term | undefined): boolean {
    return !term || term === 'default' || isGiven(term) && (term.value === null || this.dialect === 'mysql' && term.value !== undefined && Number(term.value) === 0);
  }

  private areLeftOut(write: Write, table: Table, column: string): boolean {
    const known = this.leftOut.get(write) ?? write.lists!.every((_, index) => this.isLeftOut(this.listed(write, table, column, index)));
    this.leftOut.set(write, known);
    return known;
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
    // A trigger before the INSERT may have put something in the place of the null.
    if (updated === 'kept' || fromValues?.orKept && isGiven(updated) && updated.value === null) return updated !== 'kept' && isTriggered(table, 'insert') ? 'computed' : 'kept';
    if (updated === inserted || !isGiven(updated) || this.hasMet(write)) return updated;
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
    const isMoved = this.isMoved(write, table), before = isMoved ? this.rowKey(table, (column) => this.equal(write, table, column)) : null, isLost = isMoved && !before;
    // Its new key may be the same text in other letters, and then the old one still finds it.
    if (before && table.key.some(({ type, anyCase }) => type === 'citext' || anyCase)) this.toTable(write, table, null, null, before, 'delete');
    const others = (isLost ? table.columns.map(({ column }) => column) : this.besides(write, table)).filter((name) => !sets.some((set) => set.column === name));
    this.others(write, table, keys, others, isLost);
  }

  /** The columns that change in an updated row without a word in the text. */
  private besides(write: Write, table: Table): string[] {
    if (isTriggered(table, 'update')) return table.columns.map(({ column }) => column);
    return table.columns.filter(({ column, onUpdate }) => onUpdate && !write.sets.some((set) => set.column === column)).map(({ column }) => column);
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
        this.changes.writes.push({ ...this.seen, cell: { ...table.name, key, column }, value: undefined, stored: undefined, how: 'deleted', ranAt: this.seen.at });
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
    // What a trigger made of it, only the result can tell. In SQLite not even that: it answers before a trigger changes the row again.
    const back = field && !(this.dialect === 'sqlite' && isTriggered(column, ...events)) ? row[field.index] : undefined;
    const given = isGiven(term) ? term : undefined;
    const value = isKept(back) ? back : given?.value;
    const stored = isKept(back) ? this.back(back, column) : given && !isTriggered(column, ...events) ? this.held(given, column) : undefined;
    // A row that an INSERT meets may as well be new.
    const isAdded = typeof term === 'object' && 'added' in term && stored === undefined && (write.verb === 'update' || this.hasMet(write)) && !isTriggered(column, 'update') && isExact(term.added, column);
    this.changes.writes.push({ ...this.seen, cell, value, stored, how: given ? 'literal' : 'computed', ranAt: this.seen.at, ...(isAdded && { added: term.added }) });
  }

  private toTable(write: Write, table: Table | null, rows: number | null, columns = this.columnsOf(write, table, rows), key = this.keyInWhere(write, table, rows), how = this.howOf(write)): void {
    this.changes.tableWrites.push({ ...this.seen, table: table?.name ?? null, columns, rows, zeroIsFine: this.zeroIsFine(write, table), key, how });
  }

  /** Only a DELETE, and an INSERT that leaves alone the rows it meets, change no row that stays. Instead of a write to a view a trigger can do anything. */
  private howOf({ verb, target, conflict }: Write): TableWrite['how'] {
    if (conflict?.update || conflict?.replaces || target && this.find(target)?.view) return 'change';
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
      const isSame = typeof term === 'object' && 'excluded' in term ? term.excluded === column.column : write.lists?.length === 1 && typeof this.said(write, table, column, 0) === 'string';
      return !isSame || column.type === 'citext' || column.anyCase || !isPrimaryKey(write.conflict, table);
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
    if (table && rows !== 0 && this.isMoved(write, table) || write.conflict?.replaces || write.target && this.find(write.target)?.view) return null;
    if (table && (write.verb === 'insert' || write.verb === 'update' && isTriggered(table, 'update') && rows !== 0)) return table.columns.map(({ column }) => column);
    if (write.verb === 'update') return [...new Set([...this.sets(write, table).map(({ column }) => column), ...table && rows !== 0 ? this.besides(write, table) : []])];
    return write.verb === 'insert' ? write.columns : null;
  }

  private zeroIsFine(write: Write, table: Table | null): boolean {
    if (write.verb === 'insert') return write.conflict !== null || write.ifMissing;
    if (write.verb === 'delete') return !table?.key.length || isTriggered(table, 'delete') || !table.key.every((column) => this.equality(write, table, column));
    return write.verb === 'other' || write.asked.some(({ column: name, is, given }) => {
      const set = write.sets.find((one) => one.column === name), column = table?.columns.find((one) => one.column === name);
      if (!set || !column) return false;
      const asked = this.held(given, column, true), wanted = this.held(set.term, column);
      // Neither of them has a type of its own for yes and no.
      const isYesOrNo = this.dialect !== undefined && [asked, wanted].every((text) => text === '0' || text === '1');
      return isOtherState(is, asked, wanted, isYesOrNo ? 'bool' : column.type);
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
    // SQLite sees through a view, and it can hold them twice.
    if (this.dialect === 'sqlite' && statement.sources.some((ref) => !isOfDatabase(ref) && this.find(ref)?.view !== false)) return false;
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
      const inserted = this.inserted(write, table, column.column, index), { newId } = this;
      if (!write.conflict?.update) return this.held(inserted, column);
      // MySQL says which row it is, whether that is new or was there before.
      if (this.dialect === 'mysql' && column.auto && newId !== undefined && !write.hasOwnNumber && write.lists?.length === 1) return newId;
      const term = this.eitherWay(write, table, column, inserted, index);
      if (isPrimaryKey(write.conflict, table) && isSpelled(column, isGiven(inserted) ? inserted.value : null)) return this.held(term === 'kept' ? inserted : term, column);
      // After a conflict on something else the row in the table may have another key than the one in VALUES, or the same one in other letters. Only SET can make it that one.
      // A trigger before the INSERT can give the new row, and so `excluded`, any other key, also a number.
      return term === 'kept' || isTriggered(table, 'insert') || isTriggered(table, 'update') && isText(column.type) ? undefined : this.held(term, column);
    }
    const set = write && this.sets(write, table).find((one) => one.column === column.column);
    if (!write || !set || this.isAsked(write, table, column, set.term)) return this.equal(statement, table, column);
    return isTriggered(table, 'update') && isText(column.type) ? undefined : this.held(set.term, column);
  }

  /** What WHERE says a column of this table is equal to. */
  private equal(statement: Statement, table: Table, column: CatalogColumn): Text {
    const equality = this.equality(statement, table, column), text = equality && this.held(equality.given, column, true);
    return equality && (isSpelled(column, equality.given.value) || this.isMetAs(table, column, text, isWrite(statement))) ? text : undefined;
  }

  /** Whether the row whose key is equal to this text has it in these very letters. Another one cannot be equal to it too, or the two would have the same key. */
  private isMetAs(table: Table, { column }: CatalogColumn, text: Text, isWrite: boolean): boolean {
    return typeof text === 'string' && table.key.length === 1 && table.key[0]!.column === column && this.isMet({ ...table.name, key: { [column]: text } }, isWrite);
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
    if (this.event.charset && typeof value === 'string' && value.includes('?')) return undefined;   // it may stand for another letter
    return !isKept(value) || typeof value === 'number' && isRounded(value, type) ? undefined : storedText(value, type, this.timeZone);
  }

  /** Whether MySQL and SQLite do the same with this value as Postgres. */
  private isUsual(value: Scalar, type: string, isCompared: boolean): boolean {
    const isMysql = this.dialect === 'mysql', isNumber = typeof value === 'number';
    if (!this.dialect || value === null) return true;
    // JavaScript shows zeros for the last digits of such a number, and the database gets the number itself. MySQL writes one from 1e15 on with an exponent into a text.
    if (isNumber && (Number.isInteger(value) && !Number.isSafeInteger(value) && !type.startsWith('float') || isText(type) && Math.abs(value) >= 1e15)) return false;
    if (isMysql && /^(?:date|time)/.test(type) && HAS_OFFSET.test(String(value))) return false;
    // SQLite can write 5 as 5.0. MySQL finds '5', '05' and '5a' when it looks for the number 5, and in many a collation 'a ' where it looks for 'a'.
    if (isText(type)) return isNumber ? isMysql && !isCompared && !String(value).includes('e') : !(isMysql && (isCompared && /\s$/.test(String(value)) || IS_DATE.test(String(value))));
    if (isMysql && type === 'enum') return !/^\d*$/.test(String(value));                                          // the place of a label
    return !(Math.abs(Number(value)) > (LARGEST[type] ?? Infinity));
  }

  /** A parameter or a constant as the column holds it after it was written there. */
  private held(term: Term, { type, modifier, labels }: CatalogColumn, isCompared = false): Text {
    if (!isGiven(term) || term.value === undefined) return undefined;
    if (labels && term.value !== null) return labelOf(term.value, labels);
    if (!this.isUsual(term.value, type, isCompared)) return undefined;
    const { value, casts } = term, asked = isCompared || this.dialect === 'sqlite' ? -1 : modifier;                 // SQLite does not cut or round
    return casts.every((cast, index) => isPlainCast(cast, value, casts[index + 1] ?? type)) ? heldText(value, { type, modifier: asked }, this.timeZone) : undefined;
  }
}

/** A number is the place of a label, not its name. */
function labelOf(value: Scalar, labels: string[]): Text {
  if (typeof value !== 'string') return undefined;
  return labels.includes(value) ? value : labels.find((label) => label.toLowerCase() === value.trimEnd().toLowerCase());
}

/** WHERE asks for the empty or the opposite state of what the column is set to, so 0 rows mean that everything was in that state already. */
export function isOtherState(is: boolean, asked: Text, wanted: Text, type: string): boolean {
  if (asked === undefined) return false;
  if (!is) return asked === wanted;
  return asked === null ? wanted !== null : type === 'bool' && typeof wanted === 'string' && asked !== wanted;
}

/** The conflict is one of the primary key, so the row of VALUES has the key of the row in the table. */
function isPrimaryKey(conflict: NonNullable<Write['conflict']>, table: Table): boolean {
  if (table.onlyKey && !conflict.on.length) return true;
  if (conflict.constraint !== null) return conflict.constraint === `${table.name.table}_pkey`;
  return conflict.on.length === table.key.length && table.key.every((column) => conflict.on.includes(column.column));
}
