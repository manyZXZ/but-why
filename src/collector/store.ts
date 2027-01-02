import { isDeepStrictEqual } from 'node:util';
import { covers, isPlaced, lastName, type DocsEvent, type DocValue } from '../shared/docs.js';
import type { AppEvent, Catalog, Cell, CellRead, CellWrite, Failure, LeftOut, Models, ObjectsEvent, RowKey, Rule, Scalar, Seen, Site, SqlEvent, Stored, TableName, TableWrite } from '../shared/protocol.js';
import { markOf, onlyReads } from '../shared/rules.js';
import { HIDDEN } from '../shared/sentences.js';
import { isSecretPath, isZone, namesOfParams, roundedFrom, Secrets, sentByPython, UNKNOWN, ValueIndex, wasIn } from '../shared/value.js';
import { isSecretWord, isSqlWrite, sqlCells, sqlIsKnown, tablesOf } from './cells.js';
import { isName, isValueColumn, OF_KEYS } from './card.js';
import { hasStayed, isOwnUnsaved } from './diagnose.js';
import { rememberSecrets, safeMessage } from './docs-errors.js';
import { docCells, isDocWrite, type Ids, type List, type Shape, type Wipe } from './docs.js';
import { Lines } from './lines.js';
import { isObjectWrite, objectCells, objectsAreKnown } from './objects.js';
import { SLOW, type Look } from './past.js';
import { withSources } from './select-list.js';
import { secretNames } from './sql-other.js';
import { asksSecret, isPath, namesOnPath, secretNamesOfPostgres } from './sql-secrets.js';
import { keepQuery, readSql } from './sql.js';
import { lengthText } from './stored.js';

/** Where a database quotes a piece of the statement. */
const NEAR = new Map([['ER_PARSE_ERROR', /( near ')([^]*)('(?: at line \d+)?)$/], ['SQLITE_ERROR', /^(near "|unrecognized token: ")([^]*)(": syntax error|")$/], ['42601', /^([^"]* at or near ")([^]*)(")$/]]);
/** Where it quotes a value: this part of the message, and what is left of it. In brackets the name of a column, for which a driver of Python can have put a value into the text. */
const VALUE = new Map<string, [RegExp, string]>([
  ['22P02', [/: "[^]*/, `: "${HIDDEN}"`]],
  ['42703', [/^column "([^]*)" does not exist$/, `column "${HIDDEN}" does not exist`]],
  ['ER_BAD_FIELD_ERROR', [/^Unknown column '([^]*)' in '/, `Unknown column '${HIDDEN}' in '`]],
  ['SQLITE_ERROR', [/^no such column: ([^]*?)(?: - should this be a string literal in single-quotes\?)?$/, `no such column: ${HIDDEN}`]],
  ...['ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', 'ER_TRUNCATED_WRONG_VALUE', 'ER_WRONG_VALUE_FOR_TYPE'].map((code): [string, [RegExp, string]] => [code, [/value: '[^]*'(?= for (?:column '|function ))/, `value: '${HIDDEN}'`]]),
]);
/** Errors that quote nothing but the names of tables, columns and rules, in every language. */
const NAMES_ONLY = new Set(['23001', '23502', '23503', '23505', '23514', '23P01', '42501', '42701', '42702', '42803', '42804', '428C9', '42P01', '42P07', 'ER_BAD_NULL_ERROR', 'ER_CHECK_CONSTRAINT_VIOLATED', 'ER_DATA_TOO_LONG',
  'ER_FIELD_SPECIFIED_TWICE', 'ER_NON_UNIQ_ERROR', 'ER_NO_DEFAULT_FOR_FIELD', 'ER_NO_REFERENCED_ROW', 'ER_NO_REFERENCED_ROW_2', 'ER_NO_SUCH_TABLE', 'ER_ROW_IS_REFERENCED', 'ER_ROW_IS_REFERENCED_2', 'ER_TABLE_EXISTS_ERROR',
  'ER_WARN_DATA_OUT_OF_RANGE', 'WARN_DATA_TRUNCATED', 'SQLITE_CONSTRAINT_CHECK', 'SQLITE_CONSTRAINT_FOREIGNKEY', 'SQLITE_CONSTRAINT_NOTNULL', 'SQLITE_CONSTRAINT_PRIMARYKEY', 'SQLITE_CONSTRAINT_UNIQUE']);
/** A list called `tokens` has tokens in it. */
const mayNameSecret = (name: string): boolean => isSecretWord(name) || /^(?:tokens|webhooks|jeton(?:lar)?)$/i.test(name);

/** Whether a word in this text is the name of a secret, `api-key` too, or a path in JSON that it holds asks for one. */
const saysSecret = (text: string, isSecret: (name: string) => boolean): boolean =>
  [/[\p{L}\p{N}_]+/gu, /[\p{L}\p{N}_-]+/gu].some((words) => text.match(words)?.some((word) => isSecret(word)))
  || (isPath(text) ? [namesOnPath(text)] : pathsIn(text)).some((names) => asksSecret(names, isSecret));

/** The texts in a parameter. A path in JSON can be a list of them. One that the process could not tell may be the path of a secret, if `text` takes paths at all: a `timedelta` is none. */
function textsIn(param: Stored, text: string): string[] {
  const value = wasIn(param);
  return value === UNKNOWN ? (/->|#>|json|\[/i.test(text) ? ['secret'] : []) : (Array.isArray(value) ? value.flat(Infinity) : [value]).filter((one) => typeof one === 'string');
}

/** The beginning of `piece` that stands in the statement too, outside of its texts. The rest can be a value, which some drivers of Python write into it. So can all of a long one: no name is. */
function ownPart(piece: string, text: string, isMysql: boolean): string {
  if (piece.length > 1_000) return HIDDEN;
  const tokens = /[\p{L}\p{N}_$]+|[^\s"`[\]]/gu, texts = isMysql ? /'(?:[^'\\]|\\[^]|'')*'?|"(?:[^"\\]|\\[^]|"")*"?/g : /'(?:[^']|'')*'/g;
  const own = ` ${text.replace(texts, ' ').toLowerCase().match(tokens)?.join(' ') ?? ''} `;
  let known = ' ', at = 0;
  for (const { 0: token, index } of piece.matchAll(tokens)) {
    known += `${token.toLowerCase()} `;
    at = own.indexOf(known, at);
    if (at < 0) return piece.slice(0, index) + HIDDEN;
  }
  return piece;
}

/** From the first quote to the last one, because a value can have quotes too. One that is never closed goes on to the end. The one in "can't" is none. */
const QUOTED = /(?<!\p{L})(['"«»„“‘])(?:[^]*(['"«»„“”‘’])|[^]*$)/u;

/**
 * A database can quote the value, even part of the statement, before any row has been read. Quotes can be in the value too.
 * `params`: a rule in the database can write a message of its own, with a value in it and no quotes. `hasMore`: the statement holds secrets that are not here.
 * `asked`: the texts in the parameters, where one can be the path of a secret: `(config ->> $1)::int`.
 */
function sqlMessage({ code, message }: Failure, text: string, params: unknown[] = [], hasMore = false, asked: string[] = []): string {
  const isNamed = text.match(/[\p{L}\p{N}_]+/gu)?.some(mayNameSecret) || pathsIn(text).some((names) => asksSecret(names, mayNameSecret));
  const namesSecret = isNamed || asked.some((one) => saysSecret(one, mayNameSecret));
  const near = NEAR.get(code ?? ''), isMysql = code?.startsWith('ER_') ?? false;
  // A piece of the statement without the texts in it. It can also begin inside of one, and then only the names in the statement tell that.
  if (near?.test(message)) return message.replace(near, (_all, before: string, quoted: string, after: string) => {
    const piece = quoted.replace(/(?:['"]|\$\w*\$)[^]*/, HIDDEN);
    return before + (quoted && isNamed ? HIDDEN : namesSecret ? ownPart(piece, text, isMysql) : piece) + after;
  });
  if (code === 'ER_DUP_ENTRY') {
    const key = / for key '([^']+)'$/.exec(message)?.[1]?.replace(/_key$/i, '') ?? '';                       // Prisma names the index of `email` so
    if (!isSecretWord(key) && !namesSecret) return message;
    if (key) return message.replace(/^Duplicate entry '[^]*' for key '/, `Duplicate entry '${HIDDEN}' for key '`);
  }
  if ((!namesSecret && !hasMore) || NAMES_ONLY.has(code ?? '') || (code === '42703' && /^column "[^"]*" of relation "[^"]*" does not exist$/.test(message))) return message;
  const [value, without] = VALUE.get(code ?? '') ?? [];
  const quotes = value?.exec(message);
  // A parameter alone hides no name that the developer wrote.
  if (quotes) return quotes[1] && !isNamed && !hasMore && ownPart(quotes[1], text, isMysql) === quotes[1] ? message : message.replace(value!, without!);
  if (hasMore) return HIDDEN;
  const given = [...params, ...[...text.matchAll(/'((?:[^']|'')+)'/g)].map(([, literal]) => literal!.replaceAll("''", "'"))].filter((one) => typeof one === 'string' || typeof one === 'number').map(String)
    .filter(({ length }) => length > 2).sort((a, b) => b.length - a.length);
  return given.reduce((left, one) => left.replaceAll(one, HIDDEN), message.replace(QUOTED, (_all, open: string, close = open) => open + HIDDEN + close));
}

export interface RequestInfo { id: string; run: string; method: string; path: string; status: number | null; at: number;
  tab: string | null; clickId: string | null; label: string | null;                            // of a child request: taken from the outermost parent
  writes: number;                                            // confirmed write queries, also those whose row is not known, without those that changed 0 rows
  tableWrites: TableWrite[]; rolledBack: Site | null;        // rolledBack: the line of the last write that was rolled back
  wrote: { table: TableName | null; site: Site | null }[];   // every table and line of its confirmed writes, once
  queries: (Site | null)[];                                  // the line of every database query, also of those without cells
  errors: (Failure & { site: Site | null; write: boolean })[];
  truncated: boolean; incomplete: boolean;                   // truncated: not everything it read is here. incomplete: because it was forgotten or its catalog is missing, not because of its many rows
  blind?: true;                                              // it read values of which nobody knows the column
  rule?: Rule;
  unanswered: boolean; unwatched: boolean }                  // unanswered: nobody knows what a child request did; unwatched: because the local server that answered it runs without the tool
export type Now = { stored: string | null } | { gone: true } | { error: string };
export interface KnownRow { table: TableName; key: RowKey; values: Record<string, Scalar> }     // values: last seen, by the names the code uses

/** What the match, the diagnosis and the card read from the history. */
export interface History {
  secrets(requestIds: string[]): string[];                   // only for masking, never part of RequestInfo
  hasMoreSecrets(requestIds: string[]): boolean;             // than `secrets` tells: a text that nobody knows may be one of them
  reads(requestIds: string[]): CellRead[];                   // with child requests and with what the requests wrote themselves (fromWrite)
  find(text: string, locales: string[], requestIds: string[]): { fed: CellRead[]; older: CellRead[] };   // that fit the text; older: only from the runs of these requests, cells they did not read
  zonesOf?(requestId: string): string[];                     // in which Django shows times, as told for the run of this request: one command can start two projects
  isOfPython?(requestId: string): boolean;                   // a process of Python has reported in the run of this request
  rowsWithKey(keyValue: string): KnownRow[];                 // known rows with this value in their key
  writes(cell: Cell): CellWrite[];                           // confirmed, newest first
  looks(cell: Cell): Look[];                                 // every read of this cell that is kept, oldest first, without what writes gave back
  writtenBefore?(read: CellRead): 'open' | 'saved' | 'undone' | 'lost' | undefined;      // what became of what its transaction had written to the cell before this read
  insertedBefore?(read: CellRead): 'open' | 'saved' | 'undone' | 'lost' | undefined;     // the same of a row that it may have inserted, where nobody knows the key
  namedBefore?(read: CellRead): 'open' | 'saved' | 'undone' | 'lost' | undefined;        // as `writtenBefore`, only of writes that named the row: another one may have changed other rows
  tableWrites(table: TableName): TableWrite[];               // confirmed, rows not 0, newest first; also those whose table is not known
  request(id: string): RequestInfo | undefined;              // with the reads, writes and errors of its children
  forgot(requestIds: string[]): boolean;                     // whether one that had read something is forgotten, and none after it asked for the same
  heardOf(id: string): boolean | null;                       // whether this request ever came here. Null: it is on its way, or too many were forgotten to tell
  outermost(id: string): string;                             // the request that led to this one, through all its parents; without parents the same one
  together(id: string): string[];                            // this request and the others that the same call of a function in the page has sent
  firstSeen(cell: Cell): Pick<Seen, 'requestId' | 'at'> | null;                // the first read or write of any cell in this row; at: when that query ran
  action(tab: string): RequestInfo[];                        // the last action of that tab
  readonly forgotWrites: boolean;                            // a write was dropped because of the limit
  readonly unreadWrites?: boolean;                           // a write may still wait for a catalog that nobody could be asked for yet
  unreadFor?(identity: string): boolean;                     // the same, of writes that may be about this database
  queried(requestIds: string[], root: (run: string) => string | null): boolean;         // whether the projects of these requests have used a database; any project, if none of them is known
}

type Query = SqlEvent | ObjectsEvent | DocsEvent;
type Change = Extract<AppEvent, { t: 'tx' }>;

/** A database under the name that the events of one command give it. */
export interface Database { run: string; db: string; catalog: Catalog | null; models: Models | null;
  processes: Set<string>;                                    // that use this name
  gone: boolean;                                             // nobody can be asked under it before its next catalog
  isReplaced: boolean;                                       // another database has the name now, so no catalog of this one will come any more
  names: Map<string, string>;                                // by column: what the code called it last
  askedAt: number; answer: Promise<void> | null;             // answer: the catalog that is on its way, the first one or the answer to a question for a new one
  arrived: () => void }                                      // ends the wait for the first one

/**
 * An event that cannot be read before its catalog, its models or an earlier event. `owner` null: the end or a mark of a transaction.
 * `lines`: its transaction, and its request in its database. What stands in one line is read in its order.
 */
type Waiting = { asked: boolean; size: number; lines: string[] } & ({ event: Query; database: Database; owner: Owner } | { event: Change; owner: null });

interface Row { id: string; table: TableName; key: RowKey | null; places: Map<string, Place>; first: Pick<Seen, 'requestId' | 'at'>;
  lists: Map<string, Elements>; movedAt: number }            // of a document. movedAt: the last write after which the elements of a list may stand at other places
/** The elements of a list, and the requests that have seen them so. */
interface Elements { ids: Ids; by: Set<string> }
interface Column { id: string; names: Set<string> }
interface Place { no: number; row: Row; cell: Cell; column: Column; uses: number; writes: CellWrite[]; last: { value: Scalar; at: number } | null; sight: Sight | null;
  met: number }                                              // when a transaction began that has read it before it wrote anything
/** What the cell held for a read that has seen every write until `saw`, and nothing that did not stay. */
interface Sight { stored: string | null; saw: number }
/** One query of a transaction that wrote, for what that transaction reads afterwards. */
interface Own { ranAt: number; end: 'saved' | 'undone' | 'lost' | null; endedAt: number }   // null: the transaction is open. lost: nobody knows whether it was saved
/** By row, table or `+table` and then by column, the writes that may have changed it: the oldest first. Most have one. */
type OwnWrites = Map<string, Map<string, Own | Own[]>>;
/** `tx`: undefined if the query has also written something. */
interface KeptRead { read: CellRead; owner: Owner; place: Place; tx: string | null | undefined; view: View | undefined }
type KeptWrite = { write: CellWrite; place: Place } | { write: TableWrite; list: TableWrite[] };
/** What one query wrote, before it counts. */
interface Unsaved { owner: Owner; database: Database; site: Site | null; at: number; writes: CellWrite[]; tableWrites: TableWrite[]; reads: CellRead[]; wipes: Wipe[]; lists: List[];
  own?: Own }                                               // in a transaction
type Step = Unsaved | { mark: string | null };
interface Transaction { steps: Step[]; cells: number }
/**
 * What a transaction can see. Its first query ran at `firstAt`, in a request that had started at `began`. `from`: the earliest start of all its
 * requests. `readAt`: of its last read that counts for `met`. `undoneAt`: when something that it had written was last taken back, or Infinity when
 * that was forgotten. `isOver`: it has ended or was forgotten, but a read of it may still come. `own`: what it has written,
 * by row or table and column.
 */
interface View { from: number; began: number; firstAt: number; readAt: number; undoneAt: number; hasWritten: boolean; isOver: boolean; own: OwnWrites }
interface Timed { at: number; ranAt?: number }
interface Family { owners: Set<Owner>; runs: Set<string>; places: Set<Place>; reads: CellRead[];                    // owners: also later requests that stand in for these
  decimals?: CellRead[] }                                    // those of a decimal column, by value, once somebody asks for a rounded one

const decimalsOf = (owners: Owner[]): CellRead[] => owners.flatMap(({ decimals }) => [...decimals].map(({ read }) => read)).sort((a, b) => (a.value as number) - (b.value as number));
/** Those of reads in the order of their values that lie in this range. */
function between(sorted: CellRead[], [from, to]: [number, number]): CellRead[] {
  let low = 0, high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((sorted[middle]!.value as number) < from) low = middle + 1;
    else high = middle;
  }
  let end = low;
  while (end < sorted.length && (sorted[end]!.value as number) <= to) end++;
  return sorted.slice(low, end);
}

/** The newer of `found` and the newest of these writes that a query at `ranAt` can have seen. What was taken back before it ran, it did not see. */
function newestSeen(found: Own | undefined, writes: Own | Own[] | undefined, ranAt: number): Own | undefined {
  if (writes === undefined) return found;
  for (let i = Array.isArray(writes) ? writes.length - 1 : 0; i >= 0; i--) {
    const one = Array.isArray(writes) ? writes[i]! : writes;
    if (one.ranAt <= ranAt && ranAt <= one.endedAt) return !found || one.ranAt >= found.ranAt ? one : found;
  }
  return found;
}

function endOwn(step: Step, end: 'saved' | 'undone' | 'lost', at: number): void {
  if ('owner' in step && step.own) Object.assign(step.own, { end, endedAt: at });
}

/** A request, or a part of what a command does outside of requests. */
class Owner {
  request: { method: string; path: string; at: number } | null = null;            // null: only others have named it so far
  status: number | null = null;
  click: { tab: string; clickId: string | null; label: string | null } | null = null;
  asset = false;                                             // no page knows its id
  job: string | null = null;
  rule: Rule | null = null;
  blind = false;
  parent: Owner | null = null;
  readonly children: Owner[] = [];
  readonly reads = new Set<KeptRead>();                      // the oldest first
  readonly decimals = new Set<KeptRead>();                   // those of them that read a column that is declared decimal
  readonly writes: KeptWrite[] = [];
  readonly missed: TableWrite[] = [];                        // that changed 0 rows
  readonly wrote: (RequestInfo['wrote'][number] & { id: string | null; at: number })[] = [];                 // id: names the table. It stays when the cells are forgotten
  readonly queries: { site: Site | null; at: number }[] = [];
  readonly secrets = new Set<string>();
  readonly leftOut = new Set<string>();                      // secrets in lists, JSON and bytes that its queries did not tell
  moreSecrets = false;
  readonly errors: (Failure & { site: Site | null; write: boolean; at: number })[] = [];
  saved = 0;                                                 // write queries that count
  rolledBack: { site: Site | null; at: number } | null = null;
  lost = false;                                              // something it wrote in a transaction was taken back, or nobody knows whether it was saved
  matters = false;                                           // it, or a request it led to, used the database, or the page started it
  truncated = false;                                         // it read more rows than came
  incomplete = false;
  repeated = false;                                          // some of its reads are kept only as those of later requests to its address
  unanswered = false;
  unwatched = false;

  constructor(readonly id: string | null, public run: string) {}
}

/** What is left of a request that was forgotten. `site`: the line of its last query, which may still change in place. */
interface Gone { address: string; site: Site | null | undefined; hadRead: boolean }

const MOST_IDLE = 300;                                       // requests that do not matter: Vite asks for hundreds of files per page
const MOST_OWN = 8;                                          // writes of one cell by one transaction: so many are told apart, for a read that is told late
const MOST_LATE = 5_000;                                     // rows that ended transactions still remember, for the same
const MOST_OPEN = 1_000;                                     // transactions: a process that was stopped never ends its own
const MOST_GONE = 10;                                        // times the limit: ids of forgotten requests. A page sends the one of its first load for as long as it is open
const WRITES = /\b(?:insert|update|delete|merge|truncate)\b|\breplace\b(?!\s*\()|^\s*(?:copy|call|do)\b/i;   // `replace(` is a function
const PART = 500;                                            // cells: a worker without requests is forgotten part by part
const NEWEST = 0.25;                                         // of the limits: so many requests and reads stay, or a page after an import would be forgotten at once
const REFRESH = 5_000;                                       // ms between two questions for a catalog
const FIRST = 5_000;                                         // ms a question may wait for the first catalog: the app reads it on a connection of its own
const NEWER = 2_000;                                         // ms for one that was asked for again: its process may stand at a breakpoint
export const LATE = 5_000;                                   // ms in which the last events of a process may still come after its end
const MOST_SEEN = 100;                                       // requests that have seen the same elements in a list: one that is still at work is among the last
const MOST_LEFT_OUT = 5_000_000;                             // letters of all secrets that are kept only to hide them
const MOST_ZONES = 4;
const MOMENT = 20;                                           // ms: closer to each other, the times of two writes do not tell their order

/** What the app did, in memory. */
export class HistoryStore implements History {
  forgotWrites = false;
  /** Asks the app for the catalog of a database again. Resolves when the answer is there or will not come. Null: nobody can be asked. */
  askCatalog: (run: string, db: string) => Promise<unknown> | null = () => null;
  /** Whether the collector reads the catalog of this database itself, through a process that only runs the questions. */
  isRemote: (run: string, db: string) => boolean = () => false;

  private readonly databases = new Map<string, Database>();
  private readonly querying = new Set<string>();             // runs that used a database. An app tells its catalog and its models only then
  private readonly ended = new Map<string, number>();        // processes, with the time of their end
  private readonly requests = new Map<string, Owner>();
  private readonly used = new Set<Owner>();                  // the requests that matter, oldest first
  private readonly idle = new Set<Owner>();                  // the others
  private readonly gone = new Map<string, Gone>();           // the forgotten ones that a page may still name
  private readonly marks = new Set<string>();                // requests with one of these beginnings may still arrive
  private isUnsure = false;                                  // there were too many of those
  private readonly outside = new Map<string, Owner>();       // by run: what happens there outside of requests now
  private readonly readers = new Set<Owner>();               // who has cells to forget and never wrote, oldest first
  private readonly writers = new Set<Owner>();
  private readonly rows = new Map<string, Row>();
  private readonly rowsByKey = new Map<string, Set<Row>>();
  private readonly columns = new Map<string, Column>();
  private readonly tables = new Map<string, TableWrite[]>(); // by table, and by database for those whose table is not known
  private readonly index = new ValueIndex<KeptRead>();
  private readonly lengths = new ValueIndex<KeptRead>();     // the times among them, as Python prints them
  private readonly python = new Map<string, Set<string>>();       // runs in which a process of Python has reported, with the zones Django has told, the newest last
  private readonly lines = new Lines();
  private readonly open = new Map<string, Transaction>();
  private readonly afterOwn = new WeakMap<CellRead, Own>();   // reads of a cell that their transaction had written before
  private readonly afterNamed = new WeakMap<CellRead, Own>();   // of those the ones whose row such a write had named
  private readonly afterInsert = new WeakMap<CellRead, Own>();   // reads of a row that may be one that their transaction had inserted before
  private readonly late: { view: View; rows: number }[] = [];  // of ended transactions that still hold what they have written. rows: as many as were counted
  private lateRows = 0;
  private lastTable = { db: '', schema: '', name: '', id: '', added: '' };   // of the read that was linked last
  private readonly views = new Map<string, View>();          // by open transaction, the one that was used last at the end
  private readonly over = new Map<string, View>();           // the same of the others: they are many more, and must not push out an open one
  private waiting: Waiting[] = [];
  private held = new Set<Owner>();                           // who has read something that still waits
  private queue: Promise<unknown> = Promise.resolve();
  private readonly keepers = new Set<Owner>();               // who has such secrets, oldest first
  private lettersLeftOut = 0;
  private cells = 0;
  private placeNo = 0;
  private readNo = 0;
  private warned = false;
  // Answers that hold until something is added.
  private readonly families = new Map<string, Family>();
  private readonly infos = new Map<string, RequestInfo>();

  constructor(private readonly limits: { requests: number; cells: number } = { requests: 2_000, cells: 100_000 }) {}

  /** Calls are processed one after the other. A query without its catalog waits, the promise does not wait for it. */
  add(events: AppEvent[], run = '', from = '', mark = ''): Promise<void> {
    if (run) this.marks.add(mark || markOf(run));
    return this.next(async () => {
      for (const event of events) await this.take(event, run, from);
      await this.goOn();
      this.forgetRequests();
    });
  }

  /** Resolves when all that was added is in the history, also what waits for a catalog that is on its way. */
  async settled(): Promise<void> {
    await this.add([]);
    await Promise.all([...this.databases.values()].filter((one) => this.isUsed(one))
      .map(({ answer, catalog }) => (answer && catalog ? Promise.race([answer, new Promise((resolve) => { setTimeout(resolve, NEWER).unref(); })]) : answer)));
    await this.add([]);
  }

  /** A process that has ended is not asked any more. What it told stays. */
  connected(process: string, is: boolean): void {
    if (is) this.ended.delete(process);
    else this.ended.set(process, Date.now());
  }

  /** Whether this process is still there, or ended less than `late` ms ago. */
  isThere(process: string, late = 0): boolean {
    const end = this.ended.get(process);
    return end === undefined || Date.now() - end < late;
  }

  /** From now on this name means another database, and its events wait for the catalog of that one. What came before stays with the old one. */
  forgetCatalog(run: string, db: string): Promise<void> {
    return this.next(async () => {
      const id = JSON.stringify([run, db]), old = this.databases.get(id);
      if (!old) return;
      this.databases.delete(id);
      for (const process of old.processes) this.databaseOf(run, db, process);
      Object.assign(old, { gone: true, isReplaced: true, answer: null });                 // there will be none
      old.arrived();                                         // who waits for it waits no more
      await this.goOn();
    });
  }

  secrets(requestIds: string[]): string[] {
    return [...this.withChildren(requestIds)].flatMap((owner) => [...owner.secrets, ...owner.leftOut]);
  }

  hasMoreSecrets(requestIds: string[]): boolean {
    return [...this.withChildren(requestIds)].some((owner) => owner.moreSecrets);
  }

  private keepSecrets(owner: Owner, { secrets = [], moreSecrets }: LeftOut): void {
    if (moreSecrets) owner.moreSecrets = true;
    for (const text of secrets) if (!owner.leftOut.has(text)) {
      owner.leftOut.add(text);
      this.lettersLeftOut += text.length;
      this.keepers.add(owner);
    }
    for (const oldest of this.keepers) {
      if (this.lettersLeftOut <= MOST_LEFT_OUT) return;
      oldest.moreSecrets = true;
      this.forgetSecrets(oldest);
    }
  }

  private forgetSecrets(owner: Owner): void {
    for (const text of owner.leftOut) this.lettersLeftOut -= text.length;
    owner.leftOut.clear();
    this.keepers.delete(owner);
  }

  reads(requestIds: string[]): CellRead[] {
    return [...this.family(requestIds).reads];
  }

  /** A process of Python has reported in this run, `zone`: Django shows times in it. What is no zone is not taken. */
  reported(run: string, zone?: unknown): void {
    const zones = this.python.get(run) ?? new Set<string>();
    this.python.set(run, zones);
    if (isZone(zone)) {
      zones.delete(zone);
      zones.add(zone);
      // Each one more is one more comparison of every time: the newest few.
      if (zones.size > MOST_ZONES) zones.delete(zones.values().next().value!);
    }
    this.changed();
  }

  /** All zones that Django has told for the run of this request, the newest last. */
  zonesOf(requestId: string): string[] {
    return [...this.python.get(this.requests.get(requestId)?.run ?? '') ?? []];
  }

  /** Whether a process of Python has reported in the run of this request. */
  isOfPython(requestId: string): boolean {
    return this.python.has(this.requests.get(requestId)?.run ?? '');
  }

  find(text: string, locales: string[], requestIds: string[]): { fed: CellRead[]; older: CellRead[] } {
    const family = this.family(requestIds), { owners, runs, places } = family;
    const fed: CellRead[] = [], older: CellRead[] = [];
    const zones = new Set([...this.python].flatMap(([run, told]) => (runs.has(run) ? [...told] : [])));
    const asLength = this.lengths.find(text, locales).filter(({ owner }) => this.python.has(owner.run));
    for (const { read, owner, place } of [...this.index.find(text, locales, zones, ({ owner }, zone) => this.python.get(owner.run)?.has(zone) === true), ...asLength]) {
      if (owners.has(owner)) fed.push(read);
      else if (runs.has(owner.run) && (read.cell.key === null || !places.has(place))) older.push(read);
    }
    // A decimal that the app has rounded. Only if nothing is written so as it stands, and all that round to this text are one value: no two are taken for one.
    if (!fed.length && !older.length) {
      const near = roundedFrom(text, locales).flatMap((range) => between(family.decimals ??= decimalsOf([...owners].filter(({ run }) => this.python.has(run))), range));
      if (new Set(near.map(({ value }) => Number((value as number).toPrecision(15)))).size === 1) fed.push(...near);
    }
    return { fed, older };
  }

  rowsWithKey(keyValue: string): KnownRow[] {
    return [...this.rowsByKey.get(keyValue) ?? []].map(({ table, key, places }) => ({ table, key: key!, values: Object.fromEntries(
      // Of a document its own fields, not those with the same name deeper in it.
      [...places.values()].sort((a, b) => depthOf(b) - depthOf(a)).flatMap(({ column, last }) => last ? [...column.names].map((name) => [name, last.value]) : [])) }));
  }

  writes(cell: Cell): CellWrite[] {
    return [...this.rows.get(rowIdOf(cell))?.places.get(cell.column)?.writes ?? []].reverse();
  }

  looks(cell: Cell): Look[] {
    const place = this.rows.get(rowIdOf(cell))?.places.get(cell.column), looks: Look[] = [];
    if (place) for (const owner of [...this.readers, ...this.writers]) {
      const answers = new Map<string, number>();
      for (const kept of owner.reads) {
        const { read, tx, view } = kept, line = `${read.site?.file}:${read.site?.line}`;
        if (kept.place !== place || read.fromWrite) continue;
        // A request may stay open for an hour. A line that reads the cell again asks after its last answer, but a transaction may still show what was there at its start.
        // A transaction that an earlier request began may still see what was there then.
        const isOld = owner.request !== null && view !== undefined && view.began < timeOf(owner), answer = answers.get(line) ?? -Infinity;
        const since = isOld ? view.began : owner.request ? Math.max(timeOf(owner), tx === null && answer <= read.at ? answer : -Infinity) : tx === null ? read.at - SLOW : -Infinity;
        answers.set(line, Math.max(answer, read.at));
        looks.push({ read, since, from: owner.request && !isOld ? Math.max(since, read.at - SLOW) : since, isSure: tx === null || (tx !== undefined && !this.hasChanged(owner, kept, tx) && !isOwnUnsaved(this, read)),
          mayBeOwn: !hasStayed(this, read) });
      }
    }
    return looks.sort((a, b) => a.read.at - b.read.at);
  }

  tableWrites(table: TableName): TableWrite[] {
    return inOrder([tableIdOf(table), table.db].flatMap((id) => this.tables.get(id) ?? [])).reverse();
  }

  request(id: string): RequestInfo | undefined {
    const known = this.infos.get(id), owner = this.requests.get(id);
    if (known || !owner?.request) return known;
    const all = [...this.withChildren([id])];
    let { click } = owner;
    for (let { parent } = owner; parent; parent = parent.parent) click = parent.click ?? click;
    const incomplete = all.some((one) => one.incomplete || this.held.has(one) || this.isUntold(one)), wrote = inOrder(all.flatMap((one) => one.wrote));
    const info: RequestInfo = {
      id, run: owner.run, ...owner.request, status: owner.status, tab: click?.tab ?? null, clickId: click?.clickId ?? null, label: click?.label ?? null,
      writes: all.reduce((sum, { saved }) => sum + saved, 0), incomplete,
      tableWrites: inOrder(all.flatMap(({ missed, writes }) => [...missed.map((write) => ({ ...write, zeroIsFine: write.zeroIsFine || this.wasGone(write) })),
        ...writes.flatMap((kept) => 'list' in kept && !kept.write.isCall ? [kept.write] : [])])),
      rolledBack: inOrder(all.flatMap(({ rolledBack }) => rolledBack ?? [])).at(-1)?.site ?? null,
      wrote: wrote.filter(({ id, site }, i) => wrote.findIndex((one) => one.id === id && isSameLine(one.site, site)) === i).map(({ table, site }) => ({ table, site })),
      queries: inOrder(all.flatMap(({ queries }) => queries)).map(({ site }) => site),
      errors: inOrder(all.flatMap(({ errors }) => errors)).map(({ at: _, ...error }) => error),
      truncated: incomplete || all.some(({ truncated, blind }) => truncated || blind), ...(all.some(({ blind }) => blind) && { blind: true as const }), ...(owner.rule && { rule: owner.rule }), unanswered: all.some(({ unanswered }) => unanswered), unwatched: all.some(({ unwatched }) => unwatched),
    };
    this.infos.set(id, info);
    return info;
  }

  /** Only others have named it: what it did is on its way, or was forgotten with what it had read. */
  private isUntold({ id, request }: Owner): boolean {
    return !request && this.gone.get(id!)?.hadRead !== false;
  }

  forgot(requestIds: string[]): boolean {
    const last = new Map<string, string>();
    for (const id of requestIds) {
      const one = this.requests.get(id) ?? this.gone.get(id);
      if (one) last.set(kindOf(one), id);
    }
    return [...last.values()].some((id) => this.gone.get(id)?.hadRead);
  }

  heardOf(id: string): boolean | null {
    return this.gone.has(id) || !!this.requests.get(id)?.request || (this.isUnsure || [...this.marks].some((mark) => id.startsWith(mark)) ? null : false);
  }

  outermost(id: string): string {
    let owner = this.requests.get(id);
    while (owner?.parent) owner = owner.parent;
    return owner?.id ?? id;
  }

  together(id: string): string[] {
    const job = this.requests.get(id)?.job ?? null;
    return job === null ? [id] : [...this.requests.values()].flatMap((owner) => (owner.job === job && owner.id !== null ? [owner.id] : []));
  }

  firstSeen(cell: Cell): Pick<Seen, 'requestId' | 'at'> | null {
    return this.rows.get(rowIdOf(cell))?.first ?? null;
  }

  action(tab: string): RequestInfo[] {
    const sent = inOrder([...this.requests.values()].flatMap(({ id, request, click }) => request && click?.tab === tab ? [{ ...request, id: id!, clickId: click.clickId }] : []));
    const changing = sent.filter(({ method }) => !onlyReads(method));
    const last = changing.filter(({ clickId }) => clickId !== null).at(-1) ?? changing.at(-1);
    return sent.filter((one) => one === last || (last && one.clickId !== null && one.clickId === last.clickId)).map(({ id }) => this.request(id)!);
  }

  /** Whether this name of a database is still here. Who asks the processes may not forget it before. */
  holds(run: string, db: string): boolean {
    return this.databases.has(JSON.stringify([run, db]));
  }

  /** Whether events wait for the catalog of this name, which the collector can still get through another process. */
  isAwaited(run: string, db: string): boolean {
    return this.isRemote(run, db) && this.waiting.some((item) => item.owner !== null && item.database.run === run && item.database.db === db);
  }

  /** As `RemoteDatabases.mayBe`. */
  mayBe: (run: string, db: string, identity: string) => boolean = () => true;

  get unreadWrites(): boolean {
    return this.unreadFor(null);
  }

  unreadFor(identity: string | null): boolean {
    const answers = new Map<Database, boolean>();            // `mayBe` looks at the disk, and thousands of statements may wait under one name
    const mayBe = (database: Database): boolean => {
      let answer = answers.get(database);
      if (answer === undefined) answers.set(database, answer = identity === null || this.mayBe(database.run, database.db, identity));
      return answer;
    };
    return this.waiting.some((item) => item.owner !== null && !item.database.catalog && this.isRemote(item.database.run, item.database.db)
      && item.event.t === 'sql' && WRITES.test(item.event.text) && mayBe(item.database));
  }

  queried(requestIds: string[], root: (run: string) => string | null): boolean {
    const roots = new Set([...this.family(requestIds).runs].filter(Boolean).map(root));
    return [...this.querying].some((run) => !roots.size || roots.has(root(run)));
  }

  /** Every name under which the app's processes know this database. */
  known(identity: string): Database[] {
    return [...this.databases.values()].filter((one) => one.catalog?.identity === identity && !one.gone && this.isUsed(one));
  }

  /** Whether one of its processes is still there, or ended less than `late` ms ago. */
  private isUsed({ processes }: Database, late = 0): boolean {
    return [...processes].some((process) => this.isThere(process, late));
  }

  /** Asks for a new catalog, at most every five seconds. Null: not now. */
  refresh(database: Database): Promise<void> | null {
    if (database.answer) return database.answer;
    if (database.gone || Date.now() - database.askedAt < REFRESH) return null;
    const answer = this.askCatalog(database.run, database.db)?.then(() => {}, () => {});
    if (!answer) return null;
    database.askedAt = Date.now();
    database.answer = answer;
    void answer.then(() => this.next(async () => {
      if (database.answer === answer) database.answer = null;
      await this.goOn();
    }));
    return answer;
  }

  private next(step: () => Promise<void>): Promise<void> {
    const done = this.queue.then(step);
    this.queue = done.catch(() => {});
    return done;
  }

  private changed(): void {
    this.families.clear();
    this.infos.clear();
  }

  // ---- What comes in

  private async take(event: AppEvent, run: string, from: string): Promise<void> {
    const sent = event.t === 'sql' ? sentByPython(event) : undefined;
    if (event.t === 'sql' || event.t === 'objects' || event.t === 'docs') event = await this.lines.place(event);
    this.changed();
    switch (event.t) {
      case 'request': {
        const { id, method, path, at, asset = false, job = null, rule = null } = event, owner = this.ownerOf(id, run);
        owner.request = { method, path, at };
        Object.assign(owner, { asset, job, rule });
        return;
      }
      case 'response':
        this.ownerOf(event.id, run).status = event.status;
        return;
      case 'child': {
        const parent = this.ownerOf(event.parent, run);
        if (event.unwatched) parent.unwatched = true;
        this.connect(parent, event.id === null ? null : this.ownerOf(event.id, ''));
        return;
      }
      case 'initiator': {
        const { tab, clickId, label } = event, owner = this.ownerOf(event.requestId, run);
        owner.click = { tab, clickId, label };
        this.keep(owner);
        return;
      }
      case 'catalog': case 'models': {
        const database = this.databaseOf(run, event.db, from);
        if (event.t === 'models') database.models = event.models;
        else {
          database.catalog = this.sameCatalog(event) ?? event;
          database.gone = false;
          database.answer = null;
          database.arrived();
        }
        learnNames(database);
        return;
      }
      case 'gone': {
        const database = this.databaseOf(run, event.db, from);
        database.gone = true;
        database.answer = null;                              // there will be none
        database.arrived();
        return;
      }
      case 'dropped': {
        if (event.requestId === null) this.forgotWrites = true;
        const owner = event.requestId === null ? undefined : this.requests.get(event.requestId);
        if (!owner) return;
        owner.incomplete = true;
        this.keep(owner);
        return;
      }
      case 'tx':
        this.waiting.push({ event, owner: null, asked: false, size: 0, lines: [event.tx] });
        return;
      case 'sql': case 'objects': case 'docs': {
        const { site, at, error, tx } = event, owner = this.ownerOf(event.requestId, run), line = JSON.stringify([event.requestId, run, event.db]);
        if (event.t === 'sql' && event.ranAt !== undefined) event.ranAt = Number.isFinite(event.ranAt) ? Math.min(event.ranAt, at) : at;
        this.waiting.push({ event, database: this.databaseOf(run, event.db, from), owner, asked: false, size: 0, lines: tx === null ? [line] : [tx, line] });
        this.keep(owner);
        if (event.truncated) owner.truncated = true;
        if (event.t === 'sql' && event.blind) owner.blind = true;
        if (owner.id === null) return;
        if (!isSecondHalf(event)) owner.queries.push({ site, at });
        if (event.t === 'docs') {
          rememberSecrets(event, owner.secrets);
          owner.moreSecrets ||= [...event.docs, ...event.writes.map(({ change }) => change)].some((doc) => leavesOutSecret(doc));
        } else {
          this.keepSecrets(owner, event);
          if (event.t === 'sql') for (const secrets of [await takenOut(event, sent), sentIn(event)]) this.keepSecrets(owner, secrets);
        }
        if (error) {
          const message = event.t === 'docs' ? safeMessage(error.message, event.writes) : event.t === 'sql' ? sqlMessage(error, event.text, event.params, event.moreSecrets, sent?.params.flatMap((param) => textsIn(param, event.text))) : sqlMessage(error, JSON.stringify(event.args) ?? '', [], event.moreSecrets);
          const write = event.t === 'sql' ? await isSqlWrite(event, owner.secrets) : event.t === 'docs' ? isDocWrite(event) : isObjectWrite(event);
          owner.errors.push({ ...error, message, site, at, write });
        }
      }
    }
  }

  private ownerOf(id: string | null, run: string): Owner {
    let owner = id === null ? this.outside.get(run) : this.requests.get(id);
    if (!owner || (id === null && owner.reads.size + owner.writes.length >= PART)) {
      owner = new Owner(id, run);
      if (id === null) this.outside.set(run, owner);
      else {
        this.requests.set(id, owner);
        this.idle.add(owner);
      }
    }
    if (run) owner.run = run;                                // the page does not know it
    return owner;
  }

  private keep(owner: Owner): void {
    for (let one: Owner | null = owner; one && one.id !== null && !one.matters; one = one.parent) {
      one.matters = true;
      this.idle.delete(one);
      this.used.add(one);
    }
  }

  private connect(parent: Owner, child: Owner | null): void {
    if (!child) {
      parent.unanswered = true;
      return;
    }
    for (let one: Owner | null = parent; one; one = one.parent) if (one === child) return;
    if (child.parent) return;
    child.parent = parent;
    parent.children.push(child);
    if (child.matters) this.keep(parent);
  }

  private databaseOf(run: string, db: string, from: string): Database {
    this.querying.add(run);
    const id = JSON.stringify([run, db]);
    let database = this.databases.get(id);
    if (!database) {
      // An app with Prisma names its database anew at every start.
      for (const [other, its] of this.databases) if (!this.isUsed(its, LATE) && !this.isAwaited(its.run, its.db)) this.databases.delete(other);
      let arrived = (): void => {};
      const answer = new Promise<void>((resolve) => {
        arrived = resolve;
        setTimeout(resolve, FIRST).unref();
      });
      this.databases.set(id, database = { run, db, processes: new Set(), catalog: null, models: null, gone: false, isReplaced: false, names: new Map(), askedAt: -Infinity, answer, arrived });
    }
    database.processes.add(from);
    return database;
  }

  /** Every start of an app with Prisma brings the same catalog under a new name. It is kept once. */
  private sameCatalog({ identity, searchPath, timeZone, columns }: Catalog): Catalog | undefined {
    return [...this.databases.values()].flatMap(({ catalog }) => catalog ?? []).find((known) => known.identity === identity && known.timeZone === timeZone
      && isDeepStrictEqual(known.searchPath, searchPath) && isDeepStrictEqual(known.columns, columns));
  }

  /** Reads every event that has what it needs. */
  private async goOn(): Promise<void> {
    if (!this.waiting.length) return;
    const left: Waiting[] = [], closed = new Set<string>();
    for (const item of this.waiting) {
      if (!item.lines.some((line) => closed.has(line)) && await this.process(item)) continue;
      left.push(item);
      for (const line of item.lines) closed.add(line);
    }
    this.waiting = left;

    let size = 0;
    for (const item of left) size += item.size ||= sizeOf(item.event);
    while (size > this.limits.cells) {
      const item = left.shift()!;
      size -= item.size;
      this.giveUp(item);
    }
    this.held = new Set(left.flatMap(readerOf));
    this.changed();
  }

  /** This event will never be read. */
  private giveUp(item: Waiting): void {
    this.forgotWrites = true;                                // it may have been one
    for (const owner of readerOf(item)) owner.incomplete = true;
  }

  /** False: it has to wait. */
  private async process(item: Waiting): Promise<boolean> {
    if (item.owner === null) {
      this.change(item.event);
      return true;
    }
    const { database, owner } = item, { catalog, models } = database;
    let { event } = item;
    if (!catalog && database.isReplaced) {
      for (const its of readerOf(item)) its.incomplete = true;  // what was written there is no older write of anything that can still be shown
      return true;
    }
    if (!catalog || (item.asked && database.answer) || (event.t === 'objects' && event.model !== null && !models)) return false;
    try {
      let isStale = false;
      if (event.t === 'sql' && event.unread) {
        const query = await readSql(event);
        ({ event, isStale } = withSources(event, query, catalog));
        keepQuery(event, query);
      }
      if (!item.asked && event.t !== 'docs' && (isStale || !(event.t === 'sql' ? await sqlIsKnown(event, catalog) : objectsAreKnown(event, models ?? {}, catalog)))) {
        item.asked = true;
        if (this.refresh(database)) return false;            // then the event that came is read anew
      }
      if (event.t === 'sql' && event.unread && event.blind && event.rows.length) owner.blind = true;
      await this.read(event, catalog, database, owner);
    } catch (error) {                                        // one query must not cost us the ones after it
      owner.incomplete = true;
      if (!this.warned) process.emitWarning(error as Error);
      this.warned = true;
    }
    return true;
  }

  private async read(event: Query, catalog: Catalog, database: Database, owner: Owner): Promise<void> {
    const ranAt = (event.t === 'sql' ? event.ranAt : undefined) ?? event.at;
    const view = event.tx === null ? undefined : this.viewOf(event.tx, owner.request ? timeOf(owner) : ranAt - MOMENT, ranAt);
    const found = event.t === 'docs' ? docCells(event, catalog, (cell) => this.shapeAt(cell, event)) : null, { wipes, lists } = found ?? { wipes: [], lists: [] };
    const changes = found ?? (event.t === 'sql' ? await sqlCells(event, catalog, (row, isWrite) => this.isMet(row, event.tx, isWrite, ranAt), owner.id === null ? undefined : owner.secrets) : objectCells(event as ObjectsEvent, database.models ?? {}, catalog));
    if (event.t === 'sql' && owner.id !== null) owner.moreSecrets ||= renamesSecret(event, catalog);
    this.changed();
    const { writes } = changes, tableWrites = changes.tableWrites.filter(({ rows }) => rows !== 0);
    // A query in a transaction may see what will be rolled back, or only what was there at its start.
    const only = !writes.length && !tableWrites.length && !wipes.length, tx = only ? event.tx : undefined;
    // Of a text that failed, a part may have run.
    if (view && (!only || event.error)) {
      view.hasWritten = true;
      if (view.readAt > ranAt) this.correct(view, -Infinity, ranAt);
    }
    // Before the reads are linked: an `update … returning` reads what it has written itself. MongoDB may give back what was there before.
    const own: Own | undefined = view && (writes.length || tableWrites.length) ? { ranAt, end: null, endedAt: Infinity } : undefined;
    const isBefore = event.t === 'docs' && event.writes[0]?.returned === 'before';
    if (own && !isBefore) this.noteOwn(view!, own, writes, tableWrites);
    // A join gives the same cell in many rows.
    const listed = new Set(isSecondHalf(event) ? [...owner.reads].filter(({ read }) => isSameLine(read.site, event.site)).map(({ read }) => readIdOf(read)) : []);
    for (const read of changes.reads) {
      const id = readIdOf(read);
      if (!listed.has(id)) {
        const row = this.keepRead(read, owner, database, tx, view);
        if (view) this.linkOwn(view, read, row, ranAt);
      }
      listed.add(id);
    }
    if (owner.id !== null) owner.missed.push(...changes.tableWrites.filter(({ rows }) => rows === 0));            // there is nothing to undo in them
    if (event.t === 'docs') this.rememberLists(lists, event);
    if (event.t === 'sql' && event.calls && !event.error) {
      const { site, at } = event;
      this.cells++;
      this.writers.add(owner);
      this.keepTableWrite({ requestId: owner.id, site, at, table: null, columns: null, rows: null, zeroIsFine: true, key: null, how: 'change', isCall: true }, owner, database, at);
    }
    if (own && isBefore) this.noteOwn(view!, own, writes, tableWrites);
    if (writes.length || tableWrites.length || wipes.length) {
      // What a write gave back may be what was there before it.
      const back = event.t === 'docs' && event.writes[0]?.returned === 'before' ? [] : changes.reads;
      const unsaved: Unsaved = { owner, database, site: event.site, at: event.at, writes, tableWrites, reads: owner.id === null ? [] : ownValues(writes, back, database), wipes, lists };
      // SQLite saves a write with the last row that the app takes of it, the others before the first one.
      if (event.tx === null) this.save(unsaved, catalog.dialect === 'sqlite' ? event.at : ranAt);
      else {
        unsaved.own = own;
        this.addStep(event.tx, unsaved);
      }
    }
    this.forgetCells();
  }

  // ---- Transactions

  private addStep(tx: string, step: Step): void {
    let open = this.open.get(tx);
    if (!open) {
      this.open.set(tx, open = { steps: [], cells: 0 });
      if (this.open.size > MOST_OPEN) {
        const oldest = first(this.open.keys())!;
        for (const one of this.open.get(oldest)!.steps) endOwn(one, 'lost', Infinity);
        this.open.delete(oldest);
        this.end(oldest, true);
      }
    }
    open.steps.push(step);
    open.cells += cellsIn(step);
    while (open.cells > this.limits.cells) {
      const step = open.steps.shift()!;
      open.cells -= cellsIn(step);
      if ('owner' in step) step.owner.lost = true;
      endOwn(step, 'lost', Infinity);
      this.forgotWrites = true;
    }
  }

  writtenBefore(read: CellRead): 'open' | 'saved' | 'undone' | 'lost' | undefined {
    const own = this.afterOwn.get(read);
    return own && (own.end ?? 'open');
  }

  namedBefore(read: CellRead): 'open' | 'saved' | 'undone' | 'lost' | undefined {
    const own = this.afterNamed.get(read);
    return own && (own.end ?? 'open');
  }

  insertedBefore(read: CellRead): 'open' | 'saved' | 'undone' | 'lost' | undefined {
    const own = this.afterInsert.get(read);
    return own && (own.end ?? 'open');
  }

  /** What a write query may have changed: cells, and the columns of rows and tables. `+`: the tables that got a row whose key nobody knows. */
  private noteOwn({ own }: View, one: Own, writes: CellWrite[], tableWrites: TableWrite[]): void {
    const note = (id: string, column: string): void => {
      let columns = own.get(id);
      if (!columns) {
        if (own.size >= this.limits.cells) return;
        own.set(id, columns = new Map());
      }
      const before = columns.get(column);
      if (before === undefined) columns.set(column, one);
      else if (Array.isArray(before)) {
        if (before.at(-1) !== one && before.push(one) > MOST_OWN) before.shift();
      } else if (before !== one) columns.set(column, [before, one]);
    };
    let last: CellWrite['cell'] | undefined, row = '';
    for (const { cell } of writes) {
      if (cell.key !== last?.key || cell.table !== last?.table) row = rowIdOf(cell);            // the cells of a row stand together
      last = cell;
      note(row, cell.column);
    }
    for (const { table, how, key, columns } of tableWrites) {
      if (table === null || how === 'delete') continue;                  // a row that is read after a DELETE was not taken by it
      if (how === 'insert') note(`+${tableIdOf(table)}`, '*');
      else for (const column of columns ?? ['*']) note(key === null ? tableIdOf(table) : rowIdOf({ ...table, key }), column);
    }
  }

  private linkOwn({ own }: View, read: CellRead, row: string, ranAt: number): void {
    if (!own.size) return;
    const { db, schema, table: name, column } = read.cell, last = this.lastTable;
    if (last.name !== name || last.schema !== schema || last.db !== db) {             // a list has many cells of one table
      const id = tableIdOf(read.cell);
      this.lastTable = { db, schema, name, id, added: `+${id}` };
    }
    const { id, added } = this.lastTable, ofRow = own.get(row), ofTable = own.get(id), ofAdded = own.get(added);
    if (!ofRow && !ofTable && !ofAdded) return;
    const named = newestSeen(newestSeen(undefined, ofRow?.get(column), ranAt), ofRow?.get('*'), ranAt), cell = newestSeen(newestSeen(named, ofTable?.get(column), ranAt), ofTable?.get('*'), ranAt);
    if (named) this.afterNamed.set(read, named);
    if (cell) {
      this.afterOwn.set(read, cell);
      return;
    }
    const inserted = newestSeen(undefined, ofAdded?.get('*'), ranAt);
    if (inserted) this.afterInsert.set(read, inserted);
  }

  /** An ended transaction keeps what it did not save, for a read that is told after its end. Those of the oldest are given up. */
  private retire(view: View): void {
    const unsaved = (one: Own): boolean => one.end !== 'saved';
    for (const [id, columns] of view.own) {
      for (const [column, writes] of columns) {
        const left = [writes].flat().filter(unsaved);
        if (!left.length) columns.delete(column);
        else columns.set(column, left.length === 1 ? left[0]! : left);
      }
      if (!columns.size) view.own.delete(id);
    }
    if (!view.own.size) return;
    this.late.push({ view, rows: view.own.size });            // what is told after the end can still be added to it
    this.lateRows += view.own.size;
    while (this.lateRows > MOST_LATE) {
      const { view: old, rows } = this.late.shift()!;
      this.lateRows -= rows;
      old.own.clear();
    }
  }

  /** Python tells a read when its rows are used up, so it may come after the end, and the first query after a later one. */
  private viewOf(tx: string, from = Infinity, ranAt = Infinity): View {
    const view = this.views.get(tx) ?? this.over.get(tx) ?? { from: Infinity, began: Infinity, firstAt: Infinity, readAt: -Infinity, undoneAt: -Infinity, hasWritten: false, isOver: false, own: new Map() as OwnWrites };
    if (from < view.from) {
      if (view.readAt > -Infinity) this.correct(view, from);
      view.from = from;
    }
    if (ranAt < view.firstAt) Object.assign(view, { firstAt: ranAt, began: from });
    const all = view.isOver ? this.over : this.views;
    all.delete(tx);
    all.set(tx, view);
    if (this.views.size > MOST_OPEN) this.end(first(this.views.keys())!, true);
    return view;
  }

  private end(tx: string, isForgotten = false): void {
    const view = this.views.get(tx) ?? this.viewOf(tx);
    view.isOver = true;
    if (isForgotten) {
      view.undoneAt = Infinity;
      view.own.clear();
    }
    this.views.delete(tx);
    this.over.set(tx, view);
    if (this.over.size > MOST_GONE * MOST_OPEN) this.over.delete(first(this.over.keys())!);
  }

  /** What the reads of this transaction after `at` have said for `met` was too much. */
  private correct(view: View, right: number, at = -Infinity): void {
    for (const owner of [...this.readers, ...this.writers]) {
      for (const { read, place, view: its } of owner.reads) if (its === view && read.at > at && place.met === view.from) place.met = right;
    }
  }

  private change({ tx, state, savepoint, at }: Change): void {
    if (state === 'savepoint') {
      this.addStep(tx, { mark: savepoint });
      return;
    }
    const view = this.views.get(tx) ?? this.over.get(tx);
    if (view?.hasWritten && (state === 'rollback' || state === 'rollback-to')) view.undoneAt = Math.max(view.undoneAt, at);
    if (state === 'commit' || state === 'rollback') this.end(tx);
    const open = this.open.get(tx);
    if (!open) return;
    this.changed();
    const { steps } = open;
    if (state === 'commit') {
      this.open.delete(tx);
      for (const step of steps) if ('owner' in step) {
        endOwn(step, 'saved', at);
        this.save(step, at);
      }
      if (view) this.retire(view);
      this.forgetCells();
      return;
    }
    // The newest mark of that name counts. One that is not here was dropped, or another collector saw it.
    const isIt = (step: Step): boolean => 'mark' in step && step.mark === savepoint;
    let mark = state === 'rollback' ? -1 : steps.length - 1;
    while (mark >= 0 && !isIt(steps[mark]!)) mark--;
    if (state === 'release') {
      // It is gone, and those after it too. What was written since then belongs to the transaction.
      for (const step of steps.splice(Math.max(mark, 0))) if ('owner' in step) steps.push(step);
      return;
    }
    // Without the mark nobody knows which writes came before it and may be saved.
    const isCertain = state === 'rollback' || mark >= 0;
    if (state === 'rollback') this.open.delete(tx);
    else if (!isCertain) this.forgotWrites = true;
    // The mark stays: the app can go back to it again.
    for (const step of steps.splice(mark + 1)) {
      open.cells -= cellsIn(step);
      if (!('owner' in step)) continue;
      endOwn(step, isCertain ? 'undone' : 'lost', at);
      step.owner.lost = true;
      if (isCertain && step.at >= (step.owner.rolledBack?.at ?? -Infinity)) step.owner.rolledBack = { site: step.site, at: step.at };
    }
    if (state === 'rollback' && view) this.retire(view);
  }

  private save({ owner, database, site, writes: named, tableWrites, reads, wipes, lists }: Unsaved, at: number): void {
    const writes = [...named, ...this.takenAway(wipes, named, tableWrites)];
    this.move(lists, at);                                    // until the COMMIT the others saw them where they were
    const tables = new Map<string, TableName | null>(wipes.map(({ cell: { key: _, column: __, ...table } }) => [`${table.schema}.${table.table}`, table]));
    owner.saved++;
    this.readers.delete(owner);
    this.writers.add(owner);
    this.cells += writes.length + tableWrites.length;
    for (const write of writes) {
      write.at = at;
      const place = this.placeOf(write);
      place.uses++;
      insert(place.writes, write);
      owner.writes.push({ write, place });
      tables.set(`${write.cell.schema}.${write.cell.table}`, place.row.table);
      if (write.value !== undefined) {
        place.column.names.add(database.names.get(place.column.id) ?? nameIn(write.cell));
        if (at >= (place.last?.at ?? 0)) place.last = { value: write.value, at };
      }
      settle(place);
    }
    for (const write of tableWrites) {
      this.keepTableWrite(write, owner, database, at);
      tables.set(write.table ? `${write.table.schema}.${write.table.table}` : '', write.table);
    }
    for (const table of tables.values()) {
      const id = table && tableIdOf(table);
      // Not by what the line is now: `Lines` may still change it.
      if (!owner.wrote.some((one) => one.id === id && one.site === site)) owner.wrote.push({ id, table, site, at });
    }
    for (const read of reads) this.keepRead(read, owner, database);
  }

  // ---- What is kept

  private keepTableWrite(write: TableWrite, owner: Owner, database: Database, at: number): void {
    const id = write.table ? tableIdOf(write.table) : database.catalog!.identity, list = this.tables.get(id) ?? [];
    write.ranAt ??= write.at;
    write.at = at;
    this.tables.set(id, list);
    insert(list, write);
    owner.writes.push({ write, list });
  }

  private keepRead(read: CellRead, owner: Owner, database: Database, tx?: string | null, view?: View): string {
    const place = this.placeOf(read), kept = { read, owner, place, tx, view };
    read.cell = place.cell;                                  // one object for all reads of the cell
    read.no = ++this.readNo;
    place.uses++;
    if (!read.cell.dialect) {
      place.column.names.add(read.codeName);
      database.names.set(place.column.id, read.codeName);
    }
    if (read.at >= (place.last?.at ?? 0)) place.last = { value: read.value, at: read.at };
    // How long the query took is not known, but it came after the start of its request.
    const saw = owner.request ? timeOf(owner) : read.at - MOMENT, before = place.sight;
    if (tx === null && saw > (before?.saw ?? -Infinity)) {
      place.sight = { stored: read.stored, saw };
      settle(place, before);
    }
    // It may only see what was there when it began, and what it has written itself can still be taken back.
    if (view && !view.isOver && !view.hasWritten) {
      place.met = Math.max(place.met, view.from);
      view.readAt = Math.max(view.readAt, read.at);
    }
    this.cells++;
    const tables = database.catalog && tablesOf(database.catalog), column = tables?.column(tables.find(read.cell), read.cell.column);
    if ((column?.decimal || column?.type === 'numeric') && typeof read.value === 'number') owner.decimals.add(kept);
    this.index.add(read.value, kept);
    const length = column?.type === 'time' && database.catalog?.dialect === 'mysql' ? lengthText(read.value) : null;      // Postgres gives Python a time of the day
    if (length !== read.value) this.lengths.add(length, kept);
    owner.reads.add(kept);
    (owner.saved ? this.writers : this.readers).add(owner);
    return place.row.id;
  }

  private placeOf(seen: CellRead | CellWrite): Place {
    const { cell, requestId } = seen, { db, schema, table, key, dialect } = cell, id = rowIdOf(cell), at = 'ranAt' in seen ? seen.ranAt : seen.at;
    let row = this.rows.get(id);
    if (row && at < row.first.at) row.first = { requestId, at };
    if (!row) {
      this.rows.set(id, row = { id, table: { db, schema, table, ...(dialect && { dialect }) }, key, places: new Map(), first: { requestId, at }, lists: new Map(), movedAt: -Infinity });
      for (const value of Object.values(key ?? {})) {
        const same = this.rowsByKey.get(value);
        if (same) same.add(row);
        else this.rowsByKey.set(value, new Set([row]));
      }
    }
    let place = row.places.get(cell.column);
    if (!place) {
      const columnId = columnIdOf(cell);
      // A path can have an id in it, so there is no end to them.
      let column = dialect ? { id: columnId, names: new Set([nameIn(cell)]) } : this.columns.get(columnId);
      if (!column) this.columns.set(columnId, column = { id: columnId, names: new Set() });
      row.places.set(cell.column, place = { no: ++this.placeNo, row, cell, column, uses: 0, writes: [], last: null, sight: null, met: -Infinity });
    }
    return place;
  }

  // ---- Documents

  /** What a write of a whole document, or of a part of it, took away without a word: the fields that somebody has seen there and that the new value lacks. */
  private takenAway(wipes: Wipe[], named: CellWrite[], tableWrites: TableWrite[]): CellWrite[] {
    const written = new Set(named.map(({ cell }) => rowIdOf(cell) + cell.column)), found: CellWrite[] = [];
    for (const { cell: { column: path, ...document }, how, ...seen } of wipes) {
      const id = rowIdOf(document), unknown = tableWrites.flatMap(({ columns, key }) => (key?._id === document.key!._id ? columns ?? [] : []));
      for (const { cell } of this.rows.get(id)?.places.values() ?? []) {
        const { column } = cell;
        if (written.has(id + column) || (column === '_id' && how !== 'deleted') || isPlaced(column) || !covers(path, column) || unknown.some((one) => covers(one, column))) continue;
        written.add(id + column);
        found.push({ ...seen, cell, how, ...(how === 'deleted' ? { value: undefined, stored: undefined } : { value: null, stored: null }) });
      }
    }
    return found;
  }

  /** Which element stands at a place of a list only shows if the same request has read that list, and nothing can have moved it since. */
  private shapeAt(cell: Cell, { requestId }: DocsEvent): Shape {
    const row = this.rows.get(rowIdOf(cell)), list = row?.lists.get(cell.column), start = requestId === null ? undefined : this.requests.get(requestId)?.request?.at;
    if (list) {
      const mayMove = ({ at, how, key, columns }: TableWrite): boolean => at >= start! && key === null && how === 'change' && (columns === null || columns.some((one) => moves(one, cell.column)));
      return start !== undefined && list.by.has(requestId!) && !this.tableWrites(cell).some(mayMove) ? list.ids : 'list';
    }
    if (cell.column.endsWith(']')) return this.hasElement(cell) ? 'doc' : undefined;
    const inside = [...row?.places.keys() ?? []].find((column) => column.startsWith(`${cell.column}.`) || column.startsWith(`${cell.column}[`));
    return inside === undefined ? row?.places.has(cell.column) ? 'value' : undefined : inside[cell.column.length] === '.' ? 'doc' : 'list';
  }

  /** Somebody has seen this element, and nobody has taken it away since. */
  private hasElement(cell: Cell): boolean {
    const last = this.rows.get(rowIdOf(cell))?.places.get(`${cell.column}._id`)?.last;
    if (!last || last.value === null || last.value === undefined) return false;
    return !this.tableWrites(cell).some((other) => other.at >= last.at && (other.key === null || other.key._id === cell.key?._id) && (other.columns ?? ['']).some((one) => covers(one, cell.column)));
  }

  private rememberLists(lists: List[], { requestId, tx, at }: DocsEvent): void {
    const start = requestId === null ? undefined : this.requests.get(requestId)?.request?.at;
    this.move(lists, at);
    // In a transaction a request may see what never stays.
    if (start === undefined || (tx !== null && this.open.get(tx)?.steps.length)) return;
    for (const { cell, ids } of lists) {
      const row = this.rows.get(rowIdOf(cell)), known = row?.lists.get(cell.column);
      if (!row || !ids || row.movedAt >= start) continue;    // this may be from before the move
      if (known && isDeepStrictEqual(known.ids, ids)) {
        known.by.add(requestId!);
        if (known.by.size > MOST_SEEN) known.by.delete(first(known.by)!);
      } else row.lists.set(cell.column, { ids, by: new Set([requestId!]) });
    }
  }

  private move(lists: List[], at: number): void {
    for (const { cell, ids } of lists) {
      const row = ids ? undefined : this.rows.get(rowIdOf(cell));
      if (!row) continue;
      row.movedAt = Math.max(row.movedAt, at);
      for (const list of row.lists.keys()) if (moves(cell.column, list)) row.lists.delete(list);
    }
  }

  /** Whether the transaction of this read may have changed the cell before, in a way that did not stay or is not known yet. */
  private hasChanged(owner: Owner, { read, place }: KeptRead, tx: string): boolean {
    return owner.id === null || owner.lost || !!this.open.get(tx)?.steps.some((step) => 'owner' in step && step.owner === owner)
      || owner.writes.some((kept) => (!('place' in kept) || kept.place === place) && (kept.write.ranAt ?? kept.write.at) <= read.at);
  }

  /**
   * Whether this row has been read or written, and nothing can have taken it away since: it may be back with its key in other letters.
   * `tx`: what that transaction did before counts too, although nobody else sees it. `ranAt`: of the query that names the row.
   */
  private isMet(row: TableName & { key: RowKey }, tx: string | null, isWrite: boolean, ranAt: number): boolean {
    const id = rowIdOf(row), inAnyLetters = id.toLowerCase(), table = tableIdOf(row), places = [...this.rows.get(id)?.places.values() ?? []];
    const steps = ((tx !== null && this.open.get(tx)?.steps) || []).flatMap((step) => ('owner' in step ? [step] : []));
    const last = inOrder([...places.flatMap(({ writes }) => writes), ...steps.flatMap(({ writes }) => writes.filter(({ cell }) => rowIdOf(cell) === id))]).at(-1);
    const takes = ({ how, key, columns }: TableWrite): boolean => how !== 'insert' && columns === null && (key === null || rowIdOf({ ...row, key }).toLowerCase() === inAnyLetters);
    const own = steps.flatMap(({ tableWrites }) => tableWrites.filter((one) => (!one.table || tableIdOf(one.table) === table) && takes(one)));
    const others = [table, row.db].flatMap((list) => this.tables.get(list) ?? []).filter(takes), deleted = last?.how === 'deleted' ? [last] : [];
    const isAfterwards = (at: number): boolean => [...others, ...deleted].some((one) => one.at > at), view = tx === null ? undefined : this.views.get(tx) ?? this.over.get(tx);
    // A query that is told late may have found the row in other letters.
    if (isAfterwards(ranAt) || own.some((one) => one.at > ranAt)) return false;
    // So may an old transaction, and one that had changed them itself.
    if (!isWrite && view && (view.undoneAt > ranAt || (!own.length && isAfterwards(Math.max(view.from, view.firstAt - MOMENT))))) return false;
    const gone = inOrder<Timed>([...[...others, ...own].filter(({ key }) => key === null || rowIdOf({ ...row, key }) === id), ...deleted]).at(-1), goneAt = gone?.at ?? -Infinity;
    // The statement that wrote the row may itself have taken away another one.
    if (last !== undefined && last.how !== 'deleted' && (!gone || isAfter(last, gone) >= 0)) return true;
    const isOwnGone = own.length > 0 || steps.some(({ writes }) => writes.some(({ cell, how }) => how === 'deleted' && rowIdOf(cell) === id));
    return !isOwnGone && places.some(({ sight, met }) => sight !== null && sight.saw > goneAt || met > goneAt);
  }

  /** The last write to the row had deleted it: a button that was pressed twice. */
  private wasGone({ table, key, columns, at }: TableWrite): boolean {
    if (!table || !key || columns !== null) return false;    // a write without columns is a delete
    const places = [...this.rows.get(rowIdOf({ ...table, key }))?.places.values() ?? []];
    return inOrder(places.flatMap(({ writes }) => writes.filter(({ ranAt }) => ranAt < at))).at(-1)?.how === 'deleted';
  }

  private family(requestIds: string[]): Family {
    const id = JSON.stringify(requestIds);
    let family = this.families.get(id);
    if (!family) {
      const own = this.withChildren(requestIds), owners = new Set(own), newest = new Map<string, Owner>();
      for (const owner of [...own].sort((a, b) => timeOf(a) - timeOf(b))) newest.set(addressOf(owner), owner);
      // The last answer the page got from an address may be forgotten in favour of a later one that another tab got.
      if ([...newest.values()].some(({ repeated }) => repeated)) for (const owner of [...this.readers, ...this.writers]) {
        const last = newest.get(addressOf(owner));
        if (last?.repeated && timeOf(owner) > timeOf(last)) owners.add(owner);
      }
      this.families.set(id, family = { owners, runs: new Set([...own].map(({ run }) => run)), places: new Set([...owners].flatMap(({ reads }) => [...reads].map(({ place }) => place))),
        reads: [...own].flatMap(({ reads }) => [...reads].map(({ read }) => read)).sort((a, b) => a.no! - b.no!) });
    }
    return family;
  }

  private withChildren(requestIds: string[]): Set<Owner> {
    const owners = new Set(requestIds.flatMap((one) => this.requests.get(one) ?? []));
    for (const { children } of owners) for (const child of children) owners.add(child);        // the loop also reaches what is added here
    return owners;
  }

  // ---- What is forgotten

  /** The newest stay. Requests that wrote go last. Of both kinds first those go that came again later, then the oldest. */
  private forgetRequests(): void {
    const { requests } = this.limits, count = this.used.size - requests;
    if (count > 0) {
      const kinds = new Map([...this.used].map((one) => [one, kindOf(one)])), kind = (one: Owner): string => kinds.get(one)!;
      const all = [...this.used], readers = all.filter(({ saved }) => !saved), newest = new Set(all.slice(-Math.ceil(requests * NEWEST)));
      const inTurn = new Set([...repeated(readers, kind), ...readers, ...repeated(all, kind), ...all]);
      const old = [...inTurn].filter((one) => !newest.has(one)).slice(0, count);
      // The requests it led to stay, but without it they stand in for nobody.
      this.missIn([...this.withChildren(old.map(({ id }) => id!))].filter(({ reads }) => reads.size));
      for (const owner of old) this.forgetRequest(owner);
    }
    while (this.idle.size > MOST_IDLE) this.forgetRequest([...this.idle].find(({ status }) => status !== null) ?? first(this.idle)!);
    const most = requests * MOST_GONE, ids = this.gone.size > most ? [...this.gone] : [];
    if (ids.length) this.isUnsure = true;
    for (const [id] of [...new Set([...repeated(ids, ([, one]) => kindOf(one)), ...ids])].slice(0, ids.length - Math.floor(most * 0.9))) this.gone.delete(id);
  }

  private forgetRequest(owner: Owner): void {
    this.changed();
    const hadRead = hasRead(owner);
    if (!owner.asset && (owner.request || hadRead)) this.gone.set(owner.id!, { address: addressOf(owner), site: owner.queries.at(-1)?.site, hadRead });
    if (hadRead && owner.parent) owner.parent.incomplete = true;
    this.requests.delete(owner.id!);
    this.forgetSecrets(owner);
    for (const set of [this.used, this.idle, this.readers, this.writers]) set.delete(owner);
    this.forgetReads([...owner.reads]);
    this.forgetWrites(owner.writes.splice(0));
    owner.parent?.children.splice(owner.parent.children.indexOf(owner), 1);
    for (const child of owner.children) {
      child.parent = null;
      child.click = owner.click ?? child.click;
    }
  }

  /**
   * First what a later request to the same address has read again: a page that asks for its list every two seconds would push out what it
   * read only once. Then what requests that never wrote have read, those first that came again later, then the oldest. Then what the
   * others have read. The newest reads stay. Writes go last.
   */
  private forgetCells(): void {
    if (this.cells <= this.limits.cells) return;
    this.changed();
    const most = Math.floor(this.limits.cells * 0.9);        // room for more than one query: looking at every read takes time
    const newest = this.readNo - this.limits.cells * NEWEST;
    const again = this.readAgain().slice(0, this.cells - most);
    for (const { owner } of again) owner.repeated = true;
    this.forgetReads(again);
    const lost: Owner[] = [];
    for (const owner of [...repeated([...this.readers], kindOf), ...this.readers, ...this.writers]) {
      if (this.cells <= most) break;
      const old = [...owner.reads].filter(({ read }) => read.no! <= newest).slice(0, this.cells - most);
      if (old.length) lost.push(owner);
      this.forgetReads(old);
    }
    this.missIn(lost);
    for (const owner of [...this.writers]) {
      if (this.cells <= most) break;
      this.forgetWrites(owner.writes.splice(0, this.cells - most));
      if (!owner.writes.length && !owner.reads.size) this.writers.delete(owner);
    }
  }

  /** They lose reads for good, and so do the earlier requests to the same address that they stood in for. */
  private missIn(owners: Owner[]): void {
    const until = new Map<string, number>();
    for (const owner of owners) {
      const address = addressOf(owner);
      owner.incomplete = true;
      until.set(address, Math.max(until.get(address) ?? 0, timeOf(owner)));
    }
    if (until.size) for (const one of this.used) if (one.repeated && !one.incomplete && timeOf(one) < (until.get(addressOf(one)) ?? 0)) one.incomplete = true;
  }

  /** Reads that later requests to the same address have made again with the same result, the most often repeated first. */
  private readAgain(): KeptRead[] {
    const all: { kept: KeptRead; from: number }[] = [], addresses = new Map<string, number>();
    for (const owner of [...this.readers, ...this.writers]) {
      const address = addressOf(owner), from = addresses.get(address) ?? addresses.size;
      addresses.set(address, from);
      // What a request read of a cell that it wrote tells whether a write was lost.
      const written = new Set(owner.writes.map((kept) => 'place' in kept ? kept.place : null));
      for (const kept of owner.reads) if (kept.place.uses > 1 && !written.has(kept.place)) all.push({ kept, from });
    }
    all.sort((a, b) => a.kept.read.no! - b.kept.read.no!);
    return repeated(all, ({ kept: { place, read }, from }) => `${place.no} ${from} ${read.codeName} ${read.stored ?? '\0'}`).map(({ kept }) => kept);
  }

  private forgetReads(reads: KeptRead[]): void {
    this.cells -= reads.length;
    for (const kept of reads) {
      const { read, owner, place } = kept;
      owner.reads.delete(kept);
      owner.decimals.delete(kept);
      if (!owner.reads.size) {
        this.readers.delete(owner);
        if (!owner.writes.length) this.writers.delete(owner);
      }
      this.index.delete(read.value, kept);
      this.lengths.delete(lengthText(read.value), kept);
      this.free(place);
    }
  }

  private forgetWrites(writes: KeptWrite[]): void {
    this.cells -= writes.length;
    if (writes.length) this.forgotWrites = true;
    for (const kept of writes) {
      const list: unknown[] = 'list' in kept ? kept.list : kept.place.writes;
      list.splice(list.indexOf(kept.write), 1);
      if ('place' in kept) this.free(kept.place);
    }
  }

  private free(place: Place): void {
    const { row, cell } = place;
    if (--place.uses) return;
    row.places.delete(cell.column);
    if (row.places.size) return;
    this.rows.delete(row.id);
    for (const value of Object.values(row.key ?? {})) {
      const same = this.rowsByKey.get(value);
      if (same?.delete(row) && !same.size) this.rowsByKey.delete(value);
    }
  }
}

const tableIdOf = ({ db, schema, table }: TableName): string => JSON.stringify([db, schema, table]);
const columnIdOf = ({ db, schema, table, column }: TableName & { column: string }): string => JSON.stringify([db, schema, table, column]);
const rowIdOf = (row: TableName & { key: RowKey | null }): string => tableIdOf(row) + (row.key ? JSON.stringify(Object.entries(row.key).sort()) : '');
const depthOf = ({ cell: { column, dialect } }: Place): number => (dialect ? column.split('.').length : 0);
/** What the code calls a column that nobody has read yet. */
const nameIn = ({ column, dialect }: Cell): string => (dialect ? lastName(column) : column);
/** Whether a write to `path` can move the elements of this list. One to a field of an element does not. */
const moves = (path: string, list: string): boolean => covers(path.endsWith(']') ? path.slice(0, path.lastIndexOf('[')) : path, list);
const readIdOf = ({ cell, codeName, stored }: CellRead): string => rowIdOf(cell) + JSON.stringify([cell.column, codeName, stored]);
const isSameLine = (a: Site | null, b: Site | null): boolean => a?.line === b?.line && a?.file === b?.file;
const first = <T>(all: Iterable<T>): T | undefined => all[Symbol.iterator]().next().value;
const timeOf = ({ request }: Owner): number => request?.at ?? 0;
/** Where a request went and from where, as far as it is known: the tab, and the request it was made for. */
const addressOf = ({ id, run, click, request, parent }: Owner): string =>
  JSON.stringify([run, click?.tab, request ? [request.method, request.path] : id, parent && addressOf(parent)]);
/** Requests to one address that end with the same query. With GraphQL everything has one address. */
const kindOf = (one: Owner | Gone): string => ('address' in one ? one.address + JSON.stringify(one.site) : addressOf(one) + JSON.stringify(one.queries.at(-1)?.site));
/** Whether it, or a request it led to, asked a database for something. */
const hasRead = ({ queries, incomplete, children }: Owner): boolean => queries.length > 0 || incomplete || children.some(hasRead);
/** By time. The writes of one transaction got their time together, at its end. */
const isAfter = (a: Timed, b: Timed): number => a.at - b.at || (a.ranAt ?? a.at) - (b.ranAt ?? b.at);
const inOrder = <T extends Timed>(all: T[]): T[] => all.sort(isAfter);
const cellsIn = (step: Step): number => 'owner' in step ? step.writes.length + step.tableWrites.length + step.wipes.length : 0;
/** Whether the rows leave something out of a secret column that only the catalog of Postgres knows as one: `select recovery_codes as list`. */
function renamesSecret({ fields, rows }: SqlEvent, { columns }: Catalog): boolean {
  return fields.some(({ name, codeName, tableId, columnId }, i) => {
    if (!tableId || ![name, codeName ?? ''].every((known) => !isSecretPath(`${known}[#]`)) || !rows.some((row) => typeof row[i] === 'object' && row[i] !== null)) return false;
    const own = columns.find((column) => column.tableId === tableId && column.columnId === columnId)?.column;
    return own !== undefined && isSecretPath(`${own}[#]`);
  });
}

/** Secrets that the query has sent: `insert into keys (token) values ($1)`. Nobody knows the id of such a row, so it is no cell. */
function sentIn(event: SqlEvent): LeftOut {
  const sent = new Secrets();
  if (event.params.some((param) => typeof param === 'string')) for (const [i, names] of namesOfParams(event).entries()) {
    const value = event.params[i];
    if (typeof value === 'string' && names.some(isSecretWord)) sent.add(names, value);
  }
  return { secrets: sent.told().secrets };                   // an import sends many, and no page shows them
}

/** Every CASE without a name, up to its own `end`. Postgres calls them all `case`. Where quotes that belong to no text hide them, all of it. */
function casesIn(text: string): string {
  const found: string[] = [];
  let depth = 0, start = 0;
  for (const { 0: token, index } of text.matchAll(/'(?:[^']|'')*'|"[^"]*"|[\p{L}_][\p{L}\p{N}_$]*/gu)) {
    const word = token.toLowerCase(), end = index + token.length;
    if (word === 'case' && depth++ === 0) start = index;
    else if (word === 'end' && depth > 0 && --depth === 0 && !/^\s+as\s/i.test(text.slice(end, end + 100))) found.push(text.slice(start, end));
  }
  return found.length ? found.join(' , ') : /\bcase\b[^]*\bend\b/i.exec(text)?.[0] ?? '';
}

/** What stands before the name of a result, or in the function that gave it its name. */
function expressionOf(text: string, name: string): string {
  const named = name.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  const at = text.search(new RegExp(`\\sas\\s+["\`]?${named}(?![\\p{L}\\p{N}_])`, 'iu'));
  if (at < 0 && name === 'case') return casesIn(text);
  if (at < 0) return name === '?column?' ? text : new RegExp(`(?<![\\p{L}\\p{N}_])${named}\\s*\\((?:[^()]|\\([^()]*\\))*\\)`, 'iu').exec(text)?.[0] ?? '';
  let start = at, depth = 0;
  for (; start > 0; start--) {
    const sign = text[start - 1];
    if (sign === "'" || sign === '"') start = Math.max(1, text.lastIndexOf(sign, start - 2) + 1);                         // a comma in a text divides nothing
    else if (sign === ')' || sign === ']') depth++;
    else if (((sign === '(' || sign === '[') && depth-- === 0) || (sign === ',' && depth === 0)) break;
  }
  return text.slice(start, at);
}

/** A text behind an arrow, a bracket or a comma, and what can stand between it and the next step: `)`, `]`, `::jsonb`, `-> 0`. */
const STEP_INTO_JSON = /(->>?|#>>?|_extract_path(?:_text)?\s*\([^'"(),]*,|[[,(])\s*(?:array\s*\[\s*)?(?:'((?:[^']|'')*)'|"((?:[^"]|"")*)")(?:[\s\])]|::\w+|->>?\s*-?\d+(?!\w))*/gi;

/** The paths in JSON that an expression takes, by their names: `config -> 'security' ->> 'answer'`, `json_extract(config, '$.security.answer')`, `config #>> '{security,answer}'`. */
function pathsIn(expression: string): string[][] {
  const paths: string[][] = [];
  let path: string[] | null = null, isList = false, end = -1;
  for (const { 0: all, 1: sign = '', 2: single, 3: double, index } of expression.matchAll(STEP_INTO_JSON)) {
    const text = single?.replaceAll("''", "'") ?? double!.replaceAll('""', '"'), isNext = index === end;
    if (!isNext) path = null;
    if (sign === ',' && isList && isNext && path) path.push(...namesOnPath(text));           // one of several in a function or in a list
    else {
      isList = sign.length > 3 || /^#>>?\s*array/i.test(all);
      const isStep = isList || /^[-#[]/.test(sign);
      if (!isStep && !isPath(text)) path = null;
      else if (isStep && path) path.push(...namesOnPath(text));
      else paths.push(path = namesOnPath(text));
    }
    end = index + all.length;
  }
  return paths;
}

/** Of every CASE only its results, without those that the app has written there itself: `case when password is null then 'none' else name end`. */
function withoutAsked(expression: string): string {
  if (!/\bcase\b/i.test(expression)) return expression;
  const open: { results: string[]; isResult: boolean }[] = [{ results: [''], isResult: true }];
  for (const [token] of expression.matchAll(/'(?:[^']|'')*'|"[^"]*"|`[^`]*`|[\p{L}_][\p{L}\p{N}_$]*|[^]/gu)) {
    const word = token.toLowerCase(), inner = open.at(-1)!;
    if (word === 'case') open.push({ results: [], isResult: false });
    else if (open.length > 1 && (word === 'then' || word === 'else')) inner.isResult = inner.results.push('') > 0;
    else if (open.length > 1 && word === 'when') inner.isResult = false;
    else if (open.length > 1 && word === 'end') {
      open.pop();
      const outer = open.at(-1)!;
      if (outer.isResult) outer.results.push(`${outer.results.pop()}(${inner.results.filter((one) => !/^\s*'(?:[^']|'')*'\s*$/.test(one)).join(' , ')})`);
    } else if (inner.isResult) inner.results.push(inner.results.pop() + token);
  }
  return open.flatMap(({ results }) => results).join(' ');
}

/** Whether an expression counts or asks something, outside of its texts. */
const counts = (expression: string): boolean => /\b(?:count|length|exists|is)\b/i.test(expression.replace(/'[^']*'|"[^"]*"/g, ' '));

/**
 * given: an expression without the parts of its lists that only count, because `array[length(name), password]` has a secret in it. One that joins something to
 * a count loses only the words for that: `array[length(name) || password]`. outside: what stands in no list.
 */
function listsIn(expression: string): { given: string; outside: string } {
  const given: string[] = [], open: { from: number; isCounted: boolean; isJoined: boolean }[] = [];           // the part of each list that is read now
  let outside = '';
  for (const [token] of expression.matchAll(/'[^']*'|"[^"]*"|[^'"[\],]+|[^]/g)) {
    const part = open.at(-1);
    if (!part) outside += token;
    else if (token !== ',' && token !== ']') {
      part.isCounted ||= counts(token);
      part.isJoined ||= token.includes('||');
    } else if (open.pop()!.isCounted && !part.isJoined) given.length = part.from;
    given.push(part ? token.replace(/\b(?:count|length|exists|is)\b/gi, '') : token);
    if (token === '[' || (part && token === ',')) open.push({ from: given.length, isCounted: false, isJoined: false });
  }
  return { given: given.join(''), outside };
}

/** What a result with this name is made of. isTaken: of something that is called like a secret. isJson: the query makes JSON of it, and the app looks into that. */
interface Made { paths: string[][]; isTaken: boolean; isJson: boolean }
function madeOf(text: string, name: string): Made {
  const expression = withoutAsked(expressionOf(text, name)), { given, outside } = listsIn(expression), words = given.match(/[\p{L}_][\p{L}\p{N}_$]*/gu) ?? [];
  return { paths: pathsIn(expression), isTaken: !counts(given) && (words.some(isSecretWord) || pathsIn(given).some((path) => asksSecret(path, isSecretWord))), isJson: /\bjson/i.test(outside) };
}

/**
 * Whether a result column with this name may give a secret one, by a rule for names. Before any catalog has come, and where nobody can say which column it is, the names in the text
 * have to tell. `params`: the texts in each of them.
 */
async function renamedIn(event: SqlEvent, params: string[][]): Promise<(isSecret: (name: string) => boolean) => (name: string) => boolean> {
  const { text, dialect } = event, words = (text: string): string[] => text.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const asked = { ...event, params: event.params.map((param, i) => params[i]![0] ?? param) };
  const namesBy = dialect ? (isSecret: (name: string) => boolean) => secretNames({ ...asked, dialect }, isSecret) : await secretNamesOfPostgres(text, params);
  return (isSecret) => {
    const names = namesBy(isSecret);
    // In a text that cannot be read, nobody knows what a parameter is for.
    const isAny = names ? names.has('*') : [text, ...params.flat()].some((one) => saysSecret(one, isSecret));
    // Python's sqlite3 can take off what stands behind a bracket, and a parameter with it.
    const hasParam = (name: string): boolean => /\?|[:@$][\p{L}\p{N}_]/u.test(name) || text.includes(`${name}[`) || text.includes(`${name} [`);
    // The database may make a name of the text, and count one that is there twice: `lower(note)`, `note:1`.
    return (name) => isAny || names !== null && names.size > 0 && ([name, name.replace(/:\d+$/, ''), ...words(name)].some((one) => names.has(one.toLowerCase())) || names.has('?') && hasParam(name));
  };
}

/** A text out of JSON can come with its quotes, and the app takes them off: `JSON_EXTRACT` of MySQL, and SQLAlchemy. */
function withoutQuotes(text: string): string {
  if (!/^"[^]*"$/.test(text)) return text;
  try {
    return String(JSON.parse(text));
  } catch {
    return text;
  }
}

/** Secrets that the query takes out of their column under another name: `unnest(recovery_codes) as code`, `config->>'password' as p`. `sent`: what a process of Python had sent. */
async function takenOut(event: SqlEvent, sent: SqlEvent | undefined): Promise<LeftOut> {
  const { text, fields, truncated, unread, dialect } = event, { rows, params } = sent ?? event, secrets = new Secrets();
  const isComputed = ({ tableId, from }: SqlEvent['fields'][number], i: number): boolean =>
    !tableId && !from && rows.some((row) => typeof row[i] === 'string' || (typeof row[i] === 'object' && row[i] !== null));
  const own = (sent || (unread && dialect)) && fields.some(isComputed) ? await renamedIn(event, params.map((param) => textsIn(param, text))) : null, isRenamed = own?.(mayNameSecret);
  const made = new Map<string, Made>(), besideValue = fields.some(({ name }) => isValueColumn(name));
  let isNoCount: ((name: string) => boolean) | null = null;
  let hasMore = false;
  for (const [i, one] of fields.entries()) {
    if (!isComputed(one, i)) continue;
    const { name, codeName } = one;
    const isNamed = isSecretPath(name) || isSecretPath(codeName ?? ''), { paths, isTaken, isJson } = made.get(name) ?? madeOf(text, name);
    made.set(name, { paths, isTaken, isJson });
    if (!isNamed && !isTaken && !isRenamed?.(name)) {
      // JSON says itself what is in it: `config -> '$.auth' as a`. Under `key` it says nothing.
      const from = paths.filter((path) => !/^(?:key|anahtar)s?$/i.test(path.at(-1) ?? 'key')).slice(0, 20).map((path) => path.join('.'));
      for (const path of from.length ? from : [codeName ?? name]) for (const row of rows) {
        const value = sent ? wasIn(row[i]!) : row[i];
        if (typeof value === 'object' ? sent && from.length : typeof value === 'string' && /^\s*[[{]/.test(value)) secrets.add([path], value);
      }
      continue;
    }
    // Before anybody knows the table, the text has to tell whether `key` names a setting here, or is one: `config ->> ? as key` with 'password'.
    const isSetting = own !== null && !isTaken && /(?:key|anahtar)$/i.test(name) && !isRenamed!(name) && !holdsKeys(text);
    // Where only a list could be meant, as in `sum(tokens)`, a number is a count.
    const kind = !own || isNamed || isTaken || (isNoCount ??= own(isSecretWord))(name) ? 'secret' : 'tokens';
    for (const row of rows) {
      const value = own && typeof row[i] === 'string' ? withoutQuotes(row[i]) : row[i];
      if (typeof value === 'string' && isSetting && isName([name, codeName ?? name], value, besideValue)) continue;
      if (typeof value === 'string') secrets.add([kind], value);
      else if (sent && isRenamed?.(name)) secrets.add([kind], wasIn(value!));
      else hasMore ||= typeof value === 'object' && value !== null && !isNamed && !isJson;
    }
  }
  return { ...secrets.told(truncated), ...(hasMore && { moreSecrets: true }) };
}

/** Whether a statement names something that has keys in it, and no settings. */
const holdsKeys = (text: string): boolean => text.replace(/'(?:[^']|'')*'|\bjoin\b/gi, ' ').match(/[\p{L}_][\p{L}\p{N}_$]*/gu)?.some((word) => isSecretWord(word) || OF_KEYS.test(word)) ?? false;

/** Whether a document has bytes, or a text that is too long, under the name of a secret. */
function leavesOutSecret(value: DocValue | null, path = ''): boolean {
  if (value === null || typeof value !== 'object') return false;
  if ('omitted' in value) return path !== '' && isSecretPath(path);
  if ('list' in value) return value.list.some((one) => leavesOutSecret(one, `${path}[#]`));
  return 'doc' in value && Object.entries(value.doc).some(([name, one]) => leavesOutSecret(one, name.startsWith('$') ? path : path ? `${path}.${name}` : name));
}

/** A relational query of Drizzle comes as SQL and then as objects, which also hold the rows inside of a row. */
const isSecondHalf = (event: Query): boolean => event.t === 'objects' && event.via === 'drizzle';

/** Those that came again later under the same name, the most often repeated first. `all`: the oldest first. */
function repeated<T>(all: T[], nameOf: (one: T) => string): T[] {
  const later = new Map<string, number>(), found: { one: T; times: number }[] = [];
  for (let i = all.length - 1; i >= 0; i--) {
    const one = all[i]!, name = nameOf(one), times = later.get(name) ?? 0;
    later.set(name, times + 1);
    if (times) found.push({ one, times });
  }
  return found.sort((a, b) => b.times - a.times).map(({ one }) => one);
}

/** Whose reads this event has. Nobody's, if it is a write that gave nothing back but a number. */
function readerOf({ event, owner }: Waiting): Owner[] {
  const reads = event.t === 'docs' ? event.docs.length : event.t === 'sql' ? event.fields.length : event.t === 'objects' && !/^(?:create|update|delete)Many$|^executeRaw$/.test(event.action);
  return owner && reads ? [owner] : [];
}

/** Counts the values in an event. */
function sizeOf(value: unknown): number {
  return value && typeof value === 'object' ? Object.values(value).reduce((sum: number, part) => sum + sizeOf(part), 1) : 1;
}

/** Puts a write into a list that is in the order of time. Most writes come in that order. */
function insert<T extends Timed>(list: T[], write: T): void {
  let place = list.length;
  while (place > 0 && isAfter(list[place - 1]!, write) > 0) place--;
  list.splice(place, 0, write);
}

/** Of writes that several requests made at the same moment, the first read after them tells which was the last. `before`: the one before this read. */
function settle({ writes, sight }: Place, before: Sight | null = null): void {
  const newest = writes.at(-1);
  if (!newest || !sight || sight.saw < newest.at || (before && before.saw >= newest.at) || newest.stored === undefined || newest.stored === sight.stored) return;
  const close = writes.filter(({ at, requestId }) => at > newest.at - MOMENT && requestId !== newest.requestId);
  const real = close.filter(({ stored }) => stored === sight.stored).at(-1);
  if (!real) return;
  const { at, requestId } = real;                            // the writes of a transaction have one time and stay together
  for (const write of close.filter((one) => one.at === at && one.requestId === requestId)) {
    writes.push(...writes.splice(writes.indexOf(write), 1));
    write.at = newest.at + 0.001;
  }
  sight.saw = Math.max(sight.saw, newest.at + 0.001);        // it is decided
}

/** What the models call the columns. */
function learnNames({ catalog, models, names }: Database): void {
  if (!catalog || !models) return;
  for (const { schema, table, fields } of Object.values(models)) {
    const found = tablesOf(catalog).find({ schema, table });
    if (found) for (const { name, column, kind } of fields) if (kind !== 'object') names.set(columnIdOf({ ...found.name, column }), name);
  }
}

/** A request knows what it wrote, also when no query gave it back. */
function ownValues(writes: CellWrite[], reads: CellRead[], { names }: Database): CellRead[] {
  const nameOf = (cell: Cell, column: string): string => names.get(columnIdOf({ ...cell, column })) ?? nameIn({ ...cell, column });
  const back = new Set(reads.map(({ cell }) => rowIdOf(cell) + cell.column));
  return writes.flatMap(({ requestId, site, ranAt: at, cell, value, stored }) => value === undefined || stored === undefined || back.has(rowIdOf(cell) + cell.column) ? [] : [{
    requestId, site, at, cell, value, stored, fromWrite: true, codeName: nameOf(cell, cell.column),
    keyNames: Object.fromEntries(Object.keys(cell.key ?? {}).map((column) => [column, nameOf(cell, column)])),
  }]);
}
