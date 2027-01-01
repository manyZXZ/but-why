import { hash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { Catalog, CatalogColumn, Cell } from '../shared/protocol.js';

export type Value = string | number | bigint | null | Uint8Array;
/** Each `yield` is a question and gives its rows. So the same steps serve the process that has the file open and one that has to wait for every answer. */
export type Steps<T> = Generator<{ sql: string; params: (string | number)[] }, T, Value[][]>;

/** Takes the steps at once: nothing else happens between two questions. The error of a question goes into the steps, where a `try` can catch it. */
export function drive<T>(steps: Steps<T>, ask: (sql: string, ...params: (string | number)[]) => Value[][]): T {
  let step = steps.next();
  while (!step.done) {
    const { sql, params } = step.value;
    let rows: Value[][];
    try {
      rows = ask(sql, ...params);
    } catch (error) {
      step = steps.throw(error);
      continue;
    }
    step = steps.next(rows);
  }
  return step.value;
}

/** The same with answers that take their time. */
export async function driveLater<T>(steps: Steps<T>, ask: (sql: string, params: (string | number)[]) => Promise<Value[][]>): Promise<T> {
  let step = steps.next();
  while (!step.done) {
    const { sql, params } = step.value;
    let rows: Value[][];
    try {
      rows = await ask(sql, params);
    } catch (error) {
      step = steps.throw(error);
      continue;
    }
    step = steps.next(rows);
  }
  return step.value;
}

const TRIES = 5, PAUSE = 200;                                // ms

/** Another process may be writing. SQLite would wait for it, and the app with it. */
export async function patiently<T>(step: () => T | Promise<T>): Promise<T> {
  for (let left = TRIES; ; left--) {
    try {
      return await step();
    } catch (error) {
      if (!left || !/^SQLITE_(?:BUSY|LOCKED)/.test(String((error as { code?: unknown }).code))) throw error;
      await setTimeout(PAUSE, null, { ref: false });
    }
  }
}

export interface File { path: string; id: string; ino: bigint }

/** `id` is another one when the file was deleted and made again. It comes to the page, which need not know where the file lies. Null: SQLite has it from somewhere else. */
export function fileOf(name: string): File | null {
  try {
    const file = realpathSync.native(path.resolve(name)), { ino, birthtimeNs } = statSync(file, { bigint: true }), folder = statSync(path.dirname(file), { bigint: true });
    // Where a file system does not know when a file was made, this is the time of its last change. A folder has changed since, at the latest when it got this file.
    const born = folder.birthtimeNs === folder.ctimeNs ? 0 : birthtimeNs;
    return { path: file, id: `${path.basename(file)}:${hash('sha256', `${file}:${ino}:${born}`).slice(0, 16)}`, ino };
  } catch {
    return null;
  }
}

/** Why nothing is read from what is at its place now. */
export const fileGone = (): Error => Object.assign(new Error('The file of the database is gone'), { code: '3D000' });
export const fileReplaced = (): Error => new Error('Another file has taken the place of the one that the app has open');

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const COLUMNS = `select l.name, l.type, l.wr, l.strict, x.cid, x.name, x.type, x.pk, x.hidden from pragma_table_list l join pragma_table_xinfo(l.name, l.schema) x
  where l.schema = ? and l.name not like 'sqlite\\_%' escape '\\'`;
type ColumnRow = [table: string, kind: string, isWithoutRowId: bigint, isStrict: bigint, id: bigint, column: string, type: string, place: bigint, hidden: bigint];

const question = (sql: string, ...params: (string | number)[]) => ({ sql, params });

/** The columns of each table of a schema. `inside`: what it is called where the questions are asked. */
export function* columnsIn(inside: string, schema: string): Steps<CatalogColumn[][]> {
  const master = `${quote(inside)}.sqlite_master`;
  const rows = (yield question(`${COLUMNS} and l.type = 'table'`, inside)) as ColumnRow[];
  // One that uses a table or a module that is not here must not cost us the others.
  for (const [name] of (yield question("select name from pragma_table_list where schema = ? and type in ('view', 'virtual')", inside)) as [string][]) {
    try {
      rows.push(...(yield question(`${COLUMNS} and l.name = ?`, inside, name)) as ColumnRow[]);
    } catch {
      // it has no columns then
    }
  }
  const numbered = new Set(((yield question(`select m.name from ${master} m where m.type = 'table' and not exists (select 1 from pragma_index_list(m.name, ?) where origin = 'pk')`, inside)) as [string][])
    .map(([name]) => name));
  // The key of a row may then be written in other letters than the row has it.
  const collations = new Map(((yield question(`select m.name, x.name, x.coll from ${master} m join pragma_index_list(m.name, ?) l join pragma_index_xinfo(l.name, ?) x
    where m.type = 'table' and l.origin = 'pk' and x.key = 1 and x.coll <> 'BINARY' collate nocase`, inside, inside)) as [string, string, string][]).map(([table, column, collation]) => [`${table}\n${column}`, collation.toLowerCase()]));
  const hasMoreKeys = new Set(((yield question(`select distinct m.name from ${master} m join pragma_index_list(m.name, ?) l where m.type = 'table' and l."unique" and l.origin <> 'pk'`, inside)) as [string][]).map(([name]) => name));
  const triggered = bitsOf((yield question(`select tbl_name, sql from ${master} where type = 'trigger'`)) as [string, string][]);
  const texts = new Map(rows.some((row) => row[8] > 1n) ? (yield question(`select name, sql from ${master} where type = 'table'`)) as [string, string][] : []);
  const tables = new Map<string, ColumnRow[]>();
  for (const row of rows) tables.set(row[0], [...tables.get(row[0]) ?? [], row]);
  return [...tables].map(([table, columns]) => columns.map(([, kind, isWithoutRowId, isStrict, id, column, type, place, hidden]): CatalogColumn => {
    const isNumber = place > 0n && !isWithoutRowId && /^integer$/i.test(type) && numbered.has(table) && columns.filter((one) => one[7] > 0n).length === 1;
    const collation = collations.get(`${table}\n${column}`), kindOf = isNumber ? 'int8' : collation && collation !== 'nocase' ? 'citext' : typeOf(type, isStrict > 0n);
    const onlyKey = kind === 'table' && columns.some((one) => one[7] > 0n) && !hasMoreKeys.has(table);
    return { tableId: 0, schema, table, columnId: Number(id) + 1, column, type: kindOf, primaryKey: place > 0n, modifier: -1,
      generated: hidden > 1n && kind === 'table' ? sourcesOf(column, columns.map((one) => one[5]), texts.get(table) ?? '') : null, view: kind === 'view',
      triggered: triggered.get(table.toLowerCase()) ?? 0, ...(hidden === 1n && { hidden: true as const }),
      ...(isNumber && { auto: true as const }), ...(collation === 'nocase' && { anyCase: true as const }), ...(onlyKey && { onlyKey: true as const }), ...(/^\s*(?:decimal|dec|numeric)\b/i.test(type) && { decimal: true as const }) };
  }));
}

/** `tables`: the columns of each table in these schemas. */
export const catalogWith = (identity: string, name: string, schemas: string[], tables: CatalogColumn[][]): Omit<Catalog, 'db'> =>
  ({ dialect: 'sqlite', identity, name, searchPath: ['temp', ...schemas.filter((schema) => schema !== 'temp')], timeZone: null,
    columns: tables.flatMap((columns, i) => columns.map((column) => ({ ...column, tableId: i + 1 }))) });

/** What a cell holds now, as `cell` of `Questions` tells it. */
export function* cellIn(inside: string, { table, key, column }: Cell): Steps<string | null | undefined> {
  let rows: Value[][];
  try {
    const own = (yield question('select name, type from pragma_table_xinfo(?, ?) where pk > 0', table, inside)) as [string, string][], given = Object.entries(key ?? {});
    if (!own.length || own.length !== given.length || given.some(([name]) => !own.some(([one]) => one === name))) {
      throw Object.assign(new Error(`This is not the primary key of ${table}`), { code: '42703' });
    }
    // A column that converts nothing can hold 5 or '5', and the text of a key does not say which.
    const parts = given.map(([name, value]) => {
      const isEither = typeOf(own.find(([one]) => one === name)![1], false) === 'blob' && /^-?\d+(?:\.\d+)?$/.test(value);
      if (!isEither) return { sql: `t.${quote(name)} = ?`, params: [value] };
      // A whole number goes as a text too: on its way to another process a long one would be rounded.
      return value.includes('.') ? { sql: `t.${quote(name)} in (?, ?)`, params: [value, Number(value)] } : { sql: `t.${quote(name)} in (?, cast(? as numeric))`, params: [value, value] };
    });
    rows = yield question(`select t.${quote(column)} from ${quote(inside)}.${quote(table)} t where ${parts.map(({ sql }) => sql).join(' and ')} limit 2`, ...parts.flatMap(({ params }) => params));
  } catch (error) {
    throw /^no such (?:table|column)/.test((error as Error).message) ? Object.assign(error as Error, { code: '42P01' }) : error;
  }
  if (rows.length > 1) throw new Error('More than one row has this key');
  const [value] = rows[0] ?? [undefined];
  if (value instanceof Uint8Array) throw new Error('This cell holds binary data');
  return value === undefined || value === null ? value : String(value);
}

/** By SQLite's rules for the words in a type. `any`: it keeps every value, and makes a number of a text that looks like one. `blob`: it changes nothing. */
function typeOf(declared: string, isStrict: boolean): string {
  if (/INT/i.test(declared)) return 'any';
  if (/CHAR|CLOB|TEXT/i.test(declared)) return 'text';
  return !declared || /BLOB/i.test(declared) || (isStrict && /^any$/i.test(declared)) ? 'blob' : 'any';
}

const NAME = String.raw`(?:"(?:[^"]|"")*"|${'`'}[^${'`'}]*${'`'}|\[[^\]]*\]|[^\s"${'`'}.;(\[]+)`;
const HEAD = /\b(insert|update|delete)\b(?:\s+of\b[^]*?)?\s+on\s/i;
const CHANGES = new RegExp(String.raw`\b(?:update(?:\s+or\s+\w+)?|into|delete\s+from)\s+(${NAME})`, 'gi');
const BITS: Record<string, number> = { insert: 4, delete: 8, update: 16 };
const plainName = (name: string): string => name.replace(/^["\`[]|["\`\]]$/g, '').replaceAll('""', '"').toLowerCase();

/**
 * By table: what its triggers can change in the row itself, or stop. Here that is done after the row is written, by a statement on the same table.
 * What a trigger does to other tables is not told.
 */
function bitsOf(triggers: [table: string, text: string][]): Map<string, number> {
  const all = new Map<string, number>();
  for (const [table, text] of triggers) {
    const own = table.toLowerCase(), bare = text.replace(/'(?:[^']|'')*'|--.*|\/\*[^]*?\*\//g, ' '), begin = bare.search(/\bbegin\b/i), body = bare.slice(begin);
    const event = HEAD.exec(bare.slice(0, begin))?.[1]?.toLowerCase();
    const isOwn = /\braise\s*\(\s*ignore\b/i.test(body) || [...body.matchAll(CHANGES)].some(([, name]) => plainName(name!) === own);
    if (event && isOwn) all.set(own, (all.get(own) ?? 0) | BITS[event]!);
  }
  return all;
}

/** The columns that a generated one is computed from, by the names in its expression. */
function sourcesOf(column: string, columns: string[], text: string): string[] {
  const others = columns.filter((one) => one !== column), mark = (name: string): string => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = new RegExp(String.raw`(?<![\w$])["\`\[]?${mark(column)}["\`\]]?(?![\w$])[^,()]*(?:\([\d\s,]*\)[^,()]*)?\bas\s*\(`, 'i').exec(text);
  if (!start) return others;
  let end = start.index + start[0].length;
  const from = end;
  for (let depth = 1; depth && end < text.length; end++) depth += text[end] === '(' ? 1 : text[end] === ')' ? -1 : 0;
  const expression = text.slice(from, end);
  return others.filter((one) => new RegExp(String.raw`(?<![\w$])${mark(one)}(?![\w$])`, 'i').test(expression));
}
