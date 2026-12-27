import type { Catalog, CatalogColumn, Cell, CellChanges, RowKey, Scalar, Seen, SqlEvent, Stored, TableName } from '../shared/protocol.js';
import { isWrite, readSql } from './sql.js';
import type { Given, Named, Statement, TableRef, Term, Write } from './sql.js';

/** A write of more rows than this is not taken apart: the rest is one write to the table. */
const MOST_ROWS = 200;

export interface Table { name: TableName; columns: CatalogColumn[]; key: CatalogColumn[] }

/** The tables of a catalog, by name and by id. */
export class Tables {
  private readonly byId = new Map<number, Table>();
  private readonly byName = new Map<string, Table>();

  constructor(private readonly catalog: Catalog) {
    for (const column of catalog.columns) {
      const name = JSON.stringify([column.schema, column.table]);
      const table = this.byName.get(name) ?? { name: { db: catalog.identity, schema: column.schema, table: column.table }, columns: [], key: [] };
      table.columns.push(column);
      if (column.primaryKey) table.key.push(column);
      this.byName.set(name, table);
      this.byId.set(column.tableId, table);
    }
    for (const { columns } of this.byName.values()) columns.sort((a, b) => a.columnId - b.columnId);
  }

  /** Without a schema: the first one on the search path that has the table. */
  find({ schema, table }: TableRef): Table | null {
    for (const place of schema === null ? this.catalog.searchPath : [schema]) {
      const found = this.byName.get(JSON.stringify([place, table]));
      if (found) return found;
    }
    return null;
  }

  withId(tableId: number): Table | undefined {
    return this.byId.get(tableId);
  }
}

const known = new WeakMap<Catalog, Tables>();

export function tablesOf(catalog: Catalog): Tables {
  const tables = known.get(catalog) ?? new Tables(catalog);
  known.set(catalog, tables);
  return tables;
}

/** What a query read and wrote, cell by cell. */
export async function sqlCells(event: SqlEvent, catalog: Catalog): Promise<CellChanges> {
  const cells = new SqlCells(event, tablesOf(catalog), catalog.timeZone);
  if (event.error) return cells.changes;
  const query = await readSql(event.text, event.params);
  if (!query) return cells.unreadable();
  const { statements: [first, ...more], inWith } = query;
  for (const write of inWith) cells.uncounted(write);
  if (first && !more.length) return cells.statement(first);
  // Several statements: which of them the result belongs to and how many rows each one changed is not known.
  for (const statement of query.statements) if (isWrite(statement)) cells.uncounted(statement);
  return cells.statement({ verb: 'select', tables: new Map(), only: null, equalities: [],
    sources: query.statements.flatMap((statement) => statement.sources.map((source) => ({ ...source, written: isWrite(statement) }))) });
}

/** Whether the query writes, also when Postgres refused it. */
export async function isSqlWrite(text: string): Promise<boolean> {
  const query = await readSql(text, []);
  return query ? query.inWith.length > 0 || query.statements.some(isWrite) : looksLikeWrite(text);
}

/** Whether the catalog has every table and column that the query brings values from or writes to. If not, it is older than they are. */
export async function sqlIsKnown(event: SqlEvent, catalog: Catalog): Promise<boolean> {
  if (event.error) return true;
  const tables = tablesOf(catalog), query = await readSql(event.text, event.params);
  const writes = query ? [...query.inWith, ...query.statements.filter(isWrite)] : [];
  return event.fields.every(({ tableId, columnId }) => tableId < FIRST_OWN_ID || tables.withId(tableId)?.columns.some((one) => one.columnId === columnId))
    && writes.every(({ target, columns, sets }) => {
      const table = target && tables.find(target);
      return !target || [...columns ?? [], ...sets.map((set) => set.column)].every((name) => table?.columns.some((one) => one.column === name)) && table !== null;
    });
}

/** Postgres gives its own tables smaller ids; the catalog does not have them. */
const FIRST_OWN_ID = 16_384;

const looksLikeWrite = (text: string) => /^\s*(insert|update|delete|merge)\b/i.test(text);
const isGiven = (term: Term | undefined): term is Given => typeof term === 'object' && 'casts' in term;
const isKept = (value: Stored | undefined): value is Scalar => value === null || value !== undefined && typeof value !== 'object';

interface Field { index: number; table: Table; column: CatalogColumn; codeName: string }
export type Text = string | null | undefined;                  // undefined: it cannot be told

class SqlCells {
  readonly changes: CellChanges = { reads: [], writes: [], tableWrites: [] };
  private readonly seen: Seen;
  private readonly fields: Field[];                          // the result columns that are a column of a table

  constructor(private readonly event: SqlEvent, private readonly tables: Tables, private readonly timeZone: string | null) {
    this.seen = { requestId: event.requestId, site: event.site, at: event.at };
    this.fields = event.fields.flatMap(({ name, codeName, tableId, columnId }, index) => {
      const table = tables.withId(tableId), column = table?.columns.find((one) => one.columnId === columnId);
      return table && column ? [{ index, table, column, codeName: codeName ?? name }] : [];
    });
  }

  unreadable(): CellChanges {
    this.read(null);
    if (looksLikeWrite(this.event.text)) {
      this.changes.tableWrites.push({ ...this.seen, table: null, columns: null, rows: this.event.rowCount, zeroIsFine: true, key: null });
    }
    return this.changes;
  }

  statement(statement: Statement): CellChanges {
    this.read(statement);
    if (!isWrite(statement)) return this.changes;
    const table = statement.target && this.tables.find(statement.target), count = this.event.rowCount;
    if (!table || !count || statement.verb === 'other') this.toTable(statement, table, count);
    else if (statement.verb === 'insert') this.insert(statement, table, count);
    else if (statement.verb === 'update') this.update(statement, table, count);
    else this.remove(statement, table, count);
    return this.changes;
  }

  /** A write whose number of rows is not known. */
  uncounted(write: Write): void {
    this.toTable(write, write.target && this.tables.find(write.target), null);
  }

  private read(statement: Statement | null): void {
    for (const table of new Set(this.fields.map((field) => field.table))) {
      const fields = this.fields.filter((field) => field.table === table);
      const keyOf = this.keyOf(table, statement);
      const source = statement?.sources.find((ref) => this.tables.find(ref) === table);
      const fromWrite = statement !== null && isWrite(statement) || source?.written === true;
      const names = Object.fromEntries(table.key.map((column) => [column.column, fields.find((field) => field.column === column)?.codeName ?? column.column]));
      for (const [index, row] of this.event.rows.entries()) {
        const key = keyOf(row, index), keyNames = key ? names : {};
        for (const { index: place, column, codeName } of fields) {
          const value = row[place];
          const stored = isKept(value) ? storedText(value, column.type, this.timeZone) : undefined;
          // Without the form Postgres holds, every comparison with this value would be wrong.
          if (!isKept(value) || stored === undefined) continue;
          this.changes.reads.push({ ...this.seen, cell: { ...table.name, key, column: column.column }, codeName, keyNames, value, stored, fromWrite });
        }
      }
    }
  }

  private insert(write: Write, table: Table, count: number): void {
    const updates = write.conflict?.update === true, left = new Set<string>();
    this.eachRow(write, table, count, write.lists?.length === count, updates ? write.sets.map((set) => set.column) : this.columnsOf(write, table), (key, row, index) => {
      for (const column of table.columns) {
        const inserted = this.inserted(write, table, column.column, index);
        const term = updates ? this.eitherWay(write, table, column, inserted, index) : inserted;
        if (term === 'kept') left.add(column.column);
        else this.write({ ...table.name, key, column: column.column }, column, term, row, write);
      }
    });
    if (!updates) return;
    for (const { column } of table.columns) if (!write.sets.some((set) => set.column === column)) left.add(column);
    // The row may be new, then these columns were written too.
    if (left.size) this.toTable(write, table, null, [...left]);
  }

  /** What VALUES gives a column of its row `index`. When a conflict left rows out, it is not known which. */
  private inserted(write: Write, table: Table, column: string, index: number): Term {
    if (write.lists?.length !== this.event.rowCount) return 'computed';
    const place = write.columns ? write.columns.indexOf(column) : table.columns.findIndex((one) => one.column === column);
    return write.lists?.[index]?.[place] ?? 'computed';
  }

  /** What DO UPDATE leaves in a column, whether the row was there before or not. 'kept': perhaps nothing was written. */
  private eitherWay(write: Write, table: Table, column: CatalogColumn, inserted: Term, index: number): Term {
    const set = write.sets.find((one) => one.column === column.column)?.term ?? 'kept';
    const fromValues = typeof set === 'object' && 'excluded' in set ? set : null;
    const updated = fromValues ? this.inserted(write, table, fromValues.excluded, index) : set;
    if (updated === 'kept' || fromValues?.orKept && isGiven(updated) && updated.value === null) return 'kept';
    if (updated === inserted || !isGiven(updated)) return updated;
    if (!isGiven(inserted)) return 'computed';
    return this.held(updated, column) === this.held(inserted, column) ? updated : { value: undefined, casts: [] };
  }

  private update(write: Write, table: Table, count: number): void {
    const sets = write.sets.filter(({ term }) => term !== 'kept');
    if (!sets.length) return;
    this.eachRow(write, table, count, count === 1, sets.map((set) => set.column), (key, row) => {
      for (const { column: name, term } of sets) {
        const column = table.columns.find((one) => one.column === name);
        if (column) this.write({ ...table.name, key, column: name }, column, term, row, write);
      }
    });
  }

  private remove(write: Write, table: Table, count: number): void {
    this.eachRow(write, table, count, count === 1, null, (key) => {
      for (const { column } of table.columns) {
        this.changes.writes.push({ ...this.seen, cell: { ...table.name, key, column }, value: undefined, stored: undefined, how: 'deleted', ranAt: this.event.at });
      }
    });
  }

  /** Calls `each` for the rows whose key is known; the others become one write to the table. `named`: the query itself can say which rows they are. */
  private eachRow(write: Write, table: Table, count: number, named: boolean, columns: string[] | null, each: (key: RowKey, row: Stored[] | null, index: number) => void): void {
    const keyOf = this.keyOf(table, write), { rows, fields } = this.event;
    let found = 0;
    for (let index = 0; index < Math.min(count, MOST_ROWS); index++) {
      const row = fields.length ? rows[index] : null;
      if (row === undefined || row === null && !named) break;
      const key = keyOf(row, index);
      if (!key) continue;
      each(key, row, index);
      found++;
    }
    if (found < count) this.toTable(write, table, count - found, columns);
  }

  private write(cell: Cell, column: CatalogColumn, term: Term, row: Stored[] | null, write: Write): void {
    const field = row && this.fields.find((one) => one.column === column && !write.old(one.index));
    const back = field ? row[field.index] : undefined;
    const given = isGiven(term) ? term : undefined;
    const value = isKept(back) ? back : given?.value;
    const stored = isKept(back) ? storedText(back, column.type, this.timeZone) : given && isKeptAs(given.value, column.type) ? this.held(given, column) : undefined;
    this.changes.writes.push({ ...this.seen, cell, value, stored, how: given ? 'literal' : 'computed', ranAt: this.event.at });
  }

  private toTable(write: Write, table: Table | null, rows: number | null, columns = this.columnsOf(write, table)): void {
    const key = table && this.once(table, write) ? this.rowKey(table, (column) => this.equal(write, table, column)) : null;
    this.changes.tableWrites.push({ ...this.seen, table: table?.name ?? null, columns, rows, zeroIsFine: this.zeroIsFine(write, table), key });
  }

  private columnsOf(write: Write, table: Table | null): string[] | null {
    if (write.verb === 'update') return write.sets.map((set) => set.column);
    return write.verb === 'insert' ? table?.columns.map((column) => column.column) ?? write.columns : null;
  }

  private zeroIsFine(write: Write, table: Table | null): boolean {
    if (write.verb === 'insert') return write.conflict !== null || write.ifMissing;
    if (write.verb === 'delete') return !table?.key.length || !table.key.every((column) => this.equality(write, table, column));
    return write.verb === 'other' || write.asked.some(({ column: name, is, given }) => {
      const set = write.sets.find((one) => one.column === name), column = table?.columns.find((one) => one.column === name);
      if (!set || !column) return false;
      return isOtherState(is, this.held(given, column), this.held(set.term, column), column.type);
    });
  }

  /** Finds the key of a row: from the result, for the columns it lacks from the query. */
  private keyOf(table: Table, statement: Statement | null): (row: Stored[] | null, index: number) => RowKey | null {
    if (!statement || !this.once(table, statement)) return () => null;
    const places = new Map(table.key.map((column) => [column, this.fields.find((field) => field.column === column)?.index]));
    return (row, index) => this.rowKey(table, (column) => {
      const value = row?.[places.get(column) ?? -1];
      return isKept(value) ? storedText(value, column.type, this.timeZone) : this.said(statement, table, column, index);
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
    return statement.sources.filter((ref) => this.tables.find(ref) === table).length <= 1;
  }

  /** What the query says about a column of its row `index`, as it is afterwards. */
  private said(statement: Statement, table: Table, column: CatalogColumn, index: number): Text {
    const write = isWrite(statement) && statement.target && this.tables.find(statement.target) === table ? statement : null;
    if (write?.verb === 'insert') {
      // After a conflict on something else the row in the table may have another key than the one in VALUES.
      const same = !write.conflict?.update || isPrimaryKey(write.conflict, table);
      return same ? this.held(this.inserted(write, table, column.column, index), column) : undefined;
    }
    const set = write?.sets.find((one) => one.column === column.column && one.term !== 'kept');
    return set ? this.held(set.term, column) : this.equal(statement, table, column);
  }

  /** What WHERE says a column of this table is equal to. */
  private equal(statement: Statement, table: Table, column: CatalogColumn): Text {
    const equality = this.equality(statement, table, column);
    return equality && this.held(equality.given, column);
  }

  private equality(statement: Statement, table: Table, column: CatalogColumn) {
    return statement.equalities.find((one) => one.column === column.column && this.tableOf(statement, one) === table);
  }

  private tableOf(statement: Statement, { schema, name }: Named): Table | null {
    const ref = name === null ? statement.only : statement.tables.get(name);
    const table = ref ? this.tables.find(ref) : null;
    return table && (schema === null || schema === table.name.schema) ? table : null;
  }

  /** A parameter or a constant in the form Postgres holds. */
  private held(term: Term, { type }: CatalogColumn): Text {
    if (!isGiven(term) || term.value === undefined) return undefined;
    if (term.value === null) return null;
    // A cast with a length rounds or cuts, one between kinds of time goes through the time zone of the session.
    if (term.casts.some((cast) => cast.endsWith('()') || cast !== type && TIMES.has(cast))) return undefined;
    return storedText(term.value, type, this.timeZone);
  }
}

/** WHERE asks for the empty or the opposite state of what the column is set to, so 0 rows mean that everything was in that state already. */
export function isOtherState(is: boolean, asked: Text, wanted: Text, type: string): boolean {
  if (!is) return asked !== undefined && asked === wanted;
  return asked === null ? wanted !== null : type === 'bool' && typeof wanted === 'string' && asked !== wanted;
}

/** The conflict is one of the primary key, so the row of VALUES has the key of the row in the table. */
function isPrimaryKey(conflict: NonNullable<Write['conflict']>, table: Table): boolean {
  if (conflict.constraint !== null) return conflict.constraint === `${table.name.table}_pkey`;
  return conflict.on.length === table.key.length && table.key.every((column) => conflict.on.includes(column.column));
}

const TIMES = new Set(['timestamptz', 'timestamp', 'date', 'time', 'timetz']);
const WHOLE = new Set(['int2', 'int4', 'int8', 'oid']);
const AS_IS = new Set(['text', 'varchar', 'citext', 'name', 'enum']);
/** Types that `storedText` brings to one form. */
const HAS_ONE_FORM = new Set([...WHOLE, ...AS_IS, 'numeric', 'float4', 'float8', 'bool', 'bpchar', 'inet', 'uuid', 'timestamp', 'timestamptz', 'date']);

/**
 * Whether Postgres holds what was written, in the form of `storedText`. It rewrites money and time in ways of its own,
 * and it rounds a `numeric` to the digits of the column. The catalog does not have those; most hold cents.
 */
export function isKeptAs(value: Scalar | undefined, type: string): boolean {
  return value === null || HAS_ONE_FORM.has(type) && !(type === 'numeric' && /\.\d{3}/.test(storedText(value ?? null, type) ?? ''));
}

/** A value as Postgres holds it, in one form. Undefined: it cannot be told. Never throws. */
export function storedText(value: Scalar, type: string, timeZone?: string | null): string | null | undefined {
  if (value === null) return null;
  const text = String(value);
  if (WHOLE.has(type)) return /^\s*[+-]?\d+\s*$/.test(text) ? decimal(text) : undefined;
  switch (type) {
    case 'numeric': return decimal(text);
    case 'float4': case 'float8': return float(text, type === 'float4');
    case 'bool': return /^\s*(t|tr|tru|true|y|ye|yes|on|1)\s*$/i.test(text) ? 'true' : /^\s*(f|fa|fal|fals|false|n|no|of|off|0)\s*$/i.test(text) ? 'false' : undefined;
    case 'bpchar': return text.replace(/ +$/, '');
    case 'inet': return text.trim().toLowerCase().replace(text.includes(':') ? /\/128$/ : /\/32$/, '');
    case 'uuid': return uuid(text);
    case 'date': case 'timestamp': case 'timestamptz': return moment(text, type, timeZone ?? null);
    // To the millisecond as well. Prisma gives it as a moment on 1 January 1970.
    case 'time': return text.replace(/^1970-01-01T(.*)Z$/, '$1').replace(/(\.\d{3})\d+$/, '$1').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    case 'json': case 'jsonb': return undefined;             // the app sees the parsed value
    default: return text;
  }
}

/** Plain digits, without an exponent and without zeros at the ends. */
function decimal(text: string): string | undefined {
  if (/^\s*(nan|[+-]?inf(inity)?)\s*$/i.test(text)) return special(text);
  const [, sign, whole = '', rest = '', exponent = '0'] = /^\s*([+-]?)(\d*)\.?(\d*)(?:e([+-]?\d+))?\s*$/i.exec(text) ?? [];
  const shift = Number(exponent), digits = whole + rest;
  if (!digits || Math.abs(shift) > 1000) return undefined;
  const point = whole.length + shift;
  const all = '0'.repeat(Math.max(0, -point)) + digits + '0'.repeat(Math.max(0, point - digits.length));
  const at = Math.max(0, point);
  const left = all.slice(0, at).replace(/^0+/, '') || '0', right = all.slice(at).replace(/0+$/, '');
  const plain = right ? `${left}.${right}` : left;
  return sign === '-' && plain !== '0' ? `-${plain}` : plain;
}

const special = (text: string) => /nan/i.test(text) ? 'NaN' : text.includes('-') ? '-Infinity' : 'Infinity';

function float(text: string, single: boolean): string | undefined {
  if (/^\s*(nan|[+-]?inf(inity)?)\s*$/i.test(text)) return special(text);
  if (!/^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(text)) return undefined;
  // Prisma 5 and 6 keep only so many digits, when they read and when they write.
  return String(single ? rounded(Math.fround(Number(text)), 7) : rounded(Number(text), 16));
}

/** Rounds as they do: what lies exactly in the middle goes to the even digit. JavaScript would take it up. */
function rounded(value: number, digits: number): number {
  const [, start, exponent] = new RegExp(`^(-?\\d\\.\\d{${digits - 2}}[02468])50*(e.*)$`).exec(value.toExponential(100)) ?? [];
  return Number(start ? start + exponent : value.toExponential(digits - 1));
}

function uuid(text: string): string | undefined {
  const digits = text.trim().toLowerCase().replace(/^\{(.*)\}$/, '$1').replaceAll('-', '');
  return /^[\da-f]{32}$/.test(digits) ? digits.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5') : undefined;
}

const MOMENT = /^\s*(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d)(?::(\d\d)(?:\.(\d+))?)?)?\s*(?:(Z)|([+-])(\d\d)(?::?(\d\d))?(?::?(\d\d))?)?\s*$/i;

/** To the millisecond. `date` and `timestamp`: what stands before the time zone. `timestamptz`: the moment in UTC. */
function moment(text: string, type: string, timeZone: string | null): string | undefined {
  if (/^\s*[+-]?infinity\s*$/i.test(text)) return text.includes('-') ? '-infinity' : 'infinity';
  const match = MOMENT.exec(text);
  if (!match) return undefined;
  const [, day = '', clock = '00:00', seconds = '00', fraction = '', utc, sign, hours, minutes = '0', rest = '0'] = match;
  const written = Date.parse(`${day}T${clock}:${seconds}.${fraction.padEnd(3, '0').slice(0, 3)}Z`);
  if (Number.isNaN(written)) return undefined;
  if (type === 'date') return day;
  if (type === 'timestamp') return new Date(written).toISOString().replace('T', ' ').slice(0, -1);
  if (timeZone !== null) return inZone(written, timeZone);
  if (!utc && !sign) return undefined;
  const offset = Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(rest);
  return new Date(written - (sign === '-' ? -offset : offset) * 1000).toISOString();
}

const clocks = new Map<string, Intl.DateTimeFormat | null>();

function clockOf(timeZone: string): Intl.DateTimeFormat | null {
  if (!clocks.has(timeZone)) {
    try {
      clocks.set(timeZone, new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    } catch {
      clocks.set(timeZone, null);
    }
  }
  return clocks.get(timeZone) ?? null;
}

/** The moment at which clocks in this zone show `written`, a clock time given as if it were UTC. */
function inZone(written: number, timeZone: string): string | undefined {
  const clock = clockOf(timeZone);
  if (!clock) return undefined;
  const whole = Math.floor(written / 1000) * 1000;
  const shown = (at: number) => Date.parse(`${clock.format(at).replace(' ', 'T')}Z`);
  const guess = whole - (shown(whole) - whole), at = whole - (shown(guess) - guess) + (written - whole);
  return Number.isNaN(at) ? undefined : new Date(at).toISOString();
}
