import type { DocsEvent } from './docs.js';

export type Scalar = string | number | boolean | null;     // dates are ISO text: with the local offset for `pg`, with Z for Prisma; bigint and decimal are text
export type Stored = Scalar | { omitted: true };            // JSON, arrays, binary data, intervals and text over 2,000 characters: the place is kept, the value is not
/** What the code makes of the number in the database: flag: `true` of 1. The others: the date that is so long after 1970. */
export type ValueForm = 'flag' | 'seconds' | 'ms';
/** A value that the history does not take, as it was: the collector takes the secrets out and makes `{ omitted: true }` of it.
 *  cut: it was longer than 100,000 characters and was not sent. */
export type Packed = Scalar | { omitted: true; was?: unknown; hex?: string; cut?: true };
export interface Failure { code: string | null; message: string }
export interface Site { file: string; line: number }        // relative to the project root, with "/"
/** block: the code around the call, a statement or a function. spot: where in it. Both stay the same when the file is edited somewhere else. wrote: it holds the text of the query. */
export interface Place extends Site { block: string; spot: string; wrote?: true }
/** What is not said is Postgres. */
export type Dialect = 'mysql' | 'sqlite' | 'mongodb';
/** Those that speak SQL. */
export type SqlDialect = Exclude<Dialect, 'mongodb'>;
export interface TableName { db: string; schema: string; table: string;
  dialect?: 'mongodb' }                                      // it is a collection, `schema` its database, and a column is the path of a field
export type RowKey = Record<string, string>;                 // primary key column: its value (in storedText form)
export interface Cell extends TableName { key: RowKey | null; column: string }     // key null: the row is not known
export interface Seen { requestId: string | null; site: Site | null; at: number }  // at: when the result or the error arrived, from tick()
export interface CellRead extends Seen { cell: Cell;
  codeName: string; keyNames: Record<string, string>;        // what the code calls the column and the key columns
  value: Scalar; stored: string | null;                      // what the app saw; what the database holds (storedText)
  fromWrite: boolean;                                        // the value came back from a write, or the request itself wrote it
  as?: ValueForm;                                            // `value` is in this form, `stored` is not
  no?: number }                                              // sequence number in the history; the page picks a candidate by it
export interface CellWrite extends Seen { cell: Cell; value: Scalar | undefined; stored: string | null | undefined;
  how: 'literal' | 'computed' | 'deleted'; ranAt: number;    // at: the moment of COMMIT inside a transaction; ranAt: the query's own moment
  added?: number }                                           // to the value from before, by a query that does not tell what came out
export interface TableWrite extends Seen { table: TableName | null; columns: string[] | null;   // a write whose row is not known; null: not known, for columns also that the row may be gone
  rows: number | null; zeroIsFine: boolean;                  // 0: no row changed; null: there was a write, its count is not known; zeroIsFine: 0 is normal
  key: RowKey | null;                                        // the primary key when the query or its result gives exactly that
  how: 'insert' | 'delete' | 'change';                      // insert: only added rows; delete: only took rows away, or the key they had; change: anything else, or not known
  ranAt?: number;                                            // as in CellWrite, from the COMMIT on
  isCall?: true }                                            // a function of the database was called: nobody knows whether it wrote at all
export interface CellChanges { reads: CellRead[]; writes: CellWrite[]; tableWrites: TableWrite[] }

export interface CatalogColumn { tableId: number; schema: string; table: string; columnId: number; column: string; type: string; primaryKey: boolean;  // type: pg_type.typname, 'enum' for an enum. Other databases take the name of the type in Postgres that holds the same
  modifier: number;                                          // atttypmod: the length or the precision of the type; -1: none
  generated: string[] | null;                                // GENERATED ALWAYS AS (…): the columns it is computed from
  view: boolean;                                             // of the table: it is a view
  triggered: number;                                         // of the table: what a trigger can change or stop before it happens to a row, added up: 4 insert, 8 delete, 16 update
  auto?: true;                                               // MySQL and SQLite number new rows by this column, see `newId` of an SqlEvent
  anyCase?: true;                                            // to the database a text in other letters is the same one, like `A` and `a`
  labels?: string[];                                         // of an enum of MySQL, which takes them in any letters and writes them as they stand here
  hidden?: true;                                             // `SELECT *` leaves it out
  onUpdate?: true;                                           // MySQL puts the time into it when an UPDATE changes the row: ON UPDATE CURRENT_TIMESTAMP
  onlyKey?: true;                                            // of the table, MySQL and SQLite: only its primary key is unique, so a new row can meet no other row than the one with its key
  decimal?: true }                                           // SQLite: declared decimal or numeric. It keeps a float there, whatever `type` says
export interface Catalog { db: string; identity: string; name: string; searchPath: string[]; columns: CatalogColumn[];
  dialect?: Dialect;
  timeZone: string | null }                                  // only when Prisma goes through an `adapter`: the time zone of the session
export type Models = Record<string, { schema: string | null; table: string;
  fields: { name: string; column: string; kind: 'scalar' | 'enum' | 'object'; type: string; labels: Record<string, string> | null }[] }>;  // labels: enum name -> its name in the database

/** Where a column of a result comes from. schema null: the first one on the search path that has the table. */
export interface ColumnName { schema: string | null; table: string; column: string }
/** What the rows leave out can hold secrets that a page shows. They are told beside the rows, only to hide them. moreSecrets: others are too many or too long. */
export interface LeftOut { secrets?: string[]; moreSecrets?: true }
export interface SqlEvent extends Seen, LeftOut { t: 'sql'; via: 'drizzle' | null; db: string; tx: string | null; dialect?: SqlDialect; text: string; params: Stored[];
  names?: string[];                                          // of the parameters, one for each, without the sign in front, where the query names them
  packed?: true;                                             // `params` and `rows` have `Packed` values: the process could not take the secrets out itself
  unread?: true;                                             // the driver gives only the names of the result columns: `from` is found in the text
  fields: { name: string; codeName: string | null; tableId: number; columnId: number; from?: ColumnName; as?: ValueForm }[]; rows: Stored[][];   // from: in place of the ids, where the database gives names
  newId?: string;                                            // the number that the database gave to the first row an INSERT added
  warned?: true;                                             // MySQL warns, as when it puts another value in the place of one that does not fit, because of IGNORE
  charset?: string;                                          // of a MySQL connection whose character set lacks letters: a `?` takes their place on the way. `cesu8`, `utf8mb3`: only some signs like emoji
  truncated: boolean; rowCount: number | null; error: Failure | null;              // truncated: only when rows were dropped
  ranAt?: number;                                            // when the driver had its answer, if the app took rows after that: `at` is then the time of the last one
  stack?: Place[];                                           // the calls in the app's own code that led to it, `site` first, as far as no library is between them
  blind?: true;                                              // the result holds values of which nobody knows the column
  calls?: true;                                              // it called a function of the database, which may have written anything
  even?: true;                                               // one of several sets of values that ran with this text. They have changed as many rows in all as there are sets, `rowCount` is not known
  ownPath?: true }                                           // the connection has changed its search_path: a name without a schema tells nothing
export interface ObjectsEvent extends Seen, LeftOut { t: 'objects'; via: 'prisma' | 'drizzle'; db: string; tx: string | null; model: string | null;
  action: string; args: unknown; result: unknown; truncated: boolean; error: Failure | null;
  stack?: Place[]; ownPath?: true }                          // as in SqlEvent: a model without a schema tells nothing
/** Whether a permission rule in the database may have kept a write from a row. there: the row is known to be there. maybe: or there is none. */
export type Rule = 'there' | 'maybe';
/** A process that only runs questions uses this database: it says so before its first query there, and again after every change of the tables. The collector then asks for the catalog. */
export interface DatabaseEvent { t: 'database'; db: string; dialect?: SqlDialect;
  file?: string;                                             // SQLite: the full path of the file
  database?: string | null; zone?: string | null; isMaria?: boolean; ownMode?: boolean; ownSteps?: boolean }          // MySQL: the current database, and what the app has set for its session
export type AppEvent = SqlEvent | ObjectsEvent | DocsEvent | DatabaseEvent
  | { t: 'request'; id: string; method: string; path: string; at: number;          // path: without the query parameters
      job?: string;                                            // the same for requests of a page that one call of a function has sent
      rule?: Rule                                              // its write changed 0 rows
      asset?: true }                                           // the browser wants a script, a picture or the like, so no page learns the id
  | { t: 'response'; id: string; status: number; at: number }
  | { t: 'child'; parent: string; id: string | null; at: number; unwatched?: true } // parent led to another watched request; null: the local server that answered has no tool (unwatched), or the connection broke
  | { t: 'initiator'; tab: string; requestId: string; clickId: string | null; label: string | null }                       // from the page
  | { t: 'dropped'; requestId: string | null }                                     // more waited than an app keeps: something that this request read did not come; null: a write did not
  | { t: 'tx'; tx: string; state: 'commit' | 'rollback' | 'savepoint' | 'rollback-to' | 'release'; savepoint: string | null; at: number }
  | ({ t: 'catalog' } & Catalog)
  | { t: 'models'; db: string; models: Models }
  | { t: 'gone'; db: string }                                // a name of Prisma, so of one process: nobody can be asked under it before its next catalog
  | { t: 'watching'; name: string; known: boolean;                                 // "pg 8.23.1"; known false: cannot be watched
    zone?: string };                                         // Django with USE_TZ: the IANA name of the zone it shows times in

/** What the collector asks a process, one JSON object per line of `GET /commands`. A process that does not know `db` says nothing. ask: only for one that has sent a `database` event.
 *  keep: how many ms the connection stays for the next question. */
export type Command = { id: string; do: 'read'; db: string; cell: Cell } | { id: string; do: 'catalog'; db: string }
  | { id: string; do: 'ask'; db: string; sql: string; params: Scalar[]; keep: number };
/** The body of `POST /answers`. value: "column"::text. done: the new `catalog` event was accepted by `/events` before this answer left. rows: what `ask` gave. In them a text is never
 *  cut, a whole number over 2^53 is a text, and only bytes are left out. */
export type Answer = { id: string } & ({ value: string | null } | { gone: true } | { done: true } | { rows: Stored[][] } | { error: Failure });

export interface PostgresJsHooks {
  born(query: object): void;                                // a query of postgres.js was created in the code, or a part of one
  made(Postgres: Function, options: object): void;          // a client is being made by this function
  sql(handler: object, options: object): void;              // the queries that this function sends belong to the client with these options
  file(query: object, handler: object): void;               // the text of a query was read from a file
  open<T>(open: () => T): T;                                // opens a connection
  closed(backend: object): void;                            // a connection has ended
}

/** One operation of the driver `mongodb`. It runs between `enter` and `leave`. */
export interface MongoWatch { enter(): void; leave(): void; failed(error: unknown): void; done(): void }
export interface ButWhyGlobal {                             // globalThis.__BUT_WHY__
  pgClient(Client: Function, defaults: object, Connection: Function | null): void;                 // defaults: the settings of `pg` for the whole process
  pgPool(Pool: Function): void;
  mysql(kind: 'connection' | 'pool' | 'cluster' | 'statement', Class: Function): void;
  sqlite(db: object, native: object, options: object): void;                                      // a database of better-sqlite3 was opened. native: the addon's object in it
  born(query: object): undefined;                           // a Drizzle query was created in the code
  run<T>(query: object, execute: () => T): T | undefined;   // a Drizzle query runs. Undefined: `execute` was not called
  postgresJs: PostgresJsHooks;
  prismaMade(): Record<string, string> | undefined;         // a client of Prisma 5 or 6 is being made. The result is `made` of its queries
  prismaBorn(execute: Function, made?: Record<string, string>): Function;  // a Prisma query was created in the code; the returned function gives that line back when it runs
  prisma(client: object, params: object): Promise<unknown> | undefined;
  mongo(client: object, operation: object, require: NodeJS.Require): MongoWatch | undefined;        // an operation of the driver `mongodb` begins. require: of the driver's own file
  mongoSent(id: number, buffers: Uint8Array[]): void;       // the driver has made this message
  mongoGot(id: number, bytes: Uint8Array): void;            // the document in the answer to the message `id`
  mongoCursor(cursor: object): void;                        // a cursor was made
  mongoOpens(cursor: object): void;                         // the operation that begins in this moment opens it
  mongoMore(cursor: object, operation: object): void;       // this operation gets its next documents
  mongoMade(object: object): void;                          // a query, an aggregate or the save of a document begins in the code
  mongoCall(): object | undefined;                          // the line that calls now
  mongoIn(object?: object): void;                           // the library now works for one of these, until mongoOut
  mongoOut(): void;
  mongooseWaits(args: object | undefined): void;            // a call with these arguments waits for the connection
  mongooseGoesOn(args: object | undefined): void;           // as mongoIn, for that call
  mongooseRefused(document: object, error: unknown): void;  // Mongoose could not save this document
  mongooseQueryRefused(query: object, error: unknown): void;
  hot(code: string): string;                                // the text of a module that Next.js replaces while it runs
}
