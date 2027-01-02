import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Mysql } from '../questions/mysql.js';
import { Postgres } from '../questions/postgres.js';
import { catalogWith, cellIn, columnsIn, driveLater, fileGone, fileOf, fileReplaced, patiently, type Steps, type Value } from '../questions/sqlite.js';
import { KEEP, NO_WAY, type Ask, type Questions } from '../questions/types.js';
import type { Answer, Catalog, Cell, Command, DatabaseEvent, Failure, Scalar, Stored } from '../shared/protocol.js';
import { systemTexts } from '../shared/text.js';

type Question = Omit<Extract<Command, { do: 'ask' }>, 'id'>;
/** Has one question run in the process, and gives the rows as they came. */
type Send = (sql: string, params: Scalar[], keep: number) => Promise<Stored[][]>;
/** A database under the name that the processes of one command give it. */
interface Remote { run: string; event: DatabaseEvent; from: string;                          // the last event about it, and the process that sent it
  file: string | null;                                       // SQLite: the id of the file that has this name now, as far as we know
  processes: Map<string, number>;                            // that use this name, and when they last told of it
  send: Send;
  questions: Questions | null;                               // that know the last catalog
  reading: Promise<void> | null; next: Promise<void> | null;                                 // the catalog that is being read, and the one after it
  wait: number | null;                                       // ms before another attempt, if the next one fails. Null: nobody has told of anything that the last catalog lacks
  again: NodeJS.Timeout | undefined }                        // that other attempt. Never while a catalog is being read

const HEDGE = 200;                                           // ms after which another process with the same database is asked too
const OF_SQLITE = /:[0-9a-f]{16}$/;                          // how the identity of a file ends, see `fileOf`
const ARRIVAL = 5_000;                                       // ms until a process that has told of a database must have opened its way for questions
const AGAIN = 100;                                           // ms between two looks for it
const LONGEST = 60_000;                                      // ms between two attempts to read a catalog
/** Codes of Postgres and MySQL, by number and by name, for a database that is not there. */
const ABSENT = /^(?:3D000|1049|ER_BAD_DB_ERROR)$/;
/** What else can be named in the terminal: a number, an SQLSTATE or a code of SQLite. */
const CODE = /^(?:\d{1,6}|(?=[A-Z]*\d)[0-9A-Z]{5}|SQLITE_\w{1,50})$/;
/** The words for the others, by what comes as their code. `timeout` comes without one. */
const REASONS: [string, RegExp][] = [
  ['signIn', /^(?:28P01|28000|1045|1044|1698|ER_ACCESS_DENIED_ERROR|ER_DBACCESS_DENIED_ERROR|ER_ACCESS_DENIED_NO_PASSWORD_ERROR)$/],
  ['permission', /^(?:42501|1142|1143|ER_TABLEACCESS_DENIED_ERROR|ER_COLUMNACCESS_DENIED_ERROR)$/],
  ['connections', /^(?:53300|08004|1040|1203|1226|ER_CON_COUNT_ERROR|ER_TOO_MANY_USER_CONNECTIONS|ER_USER_LIMIT_REACHED)$/],
  ['noAnswer', /^(?:timeout|57P03|08\w{3}|ECONNREFUSED|ETIMEDOUT|2002|2003|2013)$/],
];

/** The databases of processes that only run questions, as those of another language. What to ask, and what the answers mean, is known here. */
export class RemoteDatabases {
  private readonly databases = new Map<string, Remote>();

  /**
   * `isKept`: whether the history still has this name.
   * `ask`: null if no process of this command is there. `add` takes the catalogs. `isThere`: whether a process can still say something, null if it has never opened its way for
   * questions. `wait`: ms after the first catalog that could not be read. `forget`: another database has this name from now on. `tell`: says to the command of a run why a catalog of it could not be read.
   */
  constructor(private readonly ask: (run: string, question: Question) => Promise<Answer | null> | null, private readonly add: (event: { t: 'catalog' } & Catalog, run: string, from: string) => void,
    private readonly isThere: (process: string, late?: number) => boolean | null = () => true, private readonly wait = 5_000,
    private readonly forget: (run: string, db: string) => void = () => {},
    private readonly tell: (run: string, name: string) => void = () => {},
    private readonly isKept: (run: string, db: string) => boolean = () => false) {}

  /** Asks for the catalog, again after every change of the tables, and until it has one. Nobody waits for it here: the events that came with this one must go on. */
  told(event: DatabaseEvent, run: string, from: string): void {
    const id = idOf(run, event.db);
    let database = this.databases.get(id);
    if (!database) {
      // Not before the history does: of a name that only it still has, nobody would notice that its file was replaced. It keeps a name also
      // while what a command wrote waits: the catalog may be read through a process that comes later.
      for (const [other, its] of this.databases) {
        if (![...its.processes.keys()].some((process) => this.isThere(process) ?? true) && !this.isKept(its.run, its.event.db)) this.databases.delete(other);
      }
      const send: Send = (sql, params, keep) => this.rows(database!, { do: 'ask', db: database!.event.db, sql, params, keep });
      this.databases.set(id, database = { run, event, from, file: null, processes: new Map(), send, questions: null, reading: null, next: null, wait: null, again: undefined });
    }
    Object.assign(database, { event, from, wait: this.wait });
    database.processes.set(from, Date.now());
    this.renew(database).catch(() => {});
  }

  /**
   * To be called before the events under this name are added. In Node a file that was made anew is a database with a new name. Here it keeps the name, and the process may not notice:
   * on Linux it can have the number of the old one. What the app sent in the few ms around that may still go to the wrong one of the two.
   */
  used(run: string, db: string): void {
    const database = this.databases.get(idOf(run, db));
    if (!database) return;
    const hasGivenUp = database.wait !== null && !database.reading && !database.again;                          // no process was there, but now one says something
    if (!this.rebind(database) && !hasGivenUp) return;
    database.wait = this.wait;
    this.renew(database).catch(() => {});
  }

  has(run: string, db: string): boolean {
    return this.databases.has(idOf(run, db));
  }

  /** Reads the catalog again. Resolves when `add` has it. */
  async catalog(run: string, db: string): Promise<void> {
    await this.renew(this.databaseOf(run, db));
  }

  /** What the database holds in this cell now. `limit`: ms for all questions together. */
  async read(run: string, db: string, cell: Cell, limit: number): Promise<{ value: string | null } | { gone: true } | { error: Failure }> {
    const value = this.cellNow(run, db, cell).then((value) => (value === undefined ? { gone: true as const } : { value }),
      ({ code, message }: Error & { code?: unknown }) => ({ error: { code: typeof code === 'string' ? code : null, message } }));
    return Promise.race([value, sleep(limit, { error: { code: null, message: 'timeout' } }, { ref: false })]);
  }

  private async cellNow(run: string, db: string, cell: Cell): Promise<string | null | undefined> {
    const database = this.databaseOf(run, db);
    if (!Object.keys(cell.key ?? {}).length) throw new Error('The row of this cell is not known');
    if (!database.questions || database.questions.knows?.(cell) === false) await this.renew(database);         // the table is newer than our catalog
    return database.questions!.cell(textsOnly(database.send), cell);
  }

  /** Whether another attempt makes sense. A process that has told of a database and cannot be asked some time later has probably ended before it could, and nobody will tell us. */
  private mayAnswer(database: Remote): boolean {
    const { processes } = database;
    return this.others(database).length > 0 || [...processes].some(([process, told]) => this.isThere(process) ?? Date.now() - told < ARRIVAL);
  }

  /** Binds the name to the file that is there now. True: that is another one than before, and the catalog of the old one is forgotten. While there is no file, nothing is. */
  private rebind(database: Remote): boolean {
    const { run, event, file } = database, now = event.dialect === 'sqlite' ? fileOf(event.file ?? '')?.id : undefined;
    if (!now || now === file) return false;
    database.file = now;
    if (file) this.forget(run, event.db);
    return file !== null;
  }

  private databaseOf(run: string, db: string): Remote {
    const database = this.databases.get(idOf(run, db));
    if (!database) throw new Error('not connected');
    return database;
  }

  /** This process can be asked from now on. Where the attempts have ended because it could not, they begin anew. */
  heard(process: string): void {
    for (const database of this.databases.values()) {
      // Also a name that the history has dropped while the process was away: it may go on without telling it again.
      const has = (): boolean => !!database.questions && this.isKept(database.run, database.event.db);
      if (has() || !database.processes.has(process)) continue;
      database.wait = this.wait;
      void Promise.resolve(database.reading).catch(() => {}).then(() => (has() ? undefined : this.renew(database))).catch(() => {});
    }
  }

  /** One catalog after the other. Who wants one while another is being read gets the one after it: the tables may have changed since that one began. */
  private renew(database: Remote): Promise<void> {
    if (!database.reading) return database.reading = this.attempt(database).finally(() => { database.reading = null; });
    return database.next ??= database.reading.catch(() => {}).then(() => {
      database.next = null;
      return this.renew(database);
    });
  }

  /**
   * Nothing of a database can be shown before its catalog is here, so what was told is tried again until it works, in the end once a minute. A pooler that has no connection left is
   * not spared here: that limit (`PATIENCE` in reader.ts) belongs to the process that opens the connections.
   */
  private async attempt(database: Remote): Promise<void> {
    const { run, event, wait } = database;
    clearTimeout(database.again);
    Object.assign(database, { again: undefined, wait: null });                       // `wait` is set again when more is told from now on: that gets a catalog of its own
    this.rebind(database);                                   // what still waits for a catalog must not be read with that of another file
    try {
      await this.readCatalog(database);
    } catch (error) {
      const { file } = database;
      this.used(run, event.db);                              // if the file was replaced in the meantime, it is read again at once
      if (database.file === file) this.failed(run, error as Error & { code?: unknown });
      if (wait !== null && database.wait === null && (error as { code?: unknown }).code !== NO_WAY) {
        database.wait = Math.min(wait * 2, LONGEST);
        database.again = setTimeout(() => {
          database.again = undefined;
          if (this.databases.get(idOf(run, event.db)) === database && this.mayAnswer(database)) this.renew(database).catch(() => {});
        }, wait).unref();
      }
      throw error;
    }
  }

  /**
   * One word for why, from the code alone: what a driver says can name who signs in, and with what. Silent about a database that is not there, as reader.ts is, and about a
   * process that is gone: there is nobody whose values would lack a source. The command says each line once.
   */
  private failed(run: string, { code, message }: Error & { code?: unknown }): void {
    const its = typeof code === 'string' || typeof code === 'number' ? String(code) : '';
    if (message === 'not connected' || ABSENT.test(its)) return;
    if (its === NO_WAY) return this.tell(run, `noWay ${message === systemTexts().tool.pglite ? 'pglite' : 'failed'}`);
    const known = REASONS.find(([, codes]) => codes.test(its || message))?.[0];
    this.tell(run, `noReader ${known ?? (CODE.test(its) ? its : 'failed')}`);
  }

  private async readCatalog(database: Remote): Promise<void> {
    const { run, event, from, send } = database, questions = questionsFor(event, send);
    const catalog = await questions.catalog(textsOnly(send), KEEP);
    database.questions = questions;                          // until now a card was answered by the last ones, which know the last catalog
    this.add({ t: 'catalog', db: event.db, ...catalog }, run, from);
    // Who has no catalog of this database, as a command that has ended, can have one now.
    for (const other of this.databases.values()) {
      if (other.questions || other.reading || !isSame(database, other)) continue;
      other.wait = this.wait;
      this.renew(other).catch(() => {});
    }
  }

  /** The other entries of the same database with a process that is there now. One that has just ended would not answer, and its run may hold others that stay silent. */
  private others(database: Remote): Remote[] {
    return [...this.databases.values()].filter((other) => other !== database && isSame(database, other) && [...other.processes.keys()].some((process) => this.isThere(process, 0)));
  }

  /** Whether what waits under this name may be about the database with this identity. Of SQLite that is the file, which has to be there. */
  mayBe(run: string, db: string, identity: string): boolean {
    const its = this.databases.get(idOf(run, db));
    if (!its) return true;
    if (its.event.dialect !== 'sqlite') return !OF_SQLITE.test(identity);
    return (its.file ?? fileOf(its.event.file ?? '')?.id) === identity;
  }

  /** Asks a process of another command, or one with another name for it, that has the same database. Null: there is none to ask. */
  private standIn(database: Remote, question: Question): Promise<Answer | null> | null {
    for (const other of this.others(database)) {
      const asked = this.ask(other.run, { ...question, db: other.event.db });
      if (asked) return asked;
    }
    return null;
  }

  /**
   * The answer of the process itself. If it takes a moment, as when the process has just ended, another one is asked too, and the first rows count. Also one
   * that says only later that it has the database: a process that ended with a question open will never answer it.
   */
  private async hedged(database: Remote, question: Question, own: Promise<Answer | null>): Promise<Answer | null> {
    let soon = await Promise.race([own, sleep(HEDGE, undefined, { ref: false })]), other: Promise<Answer | null> | null = null;
    while (soon === undefined && !(other = this.standIn(database, question))) soon = await Promise.race([own, sleep(AGAIN, undefined, { ref: false })]);
    if (!other) return soon!;
    const rows = async (asked: Promise<Answer | null>): Promise<Answer> => {
      const answer = await asked;
      if (answer && 'rows' in answer) return answer;
      throw new Error('no rows');
    };
    return Promise.any([rows(own), rows(other)]).catch(() => own);
  }

  /**
   * A process tells of a database before its way for questions is open, so at first nobody may be there. A short command has ended by then: its questions
   * only read, so any process that has the same database can run them, and the catalog that it gets is read now, after all that the command did.
   */
  private async rows(database: Remote, question: Question): Promise<Stored[][]> {
    const { run } = database, end = Date.now() + ARRIVAL;
    let own = this.ask(run, question), other: Promise<Answer | null> | null = null;
    while (!own && !(other = this.standIn(database, question)) && Date.now() < end) {
      await sleep(AGAIN, null, { ref: false });
      own = this.ask(run, question);
    }
    const answer = await (own ? this.hedged(database, question, own) : other);
    if (!answer) throw new Error('not connected');
    if ('rows' in answer) return answer.rows;
    throw 'error' in answer ? Object.assign(new Error(answer.error.message), { code: answer.error.code }) : new Error('not readable');
  }
}

const idOf = (run: string, db: string): string => JSON.stringify([run, db]);

/** Whether the two names are of one database. A file of SQLite by what it is: processes of two Python versions may name it differently. */
const isSame = (one: Remote, two: Remote): boolean => one.event.dialect === two.event.dialect
  && (one.event.dialect === 'sqlite' ? one.file !== null && one.file === two.file : one.event.db === two.event.db && one.event.database === two.event.database);

const questionsFor = ({ dialect, file = '', database = null, zone = null, isMaria = false, ownMode = false, ownSteps = false }: DatabaseEvent, send: Send): Questions =>
  (dialect === 'sqlite' ? new Sqlite(file, send) : dialect === 'mysql' ? new Mysql(database, zone, isMaria, ownMode, ownSteps) : new Postgres());

/** For Postgres and MySQL, whose questions ask for texts and numbers only. */
const textsOnly = (send: Send): Ask => async (sql, params, keep = 0) => (await send(sql, params, keep)).map((row) => row.map((value) => {
  if (value !== null && typeof value === 'object') throw new Error('not readable');
  return value;
}));

/** As SQLite gave it to the process. Of bytes only that they are there has come. A number over 2^53 was no whole one there, or it would have come as a text. */
const asInSqlite = (value: Stored): Value => {
  if (value !== null && typeof value === 'object') return new Uint8Array();
  return Number.isSafeInteger(value) ? BigInt(value as number) : value as Value;
};

/**
 * The process opens the file for each question and closes it again, because nobody can delete an open file on Windows. Only the schema `main` is asked: nobody here knows the files
 * that the app attaches, so their tables are not in the catalog.
 */
class Sqlite implements Questions {
  constructor(private readonly file: string, private readonly send: Send) {}

  async catalog(): Promise<Omit<Catalog, 'db'>> {
    const file = fileOf(this.file);
    if (!file) throw fileGone();
    const columns = await this.answers(columnsIn('main', 'main'));
    this.expect(file.id);
    return catalogWith(file.id, path.basename(file.path), ['main'], columns);
  }

  async cell(_ask: Ask, cell: Cell): Promise<string | null | undefined> {
    if (cell.schema !== 'main') throw new Error(`no such table: ${cell.schema}.${cell.table}`);                // a process of Node has attached it
    this.expect(cell.db);                                    // not the file of our catalog: that may be a newer one than the card is about
    const value = await this.answers(cellIn('main', cell));
    this.expect(cell.db);
    return value;
  }

  /** To be called before the questions and after them: the process opens the file only when it gets one. */
  private expect(id: string): void {
    const file = fileOf(this.file);
    if (!file) throw fileGone();
    if (file.id !== id) throw fileReplaced();
  }

  private answers<T>(steps: Steps<T>): Promise<T> {
    return driveLater(steps, async (sql, params) => (await patiently(() => this.send(sql, params, 0))).map((row) => row.map(asInSqlite)));
  }
}
