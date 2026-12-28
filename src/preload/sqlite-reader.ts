import { hash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { setImmediate, setTimeout } from 'node:timers/promises';
import type { Catalog, CatalogColumn, Cell } from '../shared/protocol.js';
import { systemTexts } from '../shared/text.js';
import { runWithCall } from './context.js';
import { quietly } from './guard.js';
import { outside } from './link.js';
import { addReader, forgetReader, noWay, refreshCatalog, type Questions } from './reader.js';
import type { Database, Options } from './sqlite.js';

/** Where a connection of the app goes, and what the tool can ask there. */
export interface Place {
  db: string;
  /** A statement ran, so there is something to ask for. */
  used(): void;
  /** The app has changed tables, with this text. */
  changed(text: string): void;
  closed(): void;
}

type Value = string | number | bigint | null | Uint8Array;
type Ask = (sql: string, ...params: (string | number | bigint)[]) => Value[][];
type DatabaseClass = { new (file: string, options: object): Database; prototype: Database };
/** Runs `step` with a way to ask the database that the app calls `schema`. `inside`: what it is called there. */
type Visit = <T>(schema: string, step: (ask: Ask, inside: string) => T) => T;
interface Way { visit: Visit; schemas(): string[] }

/** The library's own class, also when the app extends it. With another copy of SQLite in one process, closing a file would drop the locks of the app. */
function classOf(db: Database): DatabaseClass {
  let own: object = db;
  for (let p = Object.getPrototypeOf(db); p; p = Object.getPrototypeOf(p)) if (Object.hasOwn(p, 'prepare')) own = p;
  return own.constructor as DatabaseClass;
}

const asTool = <T>(step: () => T): T => runWithCall({ requestId: null, site: null }, 'tool', step);
/** Not `db.prepare`: the app may have put a method of its own there. */
const askOf = (Class: DatabaseClass, db: Database): Ask => (sql, ...params) =>
  asTool(() => Class.prototype.prepare.call(db, sql).raw().safeIntegers().all(...params) as Value[][]);

const files = new Map<string, FilePlace>();                  // by path
let count = 0;                                               // of the databases in memory

export function placeOf(db: Database, options: Options): Place {
  const Class = classOf(db), file = db.memory ? null : fileOf(db.name.trim());        // as the library opens it
  if (!file) return new MemoryPlace(db, Class, options);
  const known = files.get(file.path), place = known?.db === `sqlite:${file.id}` ? known : new FilePlace(file, Class, options);
  if (known && known !== place) known.closed(true);          // the app has put another file in its place
  files.set(file.path, place);
  return { db: place.db, used: () => place.used(), changed: (text) => place.changed(text, askOf(Class, db), !options.verbose), closed: () => {} };
}

interface File { path: string; id: string; ino: bigint }

/** `id` is another one when the file was deleted and made again. It comes to the page, which need not know where the file lies. Null: SQLite has it from somewhere else. */
function fileOf(name: string): File | null {
  try {
    const file = realpathSync.native(path.resolve(name)), { ino, birthtimeNs } = statSync(file, { bigint: true }), folder = statSync(path.dirname(file), { bigint: true });
    // Where a file system does not know when a file was made, this is the time of its last change. A folder has changed since, at the latest when it got this file.
    const born = folder.birthtimeNs === folder.ctimeNs ? 0 : birthtimeNs;
    return { path: file, id: `${path.basename(file)}:${hash('sha256', `${file}:${ino}:${born}`).slice(0, 16)}`, ino };
  } catch {
    return null;
  }
}

/** Reads through a connection of its own, which is open only while it reads: nobody could delete the file on Windows before it is closed. */
class FilePlace {
  readonly db: string;
  private readonly attached = new Map<string, string | null>();                        // by the name the app gives it. Null: two connections use the name for two files
  private isKnown = false;
  private readonly renewed = renewal(() => this.db);

  constructor(private readonly file: File, private readonly Class: DatabaseClass, private readonly options: Options) {
    this.db = `sqlite:${file.id}`;
  }

  used(): void {
    if (this.isKnown) return;
    this.isKnown = true;
    addReader(this.db, nobody, new Sqlite({ visit: this.visit, schemas: () => ['main', ...this.attached.keys()] }, this.file.id, path.basename(this.file.path)));
  }

  changed(text: string, ask: Ask, isSilent: boolean): void {
    if (/\battach\b/i.test(text) && isSilent) {
      for (const [name, file] of ask("select name, file from pragma_database_list where name not in ('main', 'temp') and file <> ''") as [string, string][]) {
        this.attached.set(name, (this.attached.get(name) ?? file) === file ? file : null);
      }
    }
    if (this.isKnown) this.renewed();
  }

  closed(isReplaced: boolean): void {
    if (isReplaced && this.isKnown) forgetReader(this.db);
  }

  private readonly visit: Visit = (schema, step) => {
    const file = schema === 'main' ? this.file.path : this.attached.get(schema);
    if (!file) throw new Error(`no such table: ${schema}`);
    const now = statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!now) throw Object.assign(new Error('The file of the database is gone'), { code: '3D000' });
    // Only on Windows an open file cannot be replaced.
    if (schema === 'main' && now.ino !== this.file.ino) throw new Error('Another file has taken the place of the one that the app has open');
    return asTool(() => {
      const { nativeBinding } = this.options;
      const own = new this.Class(file, { readonly: true, fileMustExist: true, timeout: 0, ...(nativeBinding !== undefined && { nativeBinding }) });
      try {
        return step(askOf(this.Class, own), 'main');
      } finally {
        own.close();
      }
    });
  };
}

/** Nobody else can open a database in memory, so the tool asks through the app's own connection. */
class MemoryPlace implements Place {
  readonly db = `sqlite:memory:${process.pid}:${++count}`;
  private readonly own: WeakRef<Database>;
  private isKnown = false;
  private readonly renewed = renewal(() => this.db);

  constructor(db: Database, private readonly Class: DatabaseClass, private readonly options: Options) {
    this.own = new WeakRef(db);
    forgotten.register(db, this);
  }

  used(): void {
    if (this.isKnown) return;
    this.isKnown = true;
    const schemas = (): string[] => this.visit('main', (ask) => (ask('select name from pragma_database_list') as [string][]).map(([name]) => name));
    addReader(this.db, nobody, new Sqlite({ visit: this.visit, schemas }, this.db, ':memory:'));
  }

  changed(): void {
    if (this.isKnown) this.renewed();
  }

  closed(): void {
    if (this.isKnown) forgetReader(this.db);
    this.isKnown = false;
  }

  private readonly visit: Visit = (schema, step) => {
    const db = this.own.deref();
    if (this.options.verbose) throw noWay(systemTexts().tool.logged);
    if (!db?.open) throw new Error('The database connection is not open');
    // What a transaction has written so far may still be taken back.
    if (db.inTransaction) throw Object.assign(new Error('A transaction is open'), { code: 'SQLITE_BUSY' });
    return step(askOf(this.Class, db), schema);
  };
}

const forgotten = new FinalizationRegistry<MemoryPlace>((place) => quietly(() => place.closed()));

/** `Sqlite` has a way of its own. */
const nobody = (): Promise<never> => Promise.reject(new Error('nobody asks this way'));

const PAUSE = 100;                                           // ms

/** Reads the catalog again, once for all that changes in a moment. */
function renewal(nameOf: () => string): () => void {
  let isComing = false;
  return () => {
    if (isComing) return;
    isComing = true;
    outside(() => quietly(async () => {
      await setTimeout(PAUSE, null, { ref: false });
      isComing = false;
      await refreshCatalog(nameOf()).catch(() => {});        // it may be gone by now
    }));
  };
}

const TRIES = 5;

/** Another process may be writing. SQLite would wait for it, and the app with it. */
async function patiently<T>(step: () => T): Promise<T> {
  for (let left = TRIES; ; left--) {
    try {
      return step();
    } catch (error) {
      if (!left || !/^SQLITE_(?:BUSY|LOCKED)/.test(String((error as { code?: unknown }).code))) throw error;
      await setTimeout(PAUSE * 2, null, { ref: false });
    }
  }
}

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const COLUMNS = `select l.name, l.type, l.wr, l.strict, x.cid, x.name, x.type, x.pk, x.hidden from pragma_table_list l join pragma_table_xinfo(l.name, l.schema) x
  where l.schema = ? and l.name not like 'sqlite\\_%' escape '\\'`;
type ColumnRow = [table: string, kind: string, isWithoutRowId: bigint, isStrict: bigint, id: bigint, column: string, type: string, place: bigint, hidden: bigint];

class Sqlite implements Questions {
  constructor(private readonly way: Way, private readonly identity: string, private readonly name: string) {}

  async catalog(): Promise<Omit<Catalog, 'db'>> {
    await setImmediate();                                    // the app is in the middle of its work
    return patiently(() => {
      const schemas = this.way.schemas(), tables: CatalogColumn[][] = [];
      for (const schema of schemas) {
        tables.push(...schema === 'main' ? this.columnsIn(schema) : quietlyNone(() => this.columnsIn(schema)));
      }
      return { dialect: 'sqlite' as const, identity: this.identity, name: this.name, searchPath: ['temp', ...schemas.filter((schema) => schema !== 'temp')], timeZone: null,
        columns: tables.flatMap((columns, i) => columns.map((column) => ({ ...column, tableId: i + 1 }))) };
    });
  }

  private columnsIn(schema: string): CatalogColumn[][] {
    return this.way.visit(schema, (ask, inside) => {
      const master = `${quote(inside)}.sqlite_master`;
      const rows = ask(`${COLUMNS} and l.type = 'table'`, inside) as ColumnRow[];
      // One that uses a table or a module that is not here must not cost us the others.
      for (const [name] of ask("select name from pragma_table_list where schema = ? and type in ('view', 'virtual')", inside) as [string][]) {
        rows.push(...quietlyNone(() => ask(`${COLUMNS} and l.name = ?`, inside, name) as ColumnRow[]));
      }
      const numbered = new Set((ask(`select m.name from ${master} m where m.type = 'table' and not exists (select 1 from pragma_index_list(m.name, ?) where origin = 'pk')`, inside) as [string][])
        .map(([name]) => name));
      // The key of a row may then be written in other letters than the row has it.
      const collations = new Map((ask(`select m.name, x.name, x.coll from ${master} m join pragma_index_list(m.name, ?) l join pragma_index_xinfo(l.name, ?) x
        where m.type = 'table' and l.origin = 'pk' and x.key = 1 and x.coll <> 'BINARY' collate nocase`, inside, inside) as [string, string, string][]).map(([table, column, collation]) => [`${table}\n${column}`, collation.toLowerCase()]));
      const hasMoreKeys = new Set((ask(`select distinct m.name from ${master} m join pragma_index_list(m.name, ?) l where m.type = 'table' and l."unique" and l.origin <> 'pk'`, inside) as [string][]).map(([name]) => name));
      const triggered = bitsOf(ask(`select tbl_name, sql from ${master} where type = 'trigger'`) as [string, string][]);
      const texts = new Map(rows.some((row) => row[8] > 1n) ? ask(`select name, sql from ${master} where type = 'table'`) as [string, string][] : []);
      const tables = new Map<string, ColumnRow[]>();
      for (const row of rows) tables.set(row[0], [...tables.get(row[0]) ?? [], row]);
      return [...tables].map(([table, columns]) => columns.map(([, kind, isWithoutRowId, isStrict, id, column, type, place, hidden]): CatalogColumn => {
        const isNumber = place > 0n && !isWithoutRowId && /^integer$/i.test(type) && numbered.has(table) && columns.filter((one) => one[7] > 0n).length === 1;
        const collation = collations.get(`${table}\n${column}`), kindOf = isNumber ? 'int8' : collation && collation !== 'nocase' ? 'citext' : typeOf(type, isStrict > 0n);
        const onlyKey = kind === 'table' && columns.some((one) => one[7] > 0n) && !hasMoreKeys.has(table);
        return { tableId: 0, schema, table, columnId: Number(id) + 1, column, type: kindOf, primaryKey: place > 0n, modifier: -1,
          generated: hidden > 1n && kind === 'table' ? sourcesOf(column, columns.map((one) => one[5]), texts.get(table) ?? '') : null, view: kind === 'view',
          triggered: triggered.get(table.toLowerCase()) ?? 0, ...(isNumber && { auto: true as const }), ...(collation === 'nocase' && { anyCase: true as const }), ...(onlyKey && { onlyKey: true as const }) };
      }));
    });
  }

  async cell(_ask: unknown, { schema, table, key, column }: Cell): Promise<string | null | undefined> {
    const rows = await patiently(() => this.way.visit(schema, (ask, inside) => {
      const own = ask('select name, type from pragma_table_xinfo(?, ?) where pk > 0', table, inside) as [string, string][], given = Object.entries(key ?? {});
      if (!own.length || own.length !== given.length || given.some(([name]) => !own.some(([one]) => one === name))) {
        throw Object.assign(new Error(`This is not the primary key of ${table}`), { code: '42703' });
      }
      // A column that converts nothing can hold 5 or '5', and the text of a key does not say which.
      const parts = given.map(([name, value]) => {
        const isEither = typeOf(own.find(([one]) => one === name)![1], false) === 'blob' && /^-?\d+(?:\.\d+)?$/.test(value);
        return { sql: `t.${quote(name)} ${isEither ? 'in (?, ?)' : '= ?'}`, params: isEither ? [value, value.includes('.') ? Number(value) : BigInt(value)] : [value] };
      });
      return ask(`select t.${quote(column)} from ${quote(inside)}.${quote(table)} t where ${parts.map(({ sql }) => sql).join(' and ')} limit 2`, ...parts.flatMap(({ params }) => params));
    })).catch((error: Error) => {
      throw /^no such (?:table|column)/.test(error.message) ? Object.assign(error, { code: '42P01' }) : error;
    });
    if (rows.length > 1) throw new Error('More than one row has this key');
    const [value] = rows[0] ?? [undefined];
    if (value instanceof Uint8Array) throw new Error('This cell holds binary data');
    return value === undefined || value === null ? value : String(value);
  }
}

function quietlyNone<T>(step: () => T[]): T[] {
  try {
    return step();
  } catch {
    return [];
  }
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
