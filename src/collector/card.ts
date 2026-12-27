import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { Cell, CellRead, CellWrite, Failure, RowKey, Scalar, Seen, Site, TableName, TableWrite } from '../shared/protocol.js';
import { onlyReads } from '../shared/rules.js';
import { actionLine, actionPrompt, cardPrompt, fileOfRequest, HIDDEN, newestQuery, oneLine, rowsOf } from '../shared/sentences.js';
import type { Lang } from '../shared/text.js';
import { isSecret, sameValue, type Shown } from '../shared/value.js';
import { cellId, diagnoseAction, diagnoseValue, hasFailed, holds, isHeldBack, isLater, isSameMoment, mayHaveSaved, pageOf, type Diagnosis } from './diagnose.js';
import type { Source } from './match.js';
import type { Collector } from './server.js';
import type { History, Now, RequestInfo } from './store.js';

export interface Card { source: Source; page: string; label: string | null; read: CellRead | null; writes: CellWrite[]; later: CellWrite[];   // writes: the one that wrote the value on screen and older ones; later: newer ones
  readAt: Site[];                                                                                              // every line with which the request of `read` got this value, in order: nobody can tell which of them the page shows
  requests: Record<string, RequestInfo>;                                                                       // with what the texts need: of the table writes only some with 0 rows, of the queries only the newest line
  before: CellRead | null;                                                                                     // the value before the one on screen, if somebody had read it and the older write in `writes` does not tell it
  readRows: CellRead[]; now: Now | null; unseen: 'no' | 'maybe' | 'yes'; suspect: TableWrite | null;
  diagnoses: Diagnosis[]; forgotWrites: boolean; changedFiles: string[]; prompt: string;   // readRows: rows that were read, when no source could be picked; at most 20; changedFiles: as `fileOfRequest` names them
  truncated: boolean; incomplete: boolean;                                                                     // of the page's requests, as in `RequestInfo`, when no source could be picked
  older: boolean;                                                                                              // nothing was found, and the page was opened before the tool was started
  hasGaps: boolean;                                                                                            // a cause was left out because the history lacks something
  noQuery: boolean; unwatched: boolean;                                                                        // nothing was found, and: the app has not used a database yet; the data comes from a server that runs without the tool
  text: string; writerSeen: boolean }                                                                          // text: the value on screen; writerSeen false: nobody saw who wrote it, `writes` holds only older ones
export interface ActionCard { line: string; request: RequestInfo; diagnosis: Diagnosis | null; prompt: string; changedFiles: string[];     // the last action, in the corner
  others: RequestInfo[]; more: number;                                                                         // what the same click sent besides `request`, those that failed or wrote first; more: how many are left out
  noQuery: boolean; hasGaps: boolean }                                                                         // the app has not used a database yet; no diagnosis was made because the history lacks something

export type Sources = Pick<Collector, 'store' | 'readNow' | 'root'>;
export interface Question { requestIds: string[]; incomplete: boolean; late: boolean; older: boolean; shown: Shown; label: string | null; page: string; lang: Lang }

const MOST_WRITES = 10, MOST_LATER = 5, MOST_ROWS = 20;
const MOST_REQUESTS = 6, IN_CORNER = 3;                      // of one click
const SHORT = 3, LONG = 8;                                   // letters of a secret: shorter ones are also ordinary numbers; no other text has longer ones by chance
const CUT = 40;                                              // letters after which the page cuts a label

const withoutQuery = (address: string): string => address.replace(/^https?:\/\/[^/?#]*/i, '').replace(/[?#].*$/s, '') || '/';

// ---- Values that must not be shown

const lastLine = (text: string): string => text.trimEnd().split('\n').at(-1)!;

/** Prisma prints the call with all its values and says what is wrong in the last line. */
function reasonIn({ code, message }: Failure): string {
  const text = message.replace(/\x1b\[[\d;]*m/g, '');
  return /^P\d{4}$/.test(code ?? '') || /^\s*Invalid `[^`]*` invocation/.test(text) ? lastLine(text) : text;
}
/** What Postgres quotes behind a colon was typed: `invalid input syntax for type uuid: "…"`. The name of a constraint stands without one. */
const typedIn = ({ message }: Failure): string => /: "([^]*)"/.exec(message)?.[1] ?? '';

/** Of the same again and again only the first and the last: the texts name one of these. */
function ends<T>(all: T[], what: (one: T) => unknown[]): T[] {
  const names = all.map((one) => JSON.stringify(what(one)));
  return all.filter((_, i) => names.indexOf(names[i]!) === i || names.lastIndexOf(names[i]!) === i);
}

const tableOf = ({ db, schema, table }: TableName): string => JSON.stringify([db, schema, table]);
/** Without a key all rows of one query count as one. */
const rowOf = ({ cell, requestId, at }: CellRead): string => tableOf(cell) + JSON.stringify(cell.key ? Object.entries(cell.key).sort() : [requestId, at]);

/** Of a table like settings(key, value): these columns hold the name of the value beside them. `api_key` holds a key. */
const SETTING = /^(?:(?:setting|config|option|ayar)_?)?(?:key|anahtar)$/i;
const NAMES = new Set(['key', 'name', 'anahtar', 'ad', 'isim']), VALUES = new Set(['value', 'val', 'content', 'data', 'setting', 'deger', 'değer']);
const lastWord = (column: string): string => column.replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1_$2').toLowerCase().split('_').at(-1)!;
const isValueColumn = (column: string): boolean => VALUES.has(lastWord(column));
const isWords = (name: Scalar): boolean => typeof name === 'string' && name.length <= 80 && /^\p{L}+\d?(?:[\s_.:/-]\p{L}+\d?)*$/u.test(name);      // sk_live_51Hq8ZbXyz is no name
/** In a table with a name like this a column called `key` holds keys, whatever they look like. */
const OF_KEYS = /invit(?:e|ation)|licen[cs]e|coupon|voucher|credential|session|token|secret|webhook|share|link|gift|meeting|join|room|davet|lisans|kupon/i;
/** Up to three ordinary words, like "checkout" or "orders:read". A key can be made of letters alone, but then it is longer. */
const PLAIN = /^\p{Ll}{1,15}(?:[_.:/-]\p{Ll}{1,15}){0,2}$/u;
/** Whether a value in columns that are called like a secret only names something: the setting whose value stands beside it, or else a feature, a page or a right. */
const isName = (columns: string[], value: Scalar, besideValue: boolean): boolean => typeof value === 'string'
  && (besideValue ? columns.every((column) => SETTING.test(column)) && isWords(value) : columns.every((column) => /^(?:key|anahtar)$/i.test(column)) && PLAIN.test(value) && !isSecret(value));
/** `session_id: 12` and `key: 3` are the number of a row, which stands in many texts by chance. A PIN is in a column of another name. */
const isRowNumber = (column: string, value: Scalar): boolean => /(?:key|id|anahtar)$/i.test(column) && /^\d{1,3}$/.test(String(value));
/** Without a value beside it only a name as code writes it counts: "Sea salt" is a product. */
const namesSecret = (name: Scalar, besideValue: boolean): boolean =>
  typeof name === 'string' && name.length <= 80 && isSecret(name) && (besideValue || /^\S*(?:[\p{L}\d][_.:-]\p{L}|\p{Ll}\p{Lu})\S*$/u.test(name));

const decoded = (part: string): string => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};
/** What Stripe, OpenAI, GitHub, GitLab, Slack, AWS and Google begin their keys with, and a JWT. "sk-learn" has no digit. Right behind a word, as in "Copysk-live-…", only what no name in code looks like. */
const KEY = new RegExp([/(?<![\p{L}\p{N}])(?:[rs]k[_-](?:(?:live|test|proj|ant)[_-]|(?=[\w-]*\d))|gh[opsur]_|github_pat_|glpat-|xox[a-z]-|whsec_|AKIA(?=[\dA-Z]{12})|AIza|eyJ)[\w.-]{8}/u,
  /(?:[rs]k[_-](?:live|test|proj|ant)[_-]|gh[opsur]_|github_pat_|glpat-|xox[a-z]-|whsec_|AKIA|AIza)(?=[\w-]*\d)[\w.-]{8}|eyJ(?:hbGci|0eXAi|raWQi)/u].map(({ source }) => source).join('|'), 'u');
const KEYS = new RegExp(`(?:${KEY.source})[\\w.-]*`, 'gu');
const PASSWORD_IN_ADDRESS = /(?<=:\/\/[^\s:/@]*:)[^\s/@]+(?=@)/g;
const isKey = (value: Scalar): boolean => typeof value === 'string' && KEY.test(value);
/** Letters and digits in turns, as in a token. In the name of a page they stand in words of their own. */
const isRandom = (part: string, turns = 3, length = 16): boolean => part.length >= length && (part.match(/[a-z](?=\d)|\d(?=[a-z])/gi) ?? []).length >= turns;
/** How the page shortens the words beside a value. */
const asLabel = (text: string): string => text.replace(/\s+/g, ' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N})?!.%]+$/gu, '');

const WORD = '[\\p{L}\\p{N}_-]';
const literally = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
/** Only its letters and digits: what is not in here is not in the text, however it is written. */
const lettersOf = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** A secret as it is written in one kind of text. `core`: without the marks at its ends, which the page leaves out. */
class Form {
  readonly letters: string;
  private readonly core: string;
  private readonly hasDigit: boolean;

  constructor(private readonly text: string) {
    this.letters = lettersOf(text);
    this.core = /^[^\p{L}\p{N}]*(.*?)[^\p{L}\p{N}]*$/su.exec(text)![1]!;
    this.hasDigit = /\d/.test(text);
  }

  /** Finds it with other white space, and one with digits also in capitals and in groups, like the number of a card. `alone`: only as a word of its own. Otherwise the whole word goes: the rest of it would tell the secret. */
  private finder(alone: boolean): RegExp {
    const inGroups = this.hasDigit && this.letters.length >= LONG && /^[\p{L}\p{N}\s-]+$/u.test(this.core);
    const pattern = (text: string): string => text.split(/\s+/).map(literally).join('\\s+');
    const [before = '', after = ''] = this.core.length < SHORT ? [] : this.text.split(this.core).map((marks) => (marks ? `(?:${pattern(marks)})?` : ''));
    const found = inGroups ? [...this.core.replace(/[\s-]/g, '')].join('[\\s-]?') : before + pattern(this.core.length < SHORT ? this.text : this.core) + after;
    return new RegExp(alone ? `(?<!${WORD})${found}(?!${WORD})` : `(?<!${WORD})${WORD}*${found}${WORD}*`, this.hasDigit ? 'giu' : 'gu');
  }

  /** `isCell`: the text is a value that the database gave for another column, so a short secret in it is an accident. */
  hideIn(text: string, isCell: boolean): string {
    const { length } = this.letters;
    return isCell && length < SHORT ? text : text.replace(this.finder(length < (isCell ? LONG : SHORT)), HIDDEN);
  }

  /** How many letters of its beginning stand at the end of this text. */
  startAtEnd(text: string): number {
    const [secret, shown] = this.hasDigit ? [this.core.toLowerCase(), text.toLowerCase()] : [this.core, text];
    let length = Math.min(secret.length, shown.length);
    while (length > 0 && !(shown.endsWith(secret.slice(0, length)) && (length >= SHORT || !new RegExp(`${WORD}$`, 'u').test(shown.slice(0, -length))))) length--;
    return length;
  }
}

/** A secret, also as JSON and as an address write it. */
function formsOf(secret: string): Form[] {
  const all = [secret, JSON.stringify(secret).slice(1, -1)];
  try {
    all.push(encodeURIComponent(secret));
  } catch {}                                                 // half of a letter
  return [...new Set(all)].map((text) => new Form(text));
}

/** What the tool, the code or the database calls something. These are no values, whatever a password is called. */
const NAMES_OF = new Set(['id', 'run', 'tab', 'requestId', 'clickId', 'method', 'kind', 'how', 'unseen', 'reason', 'code', 'db', 'schema', 'table', 'column', 'columns', 'codeName', 'keyNames', 'changedFiles']);

/** A place in the code. The columns of a key may have these names too, but a key holds nothing but texts. */
const isSite = (part: object): part is Site => 'file' in part && 'line' in part && typeof part.line === 'number';

/** What the card is made of, besides the reads: `like` is a read of the cell that `writes` and `now` belong to. */
interface Met { like?: CellRead | null; writes?: CellWrite[]; now?: Now | null; tableWrites?: TableWrite[]; addresses: string[]; texts: (string | null)[]; evidence?: Shown['evidence'] }

/** Knows from the start which secrets the page and the requests on the card have met. Takes them out of everything that goes to the page or into the text for the AI: `everywhere` leads every string through `hide`. */
class Mask {
  private readonly secrets = new Set<string>();
  private readonly forms: Form[];                            // of the secrets, the longest first: one may be the start of another
  private readonly wasRead: (part: string) => boolean;       // a value that begins like this, as an ordinary one
  private readonly settings = new Set<string>();             // tables with a value beside a name
  private readonly secretRows = new Set<string>();           // rows whose name is the name of a secret
  private readonly secretColumns = new Map<string, boolean>();
  private readonly tablesOfKeys = new Map<string, boolean>();
  private readonly hasReadKeys: boolean;

  constructor(reads: CellRead[], { like = null, writes = [], now = null, tableWrites = [], addresses, texts, evidence = [] }: Met) {
    this.hasReadKeys = reads.some(({ cell }) => this.holdsKeys(cell)) || tableWrites.some(({ table }) => table && this.holdsKeys(table));
    for (const { cell } of reads) if (isValueColumn(cell.column) || Object.keys(cell.key ?? {}).some(isValueColumn)) this.settings.add(tableOf(cell));
    for (const read of reads) {
      const { cell, value } = read, besideValue = this.settings.has(tableOf(cell));
      if ([[cell.column, value] as const, ...Object.entries(cell.key ?? {})].some(([column, name]) => NAMES.has(lastWord(column)) && namesSecret(name, besideValue))) this.secretRows.add(rowOf(read));
    }
    if (like && evidence.some((object) => this.isBesideSecret(object))) this.secretRows.add(rowOf(like));

    // That a password is set is not shown, but "true" and 1 are no secrets elsewhere.
    const learn = (column: string, ...values: (Scalar | undefined)[]): void => values.forEach((value) => {
      if (value !== null && value !== undefined && !/^(?:|0|1|true|false)$/.test(String(value)) && !isRowNumber(column, value)) this.secrets.add(String(value));
    });
    const learnKey = (table: TableName, key: RowKey | null, names?: Record<string, string>): void =>
      Object.entries(key ?? {}).forEach(([column, value]) => { if (this.isSecretKey(table, column, value, names)) learn(column, value); });
    const learnIf = (isHidden: boolean, { column }: Cell, value: Scalar, stored?: string | null): void => { if (isHidden && typeof value !== 'boolean') learn(column, value, stored); };
    for (const read of reads) {
      learnKey(read.cell, read.cell.key, read.keyNames);
      learnIf(this.isHidden(read, read.value), read.cell, read.value, read.stored);
    }
    if (like) for (const { value, stored } of writes) if (value !== undefined) learnIf(this.isHidden(like, value), like.cell, value, stored);
    if (like && now && 'stored' in now && typeof like.value !== 'boolean') learnIf(this.isHiddenNow(like, now), like.cell, now.stored);
    for (const { table, key } of tableWrites) if (table) learnKey(table, key);
    // Only WHERE may have seen the token that opens a page. The id of a row looks the same, but was read. In a label it may be cut.
    this.wasRead = (part) => reads.some(({ cell, value }) => [value, ...Object.values(cell.key ?? {})].some((text) => typeof text === 'string' && text.startsWith(part)));
    for (const part of [...addresses.flatMap((address) => address.split('/')).map(decoded), ...texts.flatMap((text) => asLabel(text ?? '').split(' ')).map(asLabel)]) {
      if (isKey(part) || (isRandom(part) && !this.wasRead(part))) learn('', part);
    }
    // The code may have opened a key that the database keeps closed, or got it from another service.
    for (const { siblings } of evidence) for (const [name, value] of Object.entries(siblings)) {
      if (value !== null && typeof value !== 'boolean' && this.isNamedSecret(name, value, siblings) && !reads.some((read) => String(read.value) === String(value) && !this.isHidden(read, read.value))) learn(name, value);
    }
    this.forms = [...this.secrets].sort((a, b) => b.length - a.length).flatMap(formsOf);
  }

  private isSecretColumn(column: string): boolean {
    let secret = this.secretColumns.get(column);
    if (secret === undefined) this.secretColumns.set(column, secret = isSecret(column));
    return secret;
  }

  private holdsKeys({ table }: TableName): boolean {
    let holds = this.tablesOfKeys.get(table);
    if (holds === undefined) this.tablesOfKeys.set(table, holds = isSecret(table) || OF_KEYS.test(table.replace(/[ıİ]/g, 'i')));
    return holds;
  }

  /** `names`: what the database and the code call the column. The name of a setting stands in a column called `key`, and is no key itself. */
  private isSecretValue(table: TableName, names: string[], value: Scalar): boolean {
    return isKey(value) || (names.some((name) => this.isSecretColumn(name)) && (this.holdsKeys(table) || !isName(names, value, this.settings.has(tableOf(table)))));
  }

  /** The same for a field of an object on the page. Nobody knows its table: if the page read one of keys, this may be a row of it. */
  private isNamedSecret(name: string, value: Scalar, siblings: Record<string, Scalar>): boolean {
    return isSecret(name) && (this.hasReadKeys || !Object.keys(siblings).some(isValueColumn) || !isName([name], value, true));
  }

  private isSecretKey(table: TableName, column: string, value: string, names: Record<string, string> = {}): boolean {
    return this.isSecretValue(table, [column, names[column] ?? column], value);
  }

  /** Whether this value of the cell must not be shown. `like`: a read of the cell, which knows its name in the code too. */
  private isHidden(like: CellRead, value: Scalar): boolean {
    const { cell, codeName } = like;
    if (this.isSecretValue(cell, [cell.column, codeName], value)) return true;
    return typeof value === 'string' && !/^\d{4}-\d\d-\d\d/.test(value) && this.secretRows.size > 0 && !NAMES.has(lastWord(cell.column)) && this.secretRows.has(rowOf(like));
  }

  /** The database gives every value as text. What was read tells whether it is one. */
  private isHiddenNow(like: CellRead, { stored }: { stored: string | null }): boolean {
    return this.isHidden(like, like.value === null || typeof like.value === 'string' ? stored : like.value);
  }

  /** An object on the page that holds the value, and beside it the name of a secret. */
  private isBesideSecret({ key, siblings }: Shown['evidence'][number]): boolean {
    const besideValue = [key, ...Object.keys(siblings)].some(isValueColumn);
    return !NAMES.has(lastWord(key)) && Object.entries(siblings).some(([column, name]) => NAMES.has(lastWord(column)) && namesSecret(name, besideValue));
  }

  private key(table: TableName, key: RowKey | null, names?: Record<string, string>): RowKey | null {
    return key && Object.fromEntries(Object.entries(key).map(([column, value]) => [column, this.isSecretKey(table, column, value, names) ? HIDDEN : value]));
  }

  read(read: CellRead): CellRead {
    const cell = { ...read.cell, key: this.key(read.cell, read.cell.key, read.keyNames) };
    return this.isHidden(read, read.value) ? { ...read, cell, value: HIDDEN, stored: HIDDEN } : { ...read, cell };
  }

  write(write: CellWrite, like: CellRead): CellWrite {
    const cell = { ...write.cell, key: this.key(write.cell, write.cell.key, like.keyNames) };
    if (write.value === undefined || !this.isHidden(like, write.value)) return { ...write, cell };
    return { ...write, cell, value: HIDDEN, stored: write.stored === undefined ? undefined : HIDDEN };
  }

  now(now: Now | null, like: CellRead | null): Now | null {
    return now && 'stored' in now && like && this.isHiddenNow(like, now) ? { stored: HIDDEN } : now;
  }

  tableWrite(write: TableWrite): TableWrite {
    return write.table ? { ...write, key: this.key(write.table, write.key) } : write;
  }

  /** Without what no text needs: an import has thousands of queries, and of the writes that changed something their number is enough. */
  request(request: RequestInfo): RequestInfo {
    const unchanged = request.tableWrites.filter(({ rows }) => rows === 0);
    return { ...request, path: withoutQuery(request.path), label: request.clickId === null ? null : request.label,
      queries: request.queries.filter((site) => site !== null).slice(-1), tableWrites: ends(unchanged, ({ site, zeroIsFine }) => [site, zeroIsFine]).map((write) => this.tableWrite(write)),
      errors: ends(request.errors, ({ site, code, write }) => [site, code, write]).map((error) => ({ ...error, message: oneLine(this.hide(reasonIn(error))) })) };
  }

  source(source: Source): Source {
    if ('read' in source) return { ...source, read: this.read(source.read) };
    return 'reads' in source ? { ...source, reads: source.reads.map((read) => this.read(read)) } : source;
  }

  diagnosis(diagnosis: Diagnosis, like: CellRead | null): Diagnosis {
    if (diagnosis.kind === 'not-saved') return { ...diagnosis, request: this.request(diagnosis.request) };
    if (diagnosis.kind === 'stale') return { ...diagnosis, now: this.now(diagnosis.now, like), writer: diagnosis.writer && this.write(diagnosis.writer, like!) };
    return { ...diagnosis, winner: this.write(diagnosis.winner, like!), readBefore: this.read(diagnosis.readBefore), overwritten: this.write(diagnosis.overwritten, like!) };
  }

  /** The value on screen, before it is cut. Without a single source it is a secret if it has the name or the value of one. */
  text({ text, locales, evidence }: Shown, source: Source): string {
    if ('read' in source) return this.isHidden(source.read, source.read.value) ? HIDDEN : this.hide(text, true);
    const isSecretItself = isKey(text) || evidence.some((object) => this.isNamedSecret(object.key, text, object.siblings) || this.isBesideSecret(object)) || ('key' in source && isSecret(source.key))
      || [...this.secrets].some((secret) => sameValue(text, secret, locales));
    return isSecretItself ? HIDDEN : this.hide(text);
  }

  /** The one place that takes secrets out of a text. Before anything cuts it: nobody recognizes half of a secret. */
  private hide(text: string, isCell = false, forms = this.forms): string {
    const letters = lettersOf(text);
    return forms.reduce((left, form) => (letters.includes(form.letters) ? form.hideIn(left, isCell) : left), text.replace(KEYS, HIDDEN).replace(PASSWORD_IN_ADDRESS, HIDDEN));
  }

  /** Every part of an address by itself: it may be written as %2B. */
  private address(address: string): string {
    return address.split('/').map((part) => (this.hide(decoded(part)) === decoded(part) ? part : HIDDEN)).join('/');
  }

  /** The page cuts a label, maybe in the middle of a secret. */
  private label(label: string): string {
    const text = this.hide(label), end = text.replace(/[^\p{L}\p{N}]+$/u, ''), isCut = label.length >= CUT - 1;         // a space at the cut is gone
    const known = Math.max(0, ...this.forms.map((form) => form.startAtEnd(end))), last = /\S*$/.exec(end)![0];
    const hidden = known >= (isCut ? 1 : LONG) ? known : isCut && isRandom(last, 1, LONG) && !this.wasRead(last) ? last.length : 0;
    return hidden ? end.slice(0, -hidden).replace(new RegExp(`${WORD}+$`, 'u'), '') + HIDDEN : text;
  }

  /** Leads every string through `hide`. A file keeps its name, whatever that is. */
  everywhere<T>(value: T): T {
    const letters = lettersOf(JSON.stringify(value).replace(/\\(?:u....|.)/g, ' ')), forms = this.forms.filter((form) => letters.includes(form.letters));
    const walk = (part: unknown, name: string, inKey: boolean): unknown => {
      const isCell = inKey || name === 'value' || name === 'stored' || name === 'text';
      if (typeof part === 'string') return name === 'label' && !inKey ? this.label(part) : (name === 'path' || name === 'page') && !inKey ? this.address(part) : this.hide(part, isCell, forms);
      if (typeof part === 'number') return name === 'value' && this.hide(String(part), true, forms) !== String(part) ? HIDDEN : part;
      if (Array.isArray(part)) return part.map((one) => walk(one, name, inKey));
      if (!part || typeof part !== 'object' || (!inKey && isSite(part))) return part;
      return Object.fromEntries(Object.entries(part).map(([field, inner]) => [field, NAMES_OF.has(field) && !inKey ? inner : walk(inner, field, inKey || field === 'key')]));
    };
    return walk(value, '', false) as T;
  }
}

/** The files that were saved again after a request ran them. A file that cannot be found says nothing. */
async function findChanged(seen: Pick<Seen, 'requestId' | 'site' | 'at'>[], sources: Sources): Promise<string[]> {
  const files = new Map<string, { requestId: string | null; file: string; at: number }>();
  for (const { requestId, site, at } of seen) {
    const name = site && fileOfRequest(requestId, site.file);
    if (name) files.set(name, { requestId, file: site.file, at: Math.min(at, files.get(name)?.at ?? at) });
  }
  const changed = await Promise.all([...files].map(async ([name, { requestId, file, at }]) => {
    const run = requestId === null ? undefined : sources.store.request(requestId)?.run;
    const folder = run === undefined ? null : sources.root(run);
    const found = folder === null ? null : await stat(path.resolve(folder, file)).catch(() => null);
    return found && found.mtimeMs > at ? [name] : [];
  }));
  return changed.flat();
}

// ---- The card of a value

/** Whether this write may have touched the cell, although its row or what it wrote is not known. */
const mayTouch = ({ key, columns }: TableWrite, cell: Cell): boolean => (columns === null || columns.includes(cell.column))
  && (key === null || Object.entries(cell.key!).every(([column, value]) => key[column] === value));
/** The request that read the value may have written it before: its COMMIT gives the write a later time. */
const isBefore = ({ at, requestId }: TableWrite, read: CellRead): boolean => at < read.at || (requestId !== null && requestId === read.requestId);

/** Whether the history explains the current value. If not, the change came after the newest thing known that differs from it. `first`: who saw the row first. */
function explain(now: Now | null, read: CellRead, last: CellWrite | undefined, tableWrites: TableWrite[], first: ReturnType<History['firstSeen']>): Pick<Card, 'unseen' | 'suspect'> {
  if (now === null || 'error' in now) return { unseen: 'no', suspect: null };
  const gone = 'gone' in now, asRead = !gone && (now.stored === read.stored || isSameMoment(now.stored, read)), readLast = !last || !isLater(last, read);
  const since = readLast && !asRead ? read.at : last?.at ?? -Infinity;
  // An INSERT changes no row, but it may have made this one if nobody had seen it before. A DELETE changes none either, and an UPDATE takes none away.
  // Its own request sees the new row at once, the others from the COMMIT on.
  const isNew = ({ at, ranAt = at, requestId }: TableWrite): boolean => !first || first.at >= (requestId !== null && requestId === first.requestId ? ranAt : at);
  const mayExplain = (write: TableWrite): boolean => (write.how === 'insert' ? !last && asRead && isNew(write) : gone ? write.columns === null : write.how !== 'delete');
  const suspect = tableWrites.find((write) => write.at > since && (!readLast || !asRead || isBefore(write, read)) && mayExplain(write)) ?? null;

  // An atomic write explains any value, but not that it is another one than the page read after it.
  const isResult = last && (last.how === 'deleted') === gone && (gone || (last.stored === undefined ? !suspect && (asRead || !readLast) : holds(last.stored, now.stored)));
  if (isResult) return { unseen: 'no', suspect: null };
  if (suspect) return { unseen: 'maybe', suspect };
  return { unseen: !last && asRead ? 'no' : 'yes', suspect: null };
}

/** A new row leaves the others as they are, and an update does not find the row that is gone. */
const mayChange = ({ how }: TableWrite): boolean => how !== 'insert' && how !== 'delete';

/** Whether this write left the value that was read. */
function isWriter(write: CellWrite | undefined, read: CellRead, tableWrites: TableWrite[]): boolean {
  if (!write || write.how === 'deleted') return false;
  if (write.stored !== undefined) return holds(write.stored, read.stored) || isSameMoment(write.stored, read);
  return !tableWrites.some((other) => other.at > write.at && isBefore(other, read) && mayChange(other));
}

/** The newest read of another value before the one on screen, by any request. Null if the older write tells what was there, or if nobody knows what the writer found. */
function valueBefore(reads: CellRead[], read: CellRead, writer: CellWrite | undefined, older: CellWrite | undefined, tableWrites: TableWrite[]): CellRead | null {
  const isEarlier = (one: CellRead): boolean => (writer ? isLater(writer, one) : one.at < read.at);
  const before = reads.filter((one) => one.requestId !== null && isEarlier(one)).sort((a, b) => b.at - a.at)
    .find(({ stored }) => stored !== read.stored && !isSameMoment(stored, read));
  if (!before || (writer && tableWrites.some((other) => other.at > before.at && other.at <= writer.at && mayChange(other)))) return null;
  const isTold = older && (isLater(older, before) || holds(older.stored, before.stored));
  return isTold ? null : before;
}

/** Whether the data comes from a server that runs without the tool: the answers that hold the value do, or nothing the page asked for led to the database. */
function isFromUnwatched(requests: RequestInfo[], evidence: Shown['evidence']): boolean {
  const named = requests.filter(({ id }) => evidence.some(({ requestId }) => requestId === id));
  return (named.length ? named : requests).every(({ queries }) => !queries.length)
    && (named.length ? named.every(({ unwatched }) => unwatched) : requests.some(({ unwatched }) => unwatched));
}

/** Every line with which its request read this value from the cell, in order. */
function linesOf(read: CellRead, store: History): Site[] {
  const again = read.requestId === null ? [] : store.reads([read.requestId])
    .filter((other) => other.requestId === read.requestId && !other.fromWrite && other.stored === read.stored && cellId(other.cell) === cellId(read.cell));
  const lines = [read, ...again].sort((a, b) => a.at - b.at).flatMap(({ site }) => site ?? []);
  return lines.filter(({ file, line }, i) => lines.findIndex((one) => one.file === file && one.line === line) === i);
}

function requestsOf(card: Pick<Card, 'source' | 'read' | 'before' | 'writes' | 'later' | 'readRows' | 'suspect' | 'diagnoses'>, store: History): RequestInfo[] {
  const { source } = card;
  const seen: (Pick<Seen, 'requestId'> | null)[] = [card.read, card.before, card.suspect, ...card.writes, ...card.later, ...card.readRows,
    ...('read' in source ? [source.read] : 'reads' in source ? source.reads : 'requestId' in source ? [source] : []),
    ...card.diagnoses.flatMap((diagnosis) => (diagnosis.kind === 'lost-update' ? [diagnosis.readBefore, diagnosis.winner, diagnosis.overwritten] : []))];
  return [...new Set(seen.map((one) => one?.requestId))].flatMap((id) => (id ? store.request(id) ?? [] : []));
}

export async function cardFor(sources: Sources, source: Source, { requestIds, incomplete, late, older, shown, label, page, lang }: Question): Promise<Card> {
  const { store } = sources, isOpen = !('read' in source) && !older;
  const facts = { source, read: null as CellRead | null, readAt: [] as Site[], before: null as CellRead | null, writes: [] as CellWrite[], later: [] as CellWrite[], readRows: [] as CellRead[],
    now: null as Now | null, unseen: 'no' as Card['unseen'], suspect: null as TableWrite | null, diagnoses: [] as Diagnosis[], writerSeen: false,
    truncated: isOpen && (incomplete || requestIds.some((id) => store.request(id)?.truncated)), incomplete: isOpen && incomplete, forgotWrites: store.forgotWrites,
    older: source.kind === 'missing' && older, hasGaps: false,
    noQuery: source.kind === 'missing' && !store.queried(requestIds, sources.root),
    unwatched: source.kind === 'missing' && isFromUnwatched(requestIds.flatMap((id) => store.request(id) ?? []), shown.evidence) };

  if ('read' in source) {
    const { read } = source;
    if (!read.fromWrite) Object.assign(facts, { read, readAt: linesOf(read, store) });
    if (read.cell.key) {
      facts.now = await sources.readNow(read.cell).catch((error: unknown) => ({ error: String(error) }));
      const writes = store.writes(read.cell);                    // only now: a write may have arrived while the database was asked
      const older = writes.filter((write) => !isLater(write, read)), tableWrites = store.tableWrites(read.cell).filter((write) => mayTouch(write, read.cell));
      facts.writes = older.slice(0, MOST_WRITES);
      facts.later = writes.filter((write) => isLater(write, read)).slice(0, MOST_LATER);
      facts.writerSeen = isWriter(older[0], read, tableWrites);
      if (!store.forgotWrites) facts.before = valueBefore(store.readsOf(read.cell), read, facts.writerSeen ? older[0] : undefined, older[facts.writerSeen ? 1 : 0], tableWrites);
      const asked = [pageOf(store, requestIds, late), shown, source, facts.now] as const;
      facts.diagnoses = diagnoseValue(...asked);
      facts.hasGaps = isHeldBack(...asked);
      Object.assign(facts, explain(facts.now, read, writes[0], tableWrites, store.firstSeen(read.cell)));
    }
  } else {
    const newest = store.reads(source.kind === 'computed' ? [source.requestId] : requestIds).sort((a, b) => b.at - a.at);
    facts.readRows = 'reads' in source ? source.reads : rowsOf(newest).slice(0, MOST_ROWS).flat();
  }

  const like = 'read' in source ? source.read : null;
  const { suspect } = facts, writes = [...facts.writes, ...facts.later];
  const requests = requestsOf(facts, store);
  const counted = 'requestId' in source ? store.request(source.requestId) : undefined;
  const changedFiles = await findChanged([...writes, ...facts.readRows, ...facts.readAt.map((site) => ({ ...facts.read!, site })), ...(facts.before ? [facts.before] : []), ...(suspect ? [suspect] : []),
    ...facts.diagnoses.flatMap((diagnosis) => (diagnosis.kind === 'lost-update' ? [diagnosis.readBefore] : [])),
    ...(counted ? [newestQuery(counted)] : [])], sources);

  // A lost write names writes that may be too old for the list.
  const lost = facts.diagnoses.flatMap((diagnosis) => (diagnosis.kind === 'lost-update' ? [diagnosis.winner, diagnosis.overwritten] : []));
  const reads = [...store.reads([...requestIds, ...requests.map(({ id }) => id)]), ...('read' in source ? [source.read] : 'reads' in source ? source.reads : [])];
  const mask = new Mask(reads, { like, writes: [...writes, ...lost], now: facts.now, tableWrites: [...requests.flatMap(({ tableWrites }) => tableWrites), ...(suspect ? [suspect] : [])],
    addresses: [withoutQuery(page), ...requests.map(({ path }) => withoutQuery(path))], texts: [label, ...requests.flatMap((request) => [request.label, ...request.errors.map(typedIn)])], evidence: shown.evidence });
  const card: Card = { ...facts, page: withoutQuery(page), label, source: mask.source(source), read: facts.read && mask.read(facts.read), before: facts.before && mask.read(facts.before), now: mask.now(facts.now, like),
    writes: facts.writes.map((write) => mask.write(write, like!)), later: facts.later.map((write) => mask.write(write, like!)),
    readRows: facts.readRows.map((read) => mask.read(read)), suspect: suspect && mask.tableWrite(suspect),
    diagnoses: facts.diagnoses.map((diagnosis) => mask.diagnosis(diagnosis, like)), requests: Object.fromEntries(requests.map((request) => [request.id, mask.request(request)])),
    changedFiles, text: oneLine(mask.text(shown, source)), prompt: '' };
  const safe = mask.everywhere(card);
  return { ...safe, prompt: cardPrompt(safe, lang) };
}

// ---- The card of the last action

/** `first`, then what failed, then what wrote, then what has no answer yet, all in the order they were sent, then the others, the newest first. `told`: how many come before those. */
function inTurn(sent: RequestInfo[], first: RequestInfo | undefined): { all: RequestInfo[]; told: number } {
  const turnOf = (request: RequestInfo): number => (request === first ? 0 : hasFailed(request) ? 1 : request.writes > 0 ? 2 : request.status === null ? 3 : 4);
  const all = [...sent].sort((a, b) => turnOf(a) - turnOf(b) || (turnOf(a) === 4 ? b.at - a.at : a.at - b.at));
  return { all, told: Math.max(1, all.filter((request) => turnOf(request) < 4).length) };
}

/** `sameClick` and `later` as in `diagnoseAction`, `requestIds`: what the page has asked for. */
export async function actionCardFor(sources: Sources, sameClick: RequestInfo[], later: RequestInfo[], requestIds: string[], page: string, lang: Lang): Promise<ActionCard | null> {
  const sent = sameClick.filter(({ method }) => !onlyReads(method)).sort((a, b) => a.at - b.at);
  const noQuery = !sources.store.queried([...requestIds, ...sameClick.map(({ id }) => id)], sources.root);
  const found = noQuery ? null : diagnoseAction(sent, later);                   // nobody saw what became of it
  const { all, told } = inTurn(sent, found?.request), shown = all.slice(0, MOST_REQUESTS);
  if (!shown.length) return null;
  const mask = new Mask(sources.store.reads([...requestIds, ...sameClick.map(({ id }) => id)]), { tableWrites: all.flatMap(({ tableWrites }) => tableWrites),
    addresses: [withoutQuery(page), ...all.map(({ path }) => withoutQuery(path))], texts: all.flatMap(({ label, errors }) => [label, ...errors.map(typedIn)]) });
  const [request, ...others] = shown.map((one) => mask.request(one)) as [RequestInfo, ...RequestInfo[]];
  const changedFiles = await findChanged(shown.flatMap(({ id, at, rolledBack, errors, tableWrites, wrote }) =>
    [rolledBack, ...[...errors, ...tableWrites, ...wrote].map(({ site }) => site)].map((site) => ({ requestId: id, site, at }))), sources);
  const { page: address, ...action } = mask.everywhere({ request, others, more: all.length - shown.length, diagnosis: found && { ...found, request }, changedFiles, noQuery,
    hasGaps: !found && sent.some(mayHaveSaved), page: withoutQuery(page) });
  const line = [action.request, ...action.others].slice(0, Math.min(told, IN_CORNER)).map((one, place) => actionLine(place ? { ...one, label: null } : one, lang, noQuery)).join('; ');
  return { ...action, line, prompt: actionPrompt(action, address, lang) };
}
