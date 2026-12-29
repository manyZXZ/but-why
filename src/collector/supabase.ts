import type { AppEvent, CatalogColumn, Failure, LeftOut, Place, RowKey, Scalar, SqlEvent, Stored, TableName } from '../shared/protocol.js';
import { addressIn, databaseAt, isInPage, MOST_ROWS, PAGE_ID, type Look, type RestCall } from '../shared/supabase.js';
import { leftOut, Secrets, withSecrets } from '../shared/value.js';
import { tablesOf } from './cells.js';
import { projectFile } from './in-code.js';
import type { History, HistoryStore, Now } from './store.js';
import { storedText } from './stored.js';

// Turns what a page tells about supabase-js into the events of the history: the query that PostgREST makes of the request, and the columns
// that the answers have shown so far. The history then reads it like a query of any other database.

type Row = Record<string, unknown>;
/** One thing in `select`: a column, a relation with things of its own, or something that is no column. name: in the answer. */
type Item = { name: string; column: string; cast: boolean } | { name: string; table: string | null; spread: boolean; items: Item[] } | { name: string };
/** The rows of one table in an answer. */
interface Level { table: string; items: Item[]; rows: Row[] }

const MOST_COLUMNS = 5_000, MOST_CALLS = 3, MOST_TEXT = 2_000, MOST_AT_ONCE = 300;
const isText = (value: unknown): value is string => typeof value === 'string';
const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]);
const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

// ---- What the page may tell

/** Null: that is no such request. A page may tell what its own supabase-js did and nothing else, so everything in it is checked. */
function callOf(value: unknown): RestCall | null {
  if (!isRow(value)) return null;
  const { id, base, schema, table, rpc, method, query, prefer, status, range, cut, left, sent, got, at, done, clickId, label, job, places } = value;
  if (!isText(id) || !PAGE_ID.test(id) || !isText(base) || !/^https?:\/\/[^\s?#]+$/.test(base) || !isText(schema) || !schema || !isText(table) || !table || table.length > 200) return null;
  if (!isText(method) || !/^(?:GET|HEAD|POST|PATCH|PUT|DELETE)$/.test(method) || !Number.isInteger(status) || !Number.isFinite(at) || !Number.isFinite(done)) return null;
  if (!Array.isArray(query) || !query.every((one) => Array.isArray(one) && one.length === 2 && one.every(isText))) return null;
  // A time that lies ahead would come after everything that follows.
  const count = (one: unknown, rows: unknown): number => (Number.isSafeInteger(one) && (one as number) >= 0 ? one as number : listOf(rows).length);
  const end = Math.min(done as number, Date.now()), orNull = (text: unknown): string | null => (isText(text) ? text.slice(0, 300) : null);
  return { id, base, schema, table, rpc: rpc === true, method, query: query as [string, string][], prefer: isText(prefer) ? prefer : '', status: status as number, range: orNull(range),
    body: value.body ?? null, json: value.json ?? null, cut: cut === true, sent: count(sent, value.body), got: count(got, value.json), left: Number.isInteger(left) ? left as number : null, at: Math.min(at as number, end), done: end,
    clickId: orNull(clickId), label: orNull(label)?.slice(0, 40) ?? null, job: orNull(job),
    places: listOf(places).slice(0, 20).flatMap((place) => {
      const { file, line, column, name } = isRow(place) ? place : {};
      return isText(file) && Number.isInteger(line) && (line as number) > 0 ? [{ file: file.slice(0, 1_000), line: line as number, column: Number.isInteger(column) ? column as number : 1, name: orNull(name) }] : [];
    }) };
}

// ---- What `select` asks for

/** Divides at the commas that stand in no brackets and no quotes. */
function parted(text: string): string[] {
  const parts: string[] = [];
  let depth = 0, from = 0, isQuoted = false;
  for (let i = 0; i <= text.length; i++) {
    const sign = text[i];
    if (sign === '"') isQuoted = !isQuoted;
    else if (!isQuoted && sign === '(') depth++;
    else if (!isQuoted && sign === ')') depth--;
    if (i < text.length && (sign !== ',' || depth > 0 || isQuoted)) continue;
    if (i > from) parts.push(text.slice(from, i).trim());
    from = i + 1;
  }
  return parts;
}

const bare = (name: string): string => (/^".*"$/s.test(name) ? name.slice(1, -1) : name);
/** A relation can also go by the column or the rule that leads to it, and then nobody knows its table. */
const isColumnOrRule = (name: string): boolean => /(?:_id|Id|ID|_fkey|_fk)$/.test(name);

function itemsOf(select: string): Item[] {
  return parted(select).map((text): Item => {
    const [, dots, alias, relation, inner] = /^(\.\.\.)?(?:("[^"]*"|[^":(!]+):)?("[^"]*"|[^":(!]+)(?:![^(]*)?\((.*)\)$/s.exec(text) ?? [];
    if (relation !== undefined && !/\.(?:sum|avg|count|max|min)$/.test(relation) && !(relation === 'count' && !inner)) {
      const table = bare(relation);
      return { name: bare(alias ?? relation), table: isColumnOrRule(table) ? null : table, spread: dots !== undefined, items: itemsOf(inner ?? '') };
    }
    const [, name, column = text, cast] = /^(?:("[^"]*"|[^":]+):(?!:))?("[^"]*"|.*?)(::\w+)?$/s.exec(text) ?? [];
    if (/->|\(/.test(column)) return { name: bare(name ?? /([^>]*?)(?:\.(\w+))?\(?\)?$/.exec(column)?.[2] ?? column.split(/->>?/).at(-1)!) };
    return { name: bare(name ?? column), column: bare(column), cast: cast !== undefined };
  });
}

/** The rows of every table in the answer. `rest`: what no column can be named for. */
function levelsOf(table: string, items: Item[], rows: Row[], rest: [string, unknown][]): Level[] {
  const own: Level = { table, items, rows }, levels = [own];
  for (const item of items) {
    if (!('items' in item)) {
      if (!('column' in item)) for (const row of rows) if (item.name in row) rest.push([item.name, row[item.name]]);
      continue;
    }
    // The columns of `...players(name)` stand in the row itself.
    const inner = item.spread ? rows : rows.flatMap((row) => listOf(row[item.name]).filter(isRow));
    if (item.table !== null) levels.push(...levelsOf(item.table, item.items, inner, rest));
    else for (const row of inner) for (const { name } of item.items.length && !item.items.some((one) => 'column' in one && one.column === '*') ? item.items : Object.keys(row).map((name) => ({ name }))) rest.push([name, row[name]]);
  }
  return levels;
}

/** The columns of a level: what the answer calls them, and what the table does. */
function columnsOf({ items, rows }: Level): { name: string; column: string; cast: boolean }[] {
  const named = items.flatMap((item) => ('column' in item && item.column !== '*' ? [item] : []));
  if (!items.some((item) => 'column' in item && item.column === '*')) return named;
  const taken = new Set(items.flatMap((item) => ('items' in item && item.spread ? item.items.map(({ name }) => name) : [item.name])));
  return [...named, ...[...new Set(rows.flatMap((row) => Object.keys(row)))].filter((name) => !taken.has(name)).map((name) => ({ name, column: name, cast: false }))];
}

// ---- The columns that the page has shown

/** isSure: an answer has shown a value of it. Else it is a guess from what the app sent. */
interface Known { type: string; isSure: boolean }

function typeOf(value: unknown): string {
  if (typeof value === 'number') return 'numeric';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value !== 'string') return 'jsonb';
  const [, time, zone] = /^\d{4,}-\d\d-\d\d(T\d\d:\d\d:\d\d(?:\.\d+)?)?([+-]\d\d:\d\d)?$/.exec(value) ?? ['', undefined, 'none'];
  return time ? zone ? 'timestamptz' : 'timestamp' : zone === undefined ? 'date' : 'text';
}

/** The tables of one database, as far as its answers have shown them. */
class Shown {
  readonly tables = new Map<string, Map<string, Known>>();   // by schema and table
  private count = 0;
  private hasNews = true;

  /** `value` undefined: only the name is known. */
  note(schema: string, table: string, column: string, value: unknown, isSure: boolean): void {
    const id = JSON.stringify([schema, table]), columns = this.tables.get(id) ?? new Map<string, Known>(), known = columns.get(column);
    if (!known && this.count >= MOST_COLUMNS) return;
    const isEmpty = value === null || value === undefined, type = isEmpty ? known?.type ?? 'text' : typeOf(value), next = { type, isSure: isSure && !isEmpty };
    if (known && (isEmpty || (known.isSure && !next.isSure) || (known.type === type && known.isSure === next.isSure))) return;
    if (!known) this.count++;
    // A column of text can hold a date, and one of JSON anything.
    if (known?.isSure && known.type !== type) next.type = [known.type, type].includes('jsonb') ? 'jsonb' : 'text';
    if (known && known.type === next.type && known.isSure === next.isSure) return;
    this.tables.set(id, columns);
    columns.set(column, next);
    this.hasNews = true;
  }

  /** Null: nothing new since the last one. */
  catalog(db: string): Extract<AppEvent, { t: 'catalog' }> | null {
    if (!this.hasNews) return null;
    this.hasNews = false;
    const columns = [...this.tables].flatMap(([id, names], i) => {
      const [schema, table] = JSON.parse(id) as [string, string];
      return [...names].map(([column, { type }], at): CatalogColumn =>
        ({ tableId: i + 1, schema, table, columnId: at + 1, column, type, primaryKey: column === 'id', modifier: -1, generated: null, view: false, triggered: 0 }));
    });
    return { t: 'catalog', db, identity: db, name: db, searchPath: ['public'], columns, timeZone: null };
  }
}

const shownIn = new WeakMap<object, Map<string, Shown>>();

/** Every command has a catalog of its own in the history. */
function shownAt(store: object, run: string, db: string): Shown {
  const all = shownIn.get(store) ?? new Map<string, Shown>(), id = JSON.stringify([run, db]), shown = all.get(id) ?? new Shown();
  shownIn.set(store, all.set(id, shown));
  return shown;
}

// ---- The query

const NO_FILTER = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns', 'and', 'or', 'not.and', 'not.or']);

/** The values in a filter: `eq.abc`, `not.in.(abc,"d,e")`. */
function askedIn(filter: string): string[] {
  const [, how, value = ''] = /^(?:not\.)?(\w+)(?:\([^)]*\))?\.(.*)$/s.exec(filter) ?? [];
  return how === 'in' ? parted(value.replace(/^\(|\)$/g, '')).map(bare) : value ? [value] : [];
}

/** A value as the drivers of the other databases tell it. */
const storable = (value: unknown, name: string): Stored =>
  (typeof value === 'object' && value !== null || (isText(value) && value.length > MOST_TEXT) ? leftOut(value, name) : (value ?? null) as Scalar);

class Query {
  readonly params: Stored[] = [];
  readonly rest = new Secrets();                             // in what no column can be named for
  readonly filters: { column: string; text: string }[] = [];

  constructor(readonly call: RestCall, private readonly shown: Shown) {
    // The arguments of a function stand in no column, and of a long list only the first rows are here.
    if (call.rpc || call.sent > MOST_ROWS) this.rest.add([''], call.body);
    for (const [name, value] of call.query) {
      // `or=(token.eq.abc)` may be the only place that names the secret.
      if (/(?:^|\.)(?:and|or)$/.test(name)) for (const [, column, text] of value.matchAll(/([\w]+)\.(?:not\.)?\w+\.([^,()]+)/g)) this.rest.add([column], text);
      const isOfTable = !/[.(]|->/.test(name);
      if (!NO_FILTER.has(name) && (call.rpc || !isOfTable)) for (const text of [value, ...askedIn(value)]) this.rest.add([name.split(/->>?|\./).at(-1)!], text);
      if (NO_FILTER.has(name) || !isOfTable) continue;
      this.filters.push({ column: name, text: value });
      shown.note(call.schema, call.table, name, undefined, false);
    }
  }

  param(value: unknown, name: string): string {
    return `$${this.params.push(storable(value, name))}`;
  }

  get table(): string {
    return `${quoted(this.call.schema)}.${quoted(this.call.table)}`;
  }

  /** Only `=` between a column and a value tells which row it is. Of the others the names count, to hide what they ask for. */
  where(): string {
    const all = this.filters.map(({ column, text }) => {
      const [, not, how, value] = /^(not\.)?(\w+)(?:\([^)]*\))?\.(.*)$/s.exec(text) ?? [], name = quoted(column);
      if (value === undefined) return 'true';
      if (how === 'is') return value === 'null' ? `${name} is ${not ? 'not ' : ''}null` : `${name} ${not ? '<>' : '='} ${this.param(value, column)}`;
      if (how === 'in') return `${name} ${not ? 'not ' : ''}in (${parted(value.replace(/^\(|\)$/g, '')).map((one) => this.param(bare(one), column)).join(', ')})`;
      return `${name} ${how === 'eq' && !not ? '=' : how === 'eq' || how === 'neq' && !not ? '<>' : '>'} ${this.param(value, column)}`;
    });
    return all.length ? ` where ${all.join(' and ')}` : '';
  }

  /** The value that the filter wants `id` to have. */
  key(): RowKey | null {
    const [, id] = /^eq\.(.*)$/s.exec(this.filters.find(({ column, text }) => column === 'id' && text.startsWith('eq.'))?.text ?? '') ?? [];
    return id === undefined ? null : { id };
  }

  /** What was sent to be written. */
  rows(): Row[] {
    const rows = listOf(this.call.body).filter(isRow);
    for (const row of rows.slice(0, MOST_ROWS)) for (const [name, value] of Object.entries(row)) this.shown.note(this.call.schema, this.call.table, name, value, false);
    return rows;
  }

  text(rows: Row[]): string {
    const { method, prefer, query, table, rpc } = this.call;
    if (rpc) return `select ${quoted(table)}()`;
    if (method === 'DELETE') return `delete from ${this.table}${this.where()}`;
    const names = [...new Set(rows.slice(0, MOST_ROWS).flatMap((row) => Object.keys(row)))];
    if (method === 'PATCH') return names.length ? `update ${this.table} set ${names.map((name) => `${quoted(name)} = ${this.param(rows[0]![name], name)}`).join(', ')}${this.where()}` : `select from ${this.table}`;
    if (method !== 'POST' && method !== 'PUT') return `select from ${this.table}${this.where()}`;
    const into = `insert into ${this.table}${names.length ? ` (${names.map(quoted).join(', ')})` : ''}`;
    // More than are taken apart: which of them became which row is not told then.
    const values = !names.length ? ' default values' : this.call.sent > MOST_ROWS ? ' select' : ` values ${rows.map((row) => `(${names.map((name) => (name in row ? this.param(row[name], name) : 'default')).join(', ')})`).join(', ')}`;
    const on = parted(query.find(([name]) => name === 'on_conflict')?.[1] ?? 'id').map((name) => quoted(bare(name))).join(', ');
    const others = names.filter((name) => name !== 'id').map((name) => `${quoted(name)} = excluded.${quoted(name)}`).join(', ');
    if (/resolution=ignore-duplicates/.test(prefer)) return `${into}${values} on conflict do nothing`;
    return into + values + (/resolution=merge-duplicates/.test(prefer) || method === 'PUT' ? others ? ` on conflict (${on}) do update set ${others}` : ' on conflict do nothing' : '');
  }
}

/** How many rows a write changed. Null: the answer does not tell it. */
function countOf({ method, prefer, range, left, json, sent, got }: RestCall, isKnownRow: boolean, hasKey: boolean): number | null {
  if (/return=representation/.test(prefer) && json !== null) return got;
  if (method === 'POST' || method === 'PUT') return /resolution=ignore-duplicates/.test(prefer) ? null : Math.max(sent, 1);
  if (method === 'DELETE') return !hasKey || left === null ? null : left > 0 ? 0 : isKnownRow ? 1 : null;
  const [, none, first, last] = /^(?:(\*)|(\d+)-(\d+))\//.exec(range ?? '') ?? [];
  return none ? 0 : first ? Number(last) - Number(first) + 1 : null;
}

function errorOf({ status, json }: RestCall): Failure {
  const { code, message } = isRow(json) ? json : {};
  return { code: isText(code) ? code : null, message: isText(message) ? message.slice(0, 2_000) : `HTTP ${status}` };
}

/** `.single()` made the database take back a write that found no row. */
const foundNoRow = ({ status, json }: RestCall): boolean => status === 406 && isRow(json) && json.code === 'PGRST116' && /\b0 rows\b/.test(String(json.details));

/** Whether the history has met this row, and nobody has seen it go. */
function isThere(store: History, { db, schema, table }: TableName, key: RowKey | null): boolean {
  const id = key && Object.values(key)[0];
  const row = isText(id) ? store.rowsWithKey(id).find((one) => one.table.db === db && one.table.schema === schema && one.table.table === table) : undefined;
  return row !== undefined && !Object.keys(row.values).some((column) => store.writes({ db, schema, table, key, column })[0]?.how === 'deleted');
}

/** The events of a request. `store`: what the history knows before it. */
function eventsOf(call: RestCall, tab: string, places: Place[], store: History, run: string): AppEvent[] {
  const { id, method, base, schema, table, rpc, status, at, done } = call, db = databaseAt(base), shown = shownAt(store, run, db);
  const query = new Query(call, shown), sent = rpc ? [] : query.rows(), text = query.text(sent), isRead = /^(?:GET|HEAD)$/.test(method);
  const site = places[0] ? { file: places[0].file, line: places[0].line } : null, isSaved = status < 400, hasRows = isSaved && !rpc && (isRead || /return=representation/.test(call.prefer));
  const all = hasRows ? listOf(call.json).filter(isRow) : [], items = itemsOf(call.query.find(([name]) => name === 'select')?.[1] || '*'), rest: [string, unknown][] = [];
  if (rpc && isSaved) rest.push([table, call.json]);

  const own = (level: Level | null, more: Partial<SqlEvent>): SqlEvent => {
    const columns = level ? columnsOf(level) : [], rows = level?.rows ?? [], name = level?.table ?? table;
    for (const { name: key, column, cast } of columns) {
      shown.note(schema, name, column, undefined, false);
      if (!cast) for (const row of rows.slice(0, MOST_ROWS)) shown.note(schema, name, column, row[key], true);
    }
    return withSecrets<SqlEvent>({ t: 'sql', via: null, db, tx: null, text: `select from ${quoted(schema)}.${quoted(name)}`, params: [], requestId: id, site, stack: places, at: done, error: null, rowCount: rows.length,
      fields: columns.map(({ name: key, column }) => ({ name: key, codeName: key, tableId: 0, columnId: 0, from: { schema, table: name, column } })),
      rows: rows.slice(0, MOST_ROWS).map((row) => columns.map(({ name: key }) => (key in row ? storable(row[key], key) : { omitted: true as const }))), truncated: rows.length > MOST_ROWS || (level !== null && call.cut), ...more });
  };
  const [first, ...others] = levelsOf(table, items, all, rest), isLost = !isSaved && !isRead && foundNoRow(call), key = query.key(), isKnown = isThere(store, { db, schema, table }, key);
  const count = isLost ? 0 : !isSaved ? null : isRead || rpc ? call.got : countOf(call, isKnown, key !== null);
  const rule = !isRead && !rpc && count === 0 ? isKnown && query.filters.length === 1 ? 'there' as const : 'maybe' as const : undefined;
  for (const [name, value] of rest) query.rest.add([name], value);
  const isBlind = rest.length > 0 || rpc || method === 'HEAD', left: LeftOut = query.rest.told(call.cut || call.sent > MOST_ROWS);
  const main = own(hasRows ? first! : null, { text, params: query.params, ...(isBlind && { blind: true }), ...(rpc && method === 'POST' && { calls: true }), error: isSaved || isLost ? null : errorOf(call), rowCount: count });
  const queries = [{ ...main, secrets: [...main.secrets ?? [], ...left.secrets ?? []], ...((main.moreSecrets || left.moreSecrets) && { moreSecrets: true as const }) },
    ...others.filter(({ rows }) => rows.length).map((level) => own(level, {}))];
  const catalog = shown.catalog(db);
  return [...(catalog ? [catalog] : []), { t: 'request', id, method, path: `${URL.parse(base)?.pathname ?? ''}/${rpc ? 'rpc/' : ''}${table}`, at, ...(call.job !== null && { job: `${tab} ${call.job}` }), ...(rule && { rule }) },
    ...queries, ...(rpc && isSaved ? [{ t: 'child' as const, parent: id, id: null, at: done }] : []), { t: 'response', id, status, at: done }];
}

/** The calls in the project's own code, up to the first one that is not. */
async function placesOf({ places }: RestCall, root: string | null): Promise<Place[]> {
  const found: Place[] = [];
  if (root !== null) for (const { file, line, column, name } of places) {
    const own = await projectFile(root, file);
    if (own) found.push({ file: own, line, block: name ?? '', spot: `${line}:${column}` });
    else if (found.length) break;
    if (found.length === MOST_CALLS) break;
  }
  return found;
}

// ---- What a page tells

const turns = new WeakMap<object, Promise<unknown>>();

/** Takes what a page tells about its requests, one after the other: what a row looks like is known from the ones before. Gives those that were taken. */
export function takeCalls(store: History & { add?(events: AppEvent[], run?: string): Promise<void> }, root: string | null, run: string, tab: string, calls: unknown[]): Promise<RestCall[]> {
  const turn = (turns.get(store) ?? Promise.resolve()).then(async () => {
    const taken: RestCall[] = [];
    for (const one of calls.slice(0, MOST_AT_ONCE)) {
      const call = callOf(one);
      if (!call || store.heardOf(call.id)) continue;
      await store.add?.(eventsOf(call, tab, await placesOf(call, root), store, run), run);
      taken.push(call);
    }
    return taken;
  });
  turns.set(store, turn.catch(() => {}));
  return turn;
}

// ---- The value now

/** Where the page has to look for the value that this cell holds now. Null: the cell is in no such database, or its row is not known. */
export const lookFor = ({ db, schema, table, key, column }: TableName & { key: RowKey | null; column: string }): Look | null =>
  (isInPage(db) && key ? { base: addressIn(db), schema, table, column, key } : null);

/** What the page has found there. */
export function nowOf(store: HistoryStore, cell: TableName & { column: string }, looked: unknown): Now {
  const found = (isRow(looked) ? looked : {}) as Partial<Record<'stored' | 'gone' | 'error', unknown>>;
  if (found.gone === true) return { gone: true };
  const { stored } = found, catalog = store.known(cell.db)[0]?.catalog;
  const type = catalog && tablesOf(catalog).find(cell)?.columns.find(({ column }) => column === cell.column)?.type;
  const text = stored === undefined || (typeof stored === 'object' && stored !== null) || type === undefined || type === null ? undefined : storedText(stored as Scalar, type);
  return text === undefined ? { error: isText(found.error) ? found.error.slice(0, 200) : 'not readable' } : { stored: text };
}
