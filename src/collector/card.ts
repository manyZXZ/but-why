import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { InCode } from '../shared/code.js';
import { covers, lastName, listOf, namesOn, placeOf } from '../shared/docs.js';
import type { Cell, CellRead, CellWrite, Failure, RowKey, Scalar, Seen, Site, TableName, TableWrite, ValueForm } from '../shared/protocol.js';
import { onlyReads } from '../shared/rules.js';
import { actionLine, actionPrompt, cardPrompt, fileOfRequest, hasHistory, HIDDEN, newestQuery, oneLine, rowsOf } from '../shared/sentences.js';
import type { Lang } from '../shared/text.js';
import { isSecret, isSecretAt, isSecretPath, isShownRounded, pathWith, sameValue, Secrets, type Shown } from '../shared/value.js';
import { isSecretWord } from './cells.js';
import { cellId, diagnoseAction, diagnoseValue, hasFailed, isHeldBack, mayHaveSaved, pageOf, type Diagnosis } from './diagnose.js';
import type { Source } from './match.js';
import { isSame, Timeline } from './past.js';
import type { Collector } from './server.js';
import type { History, Now, RequestInfo } from './store.js';
import { inForm } from './stored.js';

export interface Card { source: Source; page: string; label: string | null; read: CellRead | null; writes: CellWrite[]; later: CellWrite[];   // writes: the one that wrote the value on screen and older ones; later: newer ones
  readAt: Site[];                                                                                              // every line with which the request of `read` got this value, in order: nobody can tell which of them the page shows
  requests: Record<string, RequestInfo>;                                                                       // with what the texts need: of the table writes only some with 0 rows, of the queries only the newest line
  readRows: CellRead[]; now: Now | null; unseen: 'no' | 'maybe' | 'yes'; suspect: TableWrite | null;
  diagnoses: Diagnosis[]; forgotWrites: boolean; changedFiles: string[]; prompt: string;   // readRows: rows that were read, when no source could be picked; at most 20; changedFiles: as `fileOfRequest` names them
  unreadWrites?: true;                                                                                         // as in `History`
  truncated: boolean; blind?: true; incomplete: boolean;                                                       // of the page's requests, as in `RequestInfo`, when no source could be picked
  older: boolean;                                                                                              // nothing was found, and the page was opened before the tool was started
  hasGaps: boolean;                                                                                            // no cause is named, because the history lacks something
  rounded?: true;                                                                                              // the screen shows the value that was read only rounded
  neverSaved?: true;                                                                                           // the value on screen was never saved, and nothing but `now` tells what the cell holds, as in `Past`
  noQuery: boolean; onlyPython?: true; unwatched: boolean;                                                                        // nothing was found, and: the app has not used a database yet; the data comes from a server that runs without the tool
  before: CellWrite | CellRead | null;                                                                         // what the cell held last before the value on screen, as in `Past`
  inCode: InCode | null;                                                                                       // where the value stands in the code, when it did not come from the database
  text: string; writerSeen: boolean }                                                                          // text: the value on screen; writerSeen false: nobody saw who wrote it, `writes` holds only older ones
export interface ActionCard { line: string; request: RequestInfo; diagnosis: Diagnosis | null; prompt: string; changedFiles: string[];     // the last action, in the corner
  others: RequestInfo[]; more: number;                                                                         // what the same click sent besides `request`, those that failed or wrote first; more: how many are left out
  noQuery: boolean; hasGaps: boolean }                                                                         // the app has not used a database yet; no diagnosis was made because the history lacks something

/** What a card is made from. Without a value now the database was not asked. */
export type Sources = Pick<Collector, 'store' | 'root' | 'isPython'> & { readNow(cell: Cell): Promise<Now | null> };
export interface Question { requestIds: string[]; incomplete: boolean; late: boolean; older: boolean; shown: Shown; label: string | null; page: string; lang: Lang; inCode?: InCode | null }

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
const rowOf = ({ cell, requestId, at }: CellRead): string => tableOf(cell) + JSON.stringify(cell.key ? Object.entries(cell.key).sort() : [requestId, at]) + (cell.dialect ? placeOf(cell.column) : '');
/** Where fields stand side by side: a table, or the documents and elements at the same place of a collection. */
const groupOf = (table: TableName & { column?: string }): string => tableOf(table) + (table.dialect ? namesOn(placeOf(table.column ?? '')).join('.') : '');

/** Of a table like settings(key, value): these columns hold the name of the value beside them. `api_key` holds a key. */
const SETTING = /^(?:(?:setting|config|option|ayar)_?)?(?:key|anahtar)$/i;
const NAMES = new Set(['key', 'name', 'anahtar', 'ad', 'isim']), VALUES = new Set(['value', 'val', 'content', 'data', 'setting', 'deger', 'değer']);
const lastWord = (column: string): string => lastName(column).replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1_$2').toLowerCase().split('_').at(-1)!;
export const isValueColumn = (column: string): boolean => VALUES.has(lastWord(column));
const isWords = (name: Scalar): boolean => typeof name === 'string' && name.length <= 80 && /^\p{L}+\d?(?:[\s_.:/-]\p{L}+\d?)*$/u.test(name);      // sk_live_51Hq8ZbXyz is no name
/** In a table with a name like this a column called `key` holds keys, whatever they look like. */
export const OF_KEYS = /invit(?:e|ation)|licen[cs]e|coupon|voucher|credential|session|token|secret|webhook|share|link|gift|meeting|join|room|davet|lisans|kupon/i;
/** Up to three ordinary words, like "checkout" or "orders:read". A key can be made of letters alone, but then it is longer. */
const PLAIN = /^\p{Ll}{1,15}(?:[_.:/-]\p{Ll}{1,15}){0,2}$/u;
/** Whether a value in columns that are called like a secret only names something: the setting whose value stands beside it, or else a feature, a page or a right. */
export const isName = (columns: string[], value: Scalar, besideValue: boolean): boolean => typeof value === 'string'
  && (besideValue ? columns.every((column) => SETTING.test(lastName(column))) && isWords(value) : columns.every((column) => /^(?:key|anahtar)$/i.test(lastName(column))) && PLAIN.test(value) && !isSecret(value));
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
/** The token of a bot and the address of a webhook, as Discord writes them. */
const OF_DISCORD = /(?<![\w-])[MNO][\w-]{22,27}\.[\w-]{6}\.[\w-]{27}|discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]{8}/u;
/** What Stripe, OpenAI, GitHub, GitLab, Slack, AWS and Google begin their keys with, and a JWT. "sk-learn" has no digit. Right behind a word, as in "Copysk-live-…", only what no name in code looks like. */
const KEY = new RegExp([/(?<![\p{L}\p{N}])(?:[rs]k[_-](?:(?:live|test|proj|ant)[_-]|(?=[\w-]*\d))|gh[opsur]_|github_pat_|glpat-|xox[a-z]-|whsec_|AKIA(?=[\dA-Z]{12})|AIza|eyJ)[\w.-]{8}/u,
  /(?:[rs]k[_-](?:live|test|proj|ant)[_-]|gh[opsur]_|github_pat_|glpat-|xox[a-z]-|whsec_|AKIA|AIza)(?=[\w-]*\d)[\w.-]{8}|eyJ(?:hbGci|0eXAi|raWQi)/u, OF_DISCORD].map(({ source }) => source).join('|'), 'u');
const KEYS = new RegExp(`(?:${KEY.source})[\\w.-]*`, 'gu');
/** Others with a beginning that a name in code may have too, so all of the form counts: npm, Hugging Face, SendGrid, Shopify, Slack, AWS, Google, DigitalOcean, PyPI, a bot of Telegram. Then hashes of passwords, and a private key, which may be cut. */
const FULL_KEY = new RegExp([/(?:npm|hf)_[A-Za-z\d]{30,}|SG\.[\w-]{16,}\.[\w-]{16,}|shp(?:at|ca|pa|ss)_[\dA-Fa-f]{32}|xapp-\d-[\w-]{8,}|(?<![\p{L}\p{N}])ASIA[\dA-Z]{16}|ya29\.[\w-]{10,}|GOCSPX-[\w-]{10,}|do[opr]_v1_[\da-f]{32,}|pypi-AgE[\w-]{16,}/u,
  /(?<!\d)\d{8,10}:[\w-]{35}(?![\w-])|hooks\.slack\.com\/(?:services|workflows|triggers)\/[\w/-]{8,}/u,
  /\$2[abxy]?\$\d\d\$[./\w]{20,}|\$(?:argon2\w*|scrypt|pbkdf2[\w-]*|[1567y])\$[\w./+=,$-]{16,}|pbkdf2_sha\d+\$\d+\$[^\s"']+/u,
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:[^]*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|[^]*)/u].map(({ source }) => source).join('|'), 'u');
const FULL_KEYS = new RegExp(FULL_KEY.source, 'gu');
const isKey = (value: Scalar): boolean => typeof value === 'string' && (KEY.test(value) || FULL_KEY.test(value));
/** `?password=…` in an address, `Password=…;` in the settings of a connection. */
const NAMED = /(?<![\p{L}\p{N}_.-])((?:--?)?([\p{L}_][\p{L}\p{N}_.-]*)=)("[^"]*"|'[^']*'|[^\s&;,"'<>()]+)/gu;
const OF_BEARER = /(?<=\bBearer\s+)(?=[\w.~+/-]*\d)[\w.~+/-]{8,}=*/gi;
const OF_DATABASE = /^(?:postgres(?:ql)?|mysqlx?|mariadb|mongodb(?:\+srv)?|rediss?|valkeys?|amqps?|smtps?|sqlserver|mssql)$/i;
/** The password in an address. It can hold a / and an @ that should have been written as %2F and %40, and then an error quotes the address. `localhost:3000/u/ada@x.y` has a port there. */
type Put = (part: string) => string;
const withoutPasswords = (text: string, put: Put): string => text.replace(/(?<![\w+.-])([\w+.-]*)(:\/\/[^\s:/]*:)(\S{1,300})(?=@)/g, (_, scheme: string, user: string, password: string) =>
  scheme + user + (/^\d{1,5}[/?#]/.test(password) && !OF_DATABASE.test(scheme) ? withoutPasswords(`${password}@`, put).slice(0, -1) : put(password)));
/** A text without what is a secret by its form. `put`: what stands there instead. */
export const withoutForms = (text: string, put: Put = () => HIDDEN): string =>
  withoutPasswords(text.replace(FULL_KEYS, (part) => put(part)), put).replace(KEYS, (part) => put(part)).replace(OF_BEARER, (part) => put(part));
/** And without what is one by the name right before it. */
const withoutKeys = (text: string): string => withoutForms(text)
  .replace(NAMED, (all, start: string, name: string) => (isSecretWord(name) ? start + HIDDEN : all));
/** Letters and digits in turns, as in a token. In the name of a page they stand in words of their own. */
const isRandom = (part: string, turns = 3, length = 16): boolean => part.length >= length && (part.match(/[a-z](?=\d)|\d(?=[a-z])/gi) ?? []).length >= turns;
/** How the page shortens the words beside a value. */
const asLabel = (text: string): string => text.replace(/\s+/g, ' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N})?!.%]+$/gu, '');

/** What a page counts, also with a currency. */
const SMALL_NUMBER = /^\p{Sc}?\s?[+-]?\d{1,3}(?:[.,]\d\d?)?\s?(?:\p{Sc}|%)?$/u;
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
    const sign = this.text.startsWith('\\') ? before : '';                       // of `\u015e`, which begins a secret in JSON
    const found = inGroups ? sign + [...this.core.replace(/[\s-]/g, '')].join('[\\s-]?') : before + pattern(this.core.length < SHORT ? this.text : this.core) + after;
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

const hex = (code: number, digits: number): string => code.toString(16).padStart(digits, '0');
/** As `repr` of Python writes a text or the bytes in it, without the quotes around it. */
function reprOf(text: string, unseen: RegExp): string {
  const isBoth = text.includes("'") && text.includes('"');
  return text.replace(unseen, (sign) => {
    const code = sign.codePointAt(0)!, known = { '\\': '\\\\', "'": isBoth ? "\\'" : "'", '\n': '\\n', '\r': '\\r', '\t': '\\t' }[sign];
    return known ?? (code < 0x100 ? `\\x${hex(code, 2)}` : code < 0x10000 ? `\\u${hex(code, 4)}` : `\\U${hex(code, 8)}`);
  });
}

/** A secret, also as JSON and as an address write it, and as Python does. */
function formsOf(secret: string): Form[] {
  const json = JSON.stringify(secret).slice(1, -1), all = [secret, json];
  // Most are made of letters and digits, and look the same there.
  if (/[^ -~]|["'\\]/.test(secret)) {
    for (const capital of [false, true]) all.push(json.replace(/[^ -~]/g, (sign) => `\\u${capital ? hex(sign.charCodeAt(0), 4).toUpperCase() : hex(sign.charCodeAt(0), 4)}`));
    all.push(reprOf(secret, /[\\']|(?! )[\p{C}\p{Z}]/gu), reprOf(Buffer.from(secret).toString('latin1'), /[\\']|[^ -~]/g));
  }
  // Bytes have come as their digits. A text in them is known too.
  if (/^(?:[\da-f]{2}){3,}$/.test(secret)) {
    const bytes = reprOf(Buffer.from(secret, 'hex').toString('latin1'), /[\\']|[^ -~]/g);
    if (bytes.includes('\\x')) all.push(bytes);
  }
  try {
    all.push(encodeURIComponent(secret));
  } catch {}                                                 // half of a letter
  return [...new Set(all)].map((text) => new Form(text));
}

/** What the tool, the code or the database calls something. These are no values, whatever a password is called. */
const NAMES_OF = new Set(['id', 'rule', 'run', 'tab', 'requestId', 'clickId', 'method', 'kind', 'how', 'unseen', 'reason', 'code', 'db', 'schema', 'table', 'column', 'columns', 'dialect', 'codeName', 'keyNames', 'changedFiles']);

/** A place in the code. The columns of a key may have these names too, but a key holds nothing but texts. */
const isSite = (part: object): part is Site => 'file' in part && 'line' in part && typeof part.line === 'number';

/** What the card is made of, besides the reads: `like` is a read of the cell that `writes` and `now` belong to. */
interface Met { secrets: string[]; moreSecrets: boolean; like?: CellRead | null; writes?: CellWrite[]; now?: Now | null; tableWrites?: TableWrite[]; addresses: string[]; texts: (string | null)[]; evidence?: Shown['evidence'] }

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
  private hasMore: boolean;                                  // secrets that the history does not know

  constructor(reads: CellRead[], { secrets, moreSecrets, like = null, writes = [], now = null, tableWrites = [], addresses, texts, evidence = [] }: Met) {
    this.hasMore = moreSecrets;
    this.hasReadKeys = reads.some(({ cell }) => this.holdsKeys(cell)) || tableWrites.some(({ table }) => table && this.holdsKeys(table));
    for (const { cell } of reads) if (isValueColumn(cell.column) || Object.keys(cell.key ?? {}).some(isValueColumn)) this.settings.add(groupOf(cell));
    for (const read of reads) {
      const { cell, value } = read, besideValue = this.settings.has(groupOf(cell));
      if ([[cell.column, value] as const, ...Object.entries(cell.key ?? {})].some(([column, name]) => NAMES.has(lastWord(column)) && namesSecret(name, besideValue))) this.secretRows.add(rowOf(read));
    }
    if (like && evidence.some((object) => this.isBesideSecret(object))) this.secretRows.add(rowOf(like));

    // That a password is set is not shown, but "true" and 1 are no secrets elsewhere.
    const learn = (column: string, ...values: (Scalar | undefined)[]): void => values.forEach((value) => {
      if (value !== null && value !== undefined && !/^(?:|0|1|true|false)$/.test(String(value)) && !isRowNumber(column, value)) this.secrets.add(String(value));
    });
    for (const secret of secrets) learn('', secret);
    const learnKey = (table: TableName, key: RowKey | null, names?: Record<string, string>): void =>
      Object.entries(key ?? {}).forEach(([column, value]) => { if (this.isSecretKey(table, column, value, names)) learn(column, value); });
    // A column of text can hold a list, or JSON with a password in it.
    const learnParts = ({ column }: Cell, codeName: string, isHidden: boolean, value: Scalar): void => {
      if (typeof value !== 'string' || !(/^\s*[[{]/.test(value) || (isHidden && /[,;\n]/.test(value)))) return;
      const parts = new Secrets();
      parts.add([column, codeName], value);
      const { secrets: found = [], moreSecrets: hasMore = false } = parts.told();
      learn('', ...found);
      this.hasMore ||= hasMore;
    };
    const learnIf = (isHidden: boolean, { cell, codeName }: CellRead, value: Scalar, stored?: string | null): void => {
      if (isHidden && typeof value !== 'boolean') learn(cell.column, value, stored);
      learnParts(cell, codeName, isHidden, value);
    };
    for (const read of reads) {
      learnKey(read.cell, read.cell.key, read.keyNames);
      learnIf(this.isHidden(read, read.value), read, read.value, read.stored);
    }
    if (like) for (const { value, stored } of writes) if (value !== undefined) learnIf(this.isHidden(like, value), like, value, stored);
    if (like && now && 'stored' in now && typeof like.value !== 'boolean') learnIf(this.isHiddenNow(like, now), like, now.stored);
    for (const { table, key } of tableWrites) if (table) learnKey(table, key);
    // Only WHERE may have seen the token that opens a page. The id of a row looks the same, but was read. In a label it may be cut.
    this.wasRead = (part) => reads.some(({ cell, value }) => [value, ...Object.values(cell.key ?? {})].some((text) => typeof text === 'string' && text.startsWith(part)));
    for (const part of [...addresses.flatMap((address) => address.split('/')).map(decoded), ...texts.flatMap((text) => asLabel(text ?? '').split(' ')).map(asLabel)]) {
      if (isKey(part) || ((isRandom(part) || (this.hasMore && isRandom(part, 1, LONG))) && !this.wasRead(part))) learn('', part);
    }
    // The code may have opened a key that the database keeps closed, or got it from another service.
    for (const { siblings, outer } of evidence) for (const [name, value] of Object.entries(siblings)) {
      if (value !== null && typeof value !== 'boolean' && this.isNamedSecret(name, value, siblings, outer) && !reads.some((read) => String(read.value) === String(value) && !this.isHidden(read, read.value))) learn(name, value);
    }
    this.forms = [...this.secrets].sort((a, b) => b.length - a.length).flatMap(formsOf);
  }

  private isSecretColumn(column: string, value: Scalar): boolean {
    const path = pathWith(column, value);
    let secret = this.secretColumns.get(path);
    if (secret === undefined) this.secretColumns.set(path, secret = isSecretPath(path));
    return secret;
  }

  private holdsKeys({ table }: TableName): boolean {
    let holds = this.tablesOfKeys.get(table);
    if (holds === undefined) this.tablesOfKeys.set(table, holds = isSecret(table) || OF_KEYS.test(table.replace(/[ıİ]/g, 'i')));
    return holds;
  }

  /** `names`: what the database and the code call the column. The name of a setting stands in a column called `key`, and is no key itself. */
  private isSecretValue(table: TableName, names: string[], value: Scalar): boolean {
    return isKey(value) || (names.some((name) => this.isSecretColumn(name, value)) && (this.holdsKeys(table) || !isName(names, value, this.settings.has(groupOf(table)))));
  }

  /** The same for a field of an object on the page. Nobody knows its table: if the page read one of keys, this may be a row of it. */
  private isNamedSecret(name: string, value: Scalar, siblings: Record<string, Scalar>, outer: Shown['evidence'][number]['outer'] = []): boolean {
    return isSecretAt([...outer.map(({ key }) => key).reverse(), name].join('.'), value) && (this.hasReadKeys || !Object.keys(siblings).some(isValueColumn) || !isName([name], value, true));
  }

  private isSecretKey(table: TableName, column: string, value: string, names: Record<string, string> = {}): boolean {
    return this.isSecretValue(table, [column, names[column] ?? column], value);
  }

  /** Whether this value of the cell must not be shown. `like`: a read of the cell, which knows its name in the code too. */
  private isHidden(like: CellRead, value: Scalar): boolean {
    const { cell, codeName } = like;
    if (this.isSecretValue(cell, [cell.column, codeName], value)) return true;
    if (!this.secretRows.size || NAMES.has(lastWord(cell.column)) || !this.secretRows.has(rowOf(like))) return false;
    return isValueColumn(cell.column) || (typeof value === 'string' && !/^\d{4}-\d\d-\d\d/.test(value));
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

  write({ added: _, ...write }: CellWrite, like: CellRead): CellWrite {
    const cell = { ...write.cell, key: this.key(write.cell, write.cell.key, like.keyNames) };
    if (write.value === undefined || !this.isHidden(like, write.value)) return { ...write, cell, ...(like.as && write.value !== undefined && { value: inForm(write.value, like.as) }) };
    return { ...write, cell, value: HIDDEN, stored: write.stored === undefined ? undefined : HIDDEN };
  }

  /** A read of the same cell: what the code called it then or calls it now may be the name of a secret. */
  before(before: CellWrite | CellRead, like: CellRead): CellWrite | CellRead {
    return 'how' in before ? this.write(before, like) : this.read({ ...this.read(before), codeName: like.codeName });
  }

  now(now: Now | null, like: CellRead | null): Now | null {
    return now && 'stored' in now && like && this.isHiddenNow(like, now) ? { stored: HIDDEN } : now && 'stored' in now && like?.as ? { stored: textIn(now.stored, like.as) } : now;
  }

  tableWrite(write: TableWrite): TableWrite {
    return write.table ? { ...write, key: this.key(write.table, write.key) } : write;
  }

  /** Without what no text needs: an import has thousands of queries, and of the writes that changed something their number is enough. */
  request(request: RequestInfo): RequestInfo {
    const unchanged = request.tableWrites.filter(({ rows }) => rows === 0);
    return { ...request, path: withoutQuery(request.path), label: request.clickId === null ? null : request.label,
      queries: request.queries.filter((site) => site !== null).slice(-1), tableWrites: ends(unchanged, ({ site, zeroIsFine }) => [site, zeroIsFine]).map((write) => this.tableWrite(write)),
      errors: ends(request.errors, ({ site, code, write }) => [site, code, write]).map((error) => ({ ...error, message: oneLine(this.hide(reasonIn({ ...error, message: this.hide(error.message) }))) })) };          // twice: its last line can be the end of a key
  }

  source(source: Source, text: string): Source {
    if ('read' in source) return { ...source, read: this.read(source.read) };
    if ('reads' in source) return { ...source, reads: source.reads.map((read) => this.read(read)) };
    const { place, ...rest } = source;
    return place && text !== HIDDEN ? { ...rest, place: this.read(place) } : rest;          // its key is the number on screen
  }

  diagnosis(diagnosis: Diagnosis, like: CellRead | null): Diagnosis {
    if (diagnosis.kind === 'not-saved') return { ...diagnosis, request: this.request(diagnosis.request) };
    if (diagnosis.kind === 'stale') return { ...diagnosis, now: this.now(diagnosis.now, like), writer: diagnosis.writer && this.write(diagnosis.writer, like!) };
    return { ...diagnosis, winner: this.write(diagnosis.winner, like!), readBefore: this.read(diagnosis.readBefore), overwritten: this.write(diagnosis.overwritten, like!) };
  }

  /** The value on screen, before it is cut. Without a single source it is a secret if it has the name or the value of one. */
  text({ text, locales, evidence }: Shown, source: Source): string {
    if ('read' in source) return this.isHidden(source.read, source.read.value) ? HIDDEN : this.hide(text, true);
    const isSecretItself = (this.hasMore && !('reads' in source) && !SMALL_NUMBER.test(text)) || isKey(text) || evidence.some((object) => this.isNamedSecret(object.key, text, object.siblings, object.outer) || this.isBesideSecret(object)) || ('key' in source && isSecret(source.key))
      || [...this.secrets].some((secret) => sameValue(text, secret, locales));
    return isSecretItself ? HIDDEN : this.hide(text);
  }

  /** The one place that takes secrets out of a text. Before anything cuts it: nobody recognizes half of a secret. */
  private hide(text: string, isCell = false, forms = this.forms): string {
    const letters = lettersOf(text);
    return forms.reduce((left, form) => (letters.includes(form.letters) ? form.hideIn(left, isCell) : left), withoutKeys(text));
  }

  /** Every part of an address by itself: it may be written as %2B. */
  private address(address: string): string {
    return address.split('/').map((part) => (this.hide(decoded(part)) === decoded(part) ? part : HIDDEN)).join('/');
  }

  /** The page cuts a label, maybe in the middle of a secret. */
  private label(label: string): string {
    if (this.hasMore) return HIDDEN;                         // it may be one that nobody knows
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

/** Whether the data comes from a server that runs without the tool: the answers that hold the value do, or nothing the page asked for led to the database. */
function isFromUnwatched(requests: RequestInfo[], evidence: Shown['evidence']): boolean {
  const named = requests.filter(({ id }) => evidence.some(({ requestId }) => requestId === id));
  return (named.length ? named : requests).every(({ queries }) => !queries.length)
    && (named.length ? named.every(({ unwatched }) => unwatched) : requests.some(({ unwatched }) => unwatched));
}

/** What the card says of the value the database holds now: what the code would make of it. */
function textIn(stored: string | null, form: ValueForm): string | null {
  const value = inForm(stored, form);
  return value === null ? null : String(value ?? stored);
}

/** Every line with which its request read this value from the cell, in order. */
function linesOf(read: CellRead, store: History): Site[] {
  const again = read.requestId === null ? [] : store.reads([read.requestId])
    .filter((other) => other.requestId === read.requestId && !other.fromWrite && other.stored === read.stored && cellId(other.cell) === cellId(read.cell));
  const lines = [read, ...again].sort((a, b) => a.at - b.at).flatMap(({ site }) => site ?? []);
  return lines.filter(({ file, line }, i) => lines.findIndex((one) => one.file === file && one.line === line) === i);
}

/** The history may have worked out what a write left. A cause that names this write says the same value. */
function withValues(diagnosis: Diagnosis, history: CellWrite[]): Diagnosis {
  const told = (write: CellWrite): CellWrite => history.find(({ requestId, at, ranAt }) => requestId === write.requestId && at === write.at && ranAt === write.ranAt) ?? write;
  if (diagnosis.kind === 'lost-update') return { ...diagnosis, overwritten: told(diagnosis.overwritten) };
  return diagnosis.kind === 'stale' && diagnosis.writer ? { ...diagnosis, writer: told(diagnosis.writer) } : diagnosis;
}

/** The last write to the list that holds this element. */
function lastToList(store: History, { key, column, ...table }: Cell): TableWrite | null {
  const list = listOf(column);
  return store.tableWrites(table).find((write) => write.how !== 'delete' && (write.key === null || write.key._id === key!._id)
    && (write.columns ?? ['']).some((one) => covers(one, list) || covers(list, one))) ?? null;
}

function requestsOf(card: Pick<Card, 'source' | 'read' | 'before' | 'writes' | 'later' | 'readRows' | 'suspect' | 'diagnoses'>, store: History): RequestInfo[] {
  const { source } = card;
  const seen: (Pick<Seen, 'requestId'> | null)[] = [card.read, card.suspect, card.before, ...card.writes, ...card.later, ...card.readRows,
    ...('read' in source ? [source.read] : 'reads' in source ? source.reads : 'requestId' in source ? [source] : []),
    ...card.diagnoses.flatMap((diagnosis) => (diagnosis.kind === 'lost-update' ? [diagnosis.readBefore, diagnosis.winner, diagnosis.overwritten] : []))];
  return [...new Set(seen.map((one) => one?.requestId))].flatMap((id) => (id ? store.request(id) ?? [] : []));
}

/**
 * If something else can be the reason that the value was not found, or a row is known whose key it is, only the very place in the code counts. The line that shows
 * the value blames no value, so it counts unless the history may be the reason; with a known row so does a value whose line of showing is known, as `useState(3)`.
 */
function codeFor({ older, unwatched, blind, source }: Pick<Card, 'older' | 'unwatched' | 'blind' | 'source'>, inCode: InCode | null): InCode | null {
  if (!inCode || (inCode.name && isSecretPath(inCode.plain ?? inCode.name))) return null;
  const isKnownRow = 'place' in source && source.place !== undefined, isShownHere = inCode.how === 'computed' || (!blind && inCode.how === 'constant' && inCode.shownAt !== null);
  if (!inCode.exact && (older || unwatched || ((blind || isKnownRow) && !(inCode.how === 'computed' || (isKnownRow && isShownHere))))) return null;
  return inCode;
}

export async function cardFor(sources: Sources, source: Source, { requestIds, incomplete, late, older, shown, label, page, lang, inCode = null }: Question): Promise<Card> {
  const { store } = sources, isOpen = !('read' in source) && !older;
  const facts = { source, read: null as CellRead | null, readAt: [] as Site[], writes: [] as CellWrite[], later: [] as CellWrite[], readRows: [] as CellRead[],
    now: null as Now | null, unseen: 'no' as Card['unseen'], suspect: null as TableWrite | null, diagnoses: [] as Diagnosis[], writerSeen: false, before: null as Card['before'],
    truncated: isOpen && (incomplete || requestIds.some((id) => store.request(id)?.truncated)), ...(requestIds.some((id) => store.request(id)?.blind) && { blind: true as const }), incomplete: isOpen && incomplete, forgotWrites: store.forgotWrites,
    ...(('read' in source ? store.unreadFor?.(source.read.cell.db) : store.unreadWrites) && { unreadWrites: true as const }),
    older: source.kind === 'missing' && older, hasGaps: false,
    noQuery: source.kind === 'missing' && !store.queried(requestIds, sources.root),
    ...(requestIds.length > 0 && requestIds.every((id) => store.isOfPython?.(id)) && { onlyPython: true as const }),     // which libraries to name
    unwatched: source.kind === 'missing' && isFromUnwatched(requestIds.flatMap((id) => store.request(id) ?? []), shown.evidence) };

  if ('read' in source) {
    const { read } = source;
    if (isShownRounded(shown.text, read.value, shown.locales)) Object.assign(facts, { rounded: true as const });
    if (!read.fromWrite) Object.assign(facts, { read, readAt: linesOf(read, store) });
    if (hasHistory(read.cell)) {
      const askedAt = Date.now(), now = await sources.readNow(read.cell).catch((error: unknown) => ({ error: String(error) }));
      const timeline = new Timeline(store, read.cell);           // only now: a write may have arrived while the database was asked
      const { writer, writes, later, before } = timeline.ofRead(read, { writes: MOST_WRITES, later: MOST_LATER });
      facts.now = now;
      Object.assign(facts, { writes, later, writerSeen: writer !== null, before });
      if (now && !('error' in now)) {
        const { unseen, suspect, neverSaved } = timeline.ofNow(now, read, askedAt, Date.now());
        // The newest line of the history may say it already.
        const [last] = later, isSaid = 'stored' in now && last?.stored !== undefined && isSame({ stored: last.stored, value: last.value }, now);
        Object.assign(facts, { unseen, suspect, ...(neverSaved && !isSaid && { neverSaved }) });
      }
      const asked = [pageOf(store, requestIds, late), shown, source, facts.now] as const;
      facts.diagnoses = diagnoseValue(...asked).map((diagnosis) => withValues(diagnosis, [...writes, ...later]));
      facts.hasGaps = !facts.diagnoses.length && isHeldBack(...asked);
    } else if (read.cell.key) facts.suspect = lastToList(store, read.cell);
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
  const ids = [...requestIds, ...requests.map(({ id }) => id)];
  const reads = [...store.reads(ids), ...(facts.before && !('how' in facts.before) ? [facts.before] : []), ...('read' in source ? [source.read] : 'reads' in source ? source.reads : source.place ? [source.place] : [])];
  const mask = new Mask(reads, { secrets: store.secrets(ids), moreSecrets: store.hasMoreSecrets(ids), like, writes: [...writes, ...lost], now: facts.now, tableWrites: [...requests.flatMap(({ tableWrites }) => tableWrites), ...(suspect ? [suspect] : [])],
    addresses: [withoutQuery(page), ...requests.map(({ path }) => withoutQuery(path))], texts: [label, ...requests.flatMap((request) => [request.label, ...request.errors.map(typedIn)])], evidence: shown.evidence });
  const text = oneLine(mask.text(shown, source));
  const card: Card = { ...facts, page: withoutQuery(page), label, source: mask.source(source, text), read: facts.read && mask.read(facts.read), now: mask.now(facts.now, like),
    before: facts.before && mask.before(facts.before, like!), writes: facts.writes.map((write) => mask.write(write, like!)), later: facts.later.map((write) => mask.write(write, like!)),
    readRows: facts.readRows.map((read) => mask.read(read)), suspect: suspect && mask.tableWrite(suspect),
    diagnoses: facts.diagnoses.map((diagnosis) => mask.diagnosis(diagnosis, like)), requests: Object.fromEntries(requests.map((request) => [request.id, mask.request(request)])),
    changedFiles, inCode: text === HIDDEN ? null : codeFor(facts, inCode), text, prompt: '' };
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
export async function actionCardFor(sources: Sources, sameClick: RequestInfo[], later: RequestInfo[], requestIds: string[], page: string | null, lang: Lang): Promise<ActionCard | null> {
  const sent = sameClick.filter(({ method }) => !onlyReads(method)).sort((a, b) => a.at - b.at);
  const noQuery = !sources.store.queried([...requestIds, ...sameClick.map(({ id }) => id)], sources.root);
  const found = noQuery ? null : diagnoseAction(sent, later);                   // nobody saw what became of it
  const { all, told } = inTurn(sent, found?.request), shown = all.slice(0, MOST_REQUESTS);
  if (!shown.length) return null;
  const ids = [...requestIds, ...sameClick.map(({ id }) => id)];
  const mask = new Mask(sources.store.reads(ids), { secrets: sources.store.secrets(ids), moreSecrets: sources.store.hasMoreSecrets(ids), tableWrites: all.flatMap(({ tableWrites }) => tableWrites),
    addresses: [...(page === null ? [] : [page]), ...all.map(({ path }) => path)].map(withoutQuery), texts: all.flatMap(({ label, errors }) => [label, ...errors.map(typedIn)]) });
  const [request, ...others] = shown.map((one) => mask.request(one)) as [RequestInfo, ...RequestInfo[]];
  const changedFiles = await findChanged(shown.flatMap(({ id, at, rolledBack, errors, tableWrites, wrote }) =>
    [rolledBack, ...[...errors, ...tableWrites, ...wrote].map(({ site }) => site)].map((site) => ({ requestId: id, site, at }))), sources);
  const { page: address, ...action } = mask.everywhere({ request, others, more: all.length - shown.length, diagnosis: found && { ...found, request }, changedFiles, noQuery,
    hasGaps: !found && sent.some(mayHaveSaved), page: page === null ? null : withoutQuery(page) });
  const line = [action.request, ...action.others].slice(0, Math.min(told, IN_CORNER)).map((one, place) => actionLine(place ? { ...one, label: null } : one, lang, noQuery)).join('; ');
  return { ...action, line, prompt: actionPrompt(action, address, lang) };
}
