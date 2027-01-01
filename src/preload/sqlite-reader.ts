import { statSync } from 'node:fs';
import path from 'node:path';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { cellIn, columnsIn, drive, fileOf, type File, type Value } from '../questions/sqlite.js';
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
    if (!file) throw Object.assign(new Error(`no such table: ${schema}`), { code: '42P01' });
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
    return this.way.visit(schema, (ask, inside) => drive(columnsIn(inside, schema), ask));
  }

  async cell(_ask: unknown, cell: Cell): Promise<string | null | undefined> {
    return patiently(() => this.way.visit(cell.schema, (ask, inside) => drive(cellIn(inside, cell), ask)));
  }
}

function quietlyNone<T>(step: () => T[]): T[] {
  try {
    return step();
  } catch {
    return [];
  }
}
