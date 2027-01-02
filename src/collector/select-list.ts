import type { Catalog, CatalogColumn, ColumnName, SqlDialect, SqlEvent } from '../shared/protocol.js';
import { tablesOf, type Table } from './cells.js';
import { withoutType } from './sql-other.js';
import { isWrite, type ListItem, type Query, type TableRef } from './sql.js';

// These two belong into protocol.ts. Several pieces change that file at once, so whoever joins them moves these there.
declare module '../shared/protocol.js' {
  interface SqlEvent { unread?: true }                       // the driver gives only the names of the result columns: `from` is found in the text
  interface CatalogColumn { hidden?: true }                  // `SELECT *` leaves it out
}

/** A column of the result as the text has it. names: what the database may call it. Empty: anything. */
interface Listed { names: string[]; from: ColumnName | null; isComputed?: true }

/** A name as the database compares it. To SQLite only A to Z are the same in small letters: where the table has `Ürün`, `"ürün"` is a text. */
const folded = (name: string, dialect?: SqlDialect): string => dialect === 'sqlite' ? name.replace(/[A-Z]+/g, (letters) => letters.toLowerCase()) : name.toLowerCase();
/** In SQLite every row has a number that no catalog lists. */
const isNumberOfRow = (name: string, dialect?: SqlDialect): boolean => dialect === 'sqlite' && /^(?:rowid|_rowid_|oid)$/i.test(name);
const columnsOf = new WeakMap<Table, Map<string, CatalogColumn | null>>();             // by their folded names. Null: two have it
/** Where the databases keep what is their own. The catalog never has it. */
const isOfDatabase = ({ schema, table }: TableRef): boolean => /^(?:information_schema|performance_schema|mysql|sys)$/i.test(schema ?? '') || /^sqlite_/i.test(table);

/**
 * Finds in the text which column of which table each result column is, for a driver that only gives their names. A source is given only when there is exactly one answer.
 * `blind`: a column stays undecided that is not clearly computed. isStale: a newer catalog could say more.
 */
export function withSources(event: SqlEvent, query: Query | null, catalog: Catalog): { event: SqlEvent; isStale: boolean } {
  // Without a statement that the reader keeps, no table of the app was read: PRAGMA, SHOW, EXPLAIN.
  if (event.error || !event.fields.length || query?.statements.length === 0) return { event, isStale: false };
  const scope = new Scope(event, query, catalog), listed = scope.listed();
  const fits = listed?.length === event.fields.length && listed.every(({ names }, i) => !names.length || names.some((name) => scope.isShown(name, event.fields[i]!.name)));
  if (!listed || !fits) return { event: { ...event, blind: true }, isStale: scope.isStale || listed !== null };
  const fields = event.fields.map((field, i) => { const { from } = listed[i]!; return from ? { ...field, from } : field; });
  return { event: { ...event, fields, ...(listed.some(({ from, isComputed }) => !from && !isComputed) && { blind: true as const }) }, isStale: scope.isStale };
}

/** What the names in the list of one statement mean. */
class Scope {
  isStale = false;
  private readonly tables;
  private readonly statement;
  private every: (Table | null)[] | null = null;

  constructor(private readonly event: SqlEvent, query: Query | null, catalog: Catalog) {
    this.tables = tablesOf(catalog);
    this.statement = query?.statements.length === 1 ? query.statements[0]! : null;
  }

  /** Whether a result column can have this name when the text calls it so. */
  isShown(name: string, shown: string): boolean {
    return this.isSame(name, shown) || this.event.dialect === 'sqlite' && this.isSame(withoutType(name), shown);
  }

  private isSame(a: string, b: string): boolean {
    return folded(a, this.event.dialect) === folded(b, this.event.dialect);
  }

  /** Null: it is not known which columns the result has. */
  listed(): Listed[] | null {
    const { statement } = this, all: Listed[] = [];
    if (!statement?.list) return null;
    const hasTables = isWrite(statement) || statement.hides || statement.tables.size > 0;                // without one, no name is a column: `SELECT CURRENT_USER`
    for (const item of statement.list) {
      const found = 'computed' in item || !hasTables ? [{ names: [], from: null, isComputed: true as const }] : 'star' in item ? this.behindStar(item.star) : [this.column(item)];
      if (!found) return null;
      all.push(...found);
    }
    return all;
  }

  private behindStar(name: string | null): Listed[] | null {
    const { hides, merges } = this.statement!;
    if (name === null && (hides || merges)) return null;
    const tables = name === null ? this.all() : [this.called(name)];
    if (!tables.every((table) => table !== null)) return null;
    return tables.flatMap((table) => table.columns.filter(({ hidden }) => !hidden).map((column) => ({ names: [column.column], from: this.from(table, column) })));
  }

  private column({ column: name, table: place, schema, name: shown }: Extract<ListItem, { column: string }>): Listed {
    const table = place === null ? this.only(name) : this.called(place), isOther = table !== null && schema !== null && !this.isSame(schema, table.name.schema);
    const column = table && !isOther ? this.in(table, name) : undefined;
    if (table && !isOther && !column) this.miss(name);
    // Without another name, SQLite shows `rowid` as the column it stands for, and a name in quotes that is no column, so a text, with its quotes.
    // Which of its names the column has is not known where the table is not.
    const names = shown !== name ? [shown] : !column && isNumberOfRow(name, this.event.dialect) ? [] : [name, column ? column.column : `"${name}"`];
    return { names, from: table && column ? this.from(table, column) : null };
  }

  /** The one table that has this column. */
  private only(column: string): Table | null {
    const { hides, merges } = this.statement!;
    if (hides) return null;                                  // it may have one too
    const all = this.all();
    if (!all.every((table) => table !== null)) return null;
    const own = all.filter((table) => this.in(table, column));
    // The database refuses a name that two tables have, so one of them has it no more.
    if (own.length > 1 ? !merges : !own.length) this.miss(column);
    return own.length === 1 ? own[0]! : null;
  }

  /** The tables whose columns can be listed, in their order. RETURNING knows only the one that is written to. */
  private all(): (Table | null)[] {
    const statement = this.statement!;
    return this.every ??= isWrite(statement) ? [statement.target && this.find(statement.target)] : [...statement.tables.values()].map((ref) => this.find(ref));
  }

  /** The table with this name in front of its columns. Null also if a query has the name too: the column may be one of its own. */
  private called(name: string): Table | null {
    const { statement } = this, ref = statement!.tables.get(name);
    if (!ref || statement!.hides?.has(name) || isWrite(statement!) && (ref.table !== statement!.target?.table || ref.schema !== statement!.target.schema)) return null;
    return this.find(ref);
  }

  private find(ref: TableRef): Table | null {
    if (!ref.table || ref.schema === null && this.event.ownPath) return null;             // two tables have the name, or another one may have it here
    const found = this.tables.find(ref), isIt = found && this.isSame(found.name.table, ref.table) && (ref.schema === null || this.isSame(found.name.schema, ref.schema));
    if (!isIt && !isOfDatabase(ref)) this.isStale = true;
    return isIt ? found : null;
  }

  /** The catalog does not have this column. */
  private miss(column: string): void {
    if (!isNumberOfRow(column, this.event.dialect)) this.isStale = true;
  }

  private in(table: Table, name: string): CatalogColumn | undefined {
    const { dialect } = this.event;
    let columns = columnsOf.get(table);
    if (!columns) {
      columnsOf.set(table, columns = new Map());
      for (const column of table.columns) columns.set(folded(column.column, dialect), columns.has(folded(column.column, dialect)) ? null : column);
    }
    return columns.get(folded(name, dialect)) ?? (isNumberOfRow(name, dialect) ? this.tables.column(table, this.tables.spelled(table, name)) : undefined);
  }

  /** SQLite looks through a view and names the column behind it, which its text may compute. */
  private from({ name: { schema, table }, view }: Table, { column }: CatalogColumn): ColumnName | null {
    return view && this.event.dialect === 'sqlite' ? null : { schema, table, column };
  }
}
