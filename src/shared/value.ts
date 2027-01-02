import { namesOn } from './docs.js';
import type { LeftOut, ObjectsEvent, Packed, Scalar, SqlEvent, Stored } from './protocol.js';

/** An object that carries the value on screen: found by the page, read by the collector. */
export interface Evidence { from: 'json' | 'react'; requestId: string | null;
  key: string; siblings: Record<string, Scalar>;             // key: the field of the value; siblings: the other scalar fields of the object
  distance: number;                                          // from the component that made the text; 99 for json
  row: 'none' | 'bound' | 'loose';                           // reached without an array; every array element is tied to a React key above the text; not tied
  passed: boolean;                                           // the component got the value alone, as a prop, and this object is somewhere else in it
  asProp: boolean;                                           // the props themselves of a component that got the value alone
  /**
   * Only with `asProp`: the React key that tells this component from its neighbours. Its own, or the nearest one above it that the same component wrote,
   * as in `<li key={pack.id}><Price amount={pack.price} /></li>`, or that a kit took from what the same component gave it. Null: there is none, it only
   * counts the places, it is the address of a page, or nobody knows who wrote it.
   */
  itemKey: string | null;
  /** The objects that this one is inside of, from the inside out: the name of the field that holds the inner one, through any lists, and what the object calls itself. */
  outer?: { key: string; id: Scalar }[] }
export interface Shown { text: string; locales: string[]; evidence: Evidence[]; rowHints: string[];   // rowHints: the React keys above, from the inside out
  rival: boolean; literal: boolean; cut: boolean;            // rival: something else has the same value; literal: React got the number as a string of plain digits; cut: the search hit its limit
  sentence: boolean;                                         // literal, and the number stands in the middle of a sentence: "Payment due within 30 days"
  /**
   * Where the value on screen lives. `state`: a component around the text holds it in a state or a context. `server`: a server
   * component made the text or handed the value over, the whole app was rendered with it (`getServerSideProps`), or the page has no React.
   * Null: nowhere, the text is written in the code or was worked out.
   */
  origin: 'state' | 'server' | null;
  /**
   * What the page holds by now in place of the shown value: the lone values in the states of the component that got the evidence as props, and the same
   * field of the same record in the nearest state around the text, or else in the newest answer. Nothing where that state has the shown value too: then the
   * text is still the old one. If a component still has the shown value, a newer one counts only if the text is a choice, or if the page writes the newer one
   * too or may say it in other words.
   */
  held: Scalar[];
  /** Where React did not make the text or left out rows of the server list: the texts that no other row of that list has, for each list around it, from the inside out. */
  beside?: string[][];
  row?: string[][];                                          // all texts of these rows, in their order
  /** Only for a single digit that React did not make: its label, and the names that the code gives the element around it. */
  called?: string[];
  single: boolean }                                          // the page has the record with the value, but in no list, and no React key names it; or a list around the text has lost it

// A leak is worse than a needless mask: the rules are wide, and only these exact names are taken out of them.
const HARMLESS = /^(?:(?:sort|s3|object|storage|file|image|cache|translation|foreign|primary)_keys?|(?:content|file|commit)_hash|pass_rate|boarding_pass|token_name|anahtar_kelime|salt_per_?100g)$/;
/** In JSON some of them are a real key where they are written `storageKey`: of Azure, DeepL or S3, or the key that a file is encrypted with. `storage_key` is the place of a file. */
const MAY_BE_KEY = /^(?:storage|primary|translation|s3|file)[^\p{L}]?keys?$/iu;
// Anywhere in the name without its separators, which may be in the wrong place, APIkey, or not there at all: Postgres makes passhash of passHash.
const SECRET = new RegExp([
  /password|passwd|pwd|(?:pass|pw|pin|otp|user)hash(?!tag)|hashedpw|passphrase|passcode|pincode|otpcode|sessionid(?!le)|(?<!dis)cardnum|secret(?!ary)|apikey|credential|bearer|[cx]srf|(?:seed|recovery)phrase|walletseed|mnemonic|magiclink|creditcard/,
  /parola|sifre|gizli(?:soru|ceva[pb])|guvenlik(?:sorusu)?ceva[pb]|(?:dogrulama|guvenlik|onay|davet|kurtarma|yenileme|sms|giris|aktivasyon|tekkullanimlik)kod|kredikart|(?:gizli|ozel|api|erisim)anahtar(?!kelime)/,
].map(({ source }) => source).join('|'));
const SECRET_WORDS = new RegExp([
  /(?:^|_)(?:(?:db|smtp|imap|ftp|ssh|mail|user|admin|root)?pass|pw|pin|cv[cv]2?(?:_?code)?|t?otp|jwt|cookies?|sid|oturum_?id|conn(?:ection)?_?str(?:ing)?|dsn|iban(?:no|number|numarasi)?|(?:card|cc)_?(?:number|no|pan)|kart_?(?:no|numarasi)|hash|salt|nonce|signature|pem|keys?|anahtari?)(?:_|$)/,
  /(?:^|_)(?:(?:recovery|backup|verification|verify|confirmation|confirm|email|activation|access|invite|reset|login|sms|mfa|2fa|two_?factor|one_?time|door|o?auth|security)_?code|security_?answer|(?:reset|login)_?link)s?(?:_|$)/,
  /(?:^|_)(?:database|db|redis|mongo(?:db)?|amqp|webhook|connection)_?ur[li]s?(?:_|$)/,  // often with a password in it
  /(?:^|_)(?:private|public|access|encryption|signing|master|license|ssh|session|service|client|auth)[^_]*keys?(?:_|$)/,
  /(?:^|_)(?:authorization(?:_?(?:header|code))?|bcrypt|argon2(?:id|i|d)?)$/,
  // What a framework keeps of a session: `django_session.session_data` is signed, not encrypted.
  /^session_?(?:data|payload)$/,
  // In Turkish the token of an access is a `jeton` too, but alone it is the coin of a game.
  /(?:erisim|yenileme|oturum|api|kimlik|dogrulama|cihaz|sifirlama)_?jeton(?:lar)?[iu]?(?:_|$)/,
  // Tokens in the plural are something to count, unless one of these words comes before them. So is token_count.
  /(?:(?:access|refresh|session|auth|api|device|push|reset)_?tokens|token(?!s(?:_|$)))(?!_?(?:count|used|usage|limit|max|total|left|balance|price)(?:_|$))/,
].map(({ source }) => source).join('|'));

/** `sortKey`, `sort-key` and `SORT_KEY` as `sort_key`. */
const inSnakeCase = (name: string): string => name.normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/g, 'i').replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1_$2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1_$2')
  .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_');

/** Whether this column holds something that must not be shown. */
export function isSecret(column: string): boolean {
  const name = inSnakeCase(column);
  if (HARMLESS.test(name)) return false;
  // `signature_date` is a date, `password_for_order` still a password: the word right before one of these does not count.
  const rest = name.replace(/(?:^|_)[^_]+_(?:date|count|type|order|status)$/, '');
  return SECRET.test(rest.replaceAll('_', '')) || SECRET_WORDS.test(rest);
}

/** The same for a field in a document: `settings.token`, but also anything in `passwords`, and the `url` of a `webhook`. */
export function isSecretPath(path: string): boolean {
  // A number called `tokens` is a count, but a list of that name has tokens in it.
  const names = namesOn(path.replace(/(?:(token|webhook|otp|iban|jwt|hash|signature|nonce)e?s|jeton(?:lar[ıi]?)?)(?=\[)/gi, (_, one: string = 'token') => one));
  return names.length < 2 ? isSecret(names[0] ?? path) : names.some((name, i) => isSecret(name) || (i > 0 && isSecret(`${names[i - 1]}_${name}`) && !HARMLESS.test(MAY_BE_KEY.test(name) ? name : inSnakeCase(name))));
}

/** The path of a field that holds this value, for `isSecretPath`. A text under `tokens` is one of them and no count, unless it is a number after all: drivers give those of eight bytes so. */
export const pathWith = (path: string, value: unknown): string =>
  (typeof value === 'string' && !/^[\d.,\s-]*$/.test(value) ? path.replace(/(?:tokens|webhooks|jeton(?:lar[ıi]?)?)(?=\.|$)/gi, '$&[#]') : path);
export const isSecretAt = (path: string, value: unknown): boolean => isSecretPath(pathWith(path, value));

// ---- Secrets in what the history does not take

const MOST_SECRETS = 500, LONGEST_SECRET = 4_000, LONGEST_JSON = 100_000, DEEPEST = 12;
const ROOM = 5_000, LETTERS = 1_000_000;                     // values, and letters of JSON, under names that say nothing: the app waits
const SETTING_NAME = /(?:^|\.)(?:key|anahtar)s?(?:\[#\])*$/i;
const BESIDE_SECRET = /\.(?:name|label|title|type|kind|status|scope|role|device|\w*(?:At|_at|By|_by))s?(?:\[#\])*$/;                   // `tokens[#].name`: what an app keeps beside one
const asked = new Map<string, boolean>();                    // rows have the same few names again and again

function isSecretName(path: string): boolean {
  let is = asked.get(path);
  if (is === undefined) {
    if (asked.size >= 10_000) asked.clear();
    asked.set(path, is = isSecretPath(path));
  }
  return is;
}

const looksLikeKey = (text: string): boolean => /^(?=.*\d)(?=.*\p{L})\S{8,}$/u.test(text) && !/^\d{4}-\d\d-\d\d/.test(text);

/** Whether this text or number in a list or in JSON is a secret. `key` alone is the name of a setting, unless it looks like a key; `apiKeys.key` is one. */
function isSecretIn(path: string, value: string | number | bigint): boolean {
  const named = typeof value === 'string' ? pathWith(path, value) : path.replaceAll('[#]', ''), outer = named.replace(SETTING_NAME, '');
  if (BESIDE_SECRET.test(named) && !isSecretName(named.slice(named.lastIndexOf('.') + 1))) return isSecretName(named) && looksLikeKey(String(value));
  return outer === named ? isSecretName(named) : (outer !== '' && isSecretName(outer)) || looksLikeKey(String(value));
}

const holdsParts = (value: unknown): value is string => typeof value === 'string' && /^\s*[[{]/.test(value) && value.length <= LONGEST_JSON;

/** What such a text holds: JSON, or `{a,"b c"}` as Postgres writes a list. */
function partsOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return /^\{[^]*\}$/.test(text) ? Array.from(text.slice(1, -1).matchAll(/"((?:[^"\\]|\\[^])*)"|[^{},]+/g), ([all, quoted]) => quoted?.replace(/\\([^])/g, '$1') ?? (all === 'NULL' ? null : all)) : text;
  }
}

/**
 * Lists, JSON and bytes are not kept, but a page can show what is in them. This finds the secrets in there, only so that the card can hide them.
 * When some are too many or too long, it tells that there are more: then a text that nobody knows may be one of them.
 */
export class Secrets {
  private readonly texts = new Set<string>();
  private hasMore = false;
  private room = ROOM;
  private letters = LETTERS;

  /** `names`: what the database and the code call the column. */
  add(names: (string | null | undefined)[], value: unknown): void {
    const secret = names.filter((name) => name && isSecretName(`${name}[#]`));
    this.look(secret.find((name) => !SETTING_NAME.test(name!)) ?? secret[0] ?? names[0] ?? '', value, 0);
  }

  /** For the event. `isCut`: there were more rows. */
  told(isCut = false): LeftOut {
    return { ...(this.texts.size && { secrets: [...this.texts] }), ...((this.hasMore || (isCut && this.texts.size)) && { moreSecrets: true as const }) };
  }

  private look(path: string, given: unknown, depth: number): void {
    if (given === null || given === undefined || typeof given === 'boolean' || typeof given === 'function') return;
    const isSecret = isSecretName(path), isRead = holdsParts(given) && (isSecret || (this.letters -= given.length) >= 0), value = isRead ? partsOf(given) : given;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return isSecretIn(path, value) ? this.take(path, String(value)) : undefined;
    if (ArrayBuffer.isView(value)) return isSecret ? this.bytes(path, Buffer.from(value.buffer, value.byteOffset, value.byteLength)) : undefined;
    if (Array.isArray(value)) return this.list(`${path}[#]`, value, depth);
    const kind = Object.getPrototypeOf(value) as object | null;
    if (kind !== null && Object.getPrototypeOf(kind) !== null) {                     // an object of a class: a date is no secret, and of others nobody knows what the page makes
      this.hasMore ||= isSecret && Object.prototype.toString.call(value) !== '[object Date]';
      return;
    }
    if (depth >= DEEPEST) return void (this.hasMore ||= isSecret);
    for (const name of Object.keys(value as object)) {
      if (this.room-- <= 0 && !isSecret) return;
      const property = Object.getOwnPropertyDescriptor(value, name)!, inner = path ? `${path}.${name}` : name;
      if ('value' in property) this.look(inner, property.value, depth + 1);
      else this.hasMore ||= isSecretName(inner);             // nobody calls a getter of the app twice
    }
  }

  private list(path: string, values: unknown[], depth: number): void {
    const isSecret = isSecretName(path);
    if (depth >= DEEPEST) return void (this.hasMore ||= isSecret);
    if (!isSecret && typeof values[0] === 'number') return;  // a vector has thousands of them
    for (const value of values) {
      if (this.hasMore && this.texts.size >= MOST_SECRETS) return;
      if (this.room-- <= 0 && !isSecret) return;
      this.look(path, value, depth + 1);
    }
  }

  /** As a page writes them: in hexadecimal digits, in Base64, or as the text that they are. */
  private bytes(path: string, bytes: Buffer): void {
    if (bytes.length * 2 > LONGEST_SECRET) return void (this.hasMore = true);
    this.take(path, bytes.toString('hex'));
    this.take(path, bytes.toString('base64').replace(/=+$/, ''));
    const text = bytes.toString('latin1').replace(/\0+$/, '');                      // MySQL fills a BINARY up
    if (/^[\x20-\x7e]+$/.test(text)) this.take(path, text);
  }

  private take(path: string, given: string): void {
    const text = /^\\x(?:[\da-f]{2})+$/i.test(given) ? given.slice(2) : given;        // bytes, as Postgres writes them
    // A short number is the one of a row, and one or two letters are in many texts by chance.
    if (text.length < 3 || (/^\d{3}$/.test(text) && /(?:key|id|anahtar)s?(?:\[#\])*$/i.test(path)) || this.texts.has(text)) return;
    if (text.length > LONGEST_SECRET || this.texts.size >= MOST_SECRETS) return void (this.hasMore = true);
    this.texts.add(text);
    if (/[,;\n]/.test(text)) for (const part of text.split(/[,;\n]/)) if (part.trim().length >= 6) this.take(path, part.trim());                 // a list in one text
  }
}

const OMITTED = { omitted: true } as const;
const originals = new WeakMap<object, { value: unknown; name?: string }>();

/** Stands for a value that is not kept. What it was is known until the event is sent. `name`: what the database calls it, if that is not told otherwise. */
export function leftOut(value: unknown, name?: string): { omitted: true } {
  const one = { ...OMITTED };
  originals.set(one, { value, name });
  return one;
}

const originalOf = (value: unknown): { value: unknown; name?: string } | undefined => (typeof value === 'object' && value !== null ? originals.get(value) : undefined);

/** An event with the secrets in what it leaves out. After this nothing holds on to those values. */
export function withSecrets<T extends SqlEvent | ObjectsEvent>(event: T): T {
  const secrets = new Secrets();
  if (event.t === 'objects') {
    const [args, result] = [{ '': event.args }, { '': event.result }];
    fromObjects(secrets, args, '', true);
    fromObjects(secrets, result, '', false);
    return { ...event, args: args[''], result: result[''], ...secrets.told(event.truncated) };
  }
  let names: string[][] | undefined;
  const params = event.params.map((param, i): Stored => {
    const original = originalOf(param);
    if (original || holdsParts(param)) secrets.add((names ??= namesOfParams(event))[i] ?? [], original ? original.value : param);
    return original ? OMITTED : param;
  });
  for (const row of event.rows) for (const [i, value] of row.entries()) {
    const original = originalOf(value), { name, codeName, from } = event.fields[i] ?? {};
    if (!original) continue;
    secrets.add([name, codeName, from?.column], original.value);
    row[i] = OMITTED;
  }
  return { ...event, params, ...secrets.told(event.truncated) };
}

/** Stands for a value that nobody can judge. To `Secrets` it is an object of a class: under the name of a secret there are then more of them. In a list, to take the name as one. */
export const UNKNOWN = [new (class Unknown {})()];

/**
 * For the event of a process that does not know this rule: what it leaves out came as it was. Here it goes through `leftOut` and `withSecrets`
 * as in a Node app, before the history takes the event. A value that was not sent, or came in a shape that cannot be read, may be a secret.
 */
export function unpacked(event: SqlEvent): SqlEvent {
  const { packed: _, ...rest } = event;
  const read = (value: Stored): Stored => (typeof value !== 'object' || value === null ? value : leftOut(wasIn(value)));
  const plain = withSecrets({ ...rest, params: rest.params.map(read), rows: rest.rows.map((row) => row.map(read)) });
  fromPython.set(plain, event);
  return plain;
}

/** What stands in a value of such an event. */
export function wasIn(value: Stored): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const { was, hex, cut } = value as Extract<Packed, object>;
  if (!cut && typeof hex === 'string' && /^(?:[\da-f]{2})*$/i.test(hex)) return Buffer.from(hex, 'hex');
  return cut || was === undefined ? UNKNOWN : was;
}

/** The events that `unpacked` made, and what a process of Python had sent. It is no field of the event, so no process can say this of itself. */
const fromPython = new WeakMap<SqlEvent, SqlEvent>();

/** What a process of Python had sent for this event, with all that it leaves out. Undefined: it came from Node. It is told once: after this nothing holds on to those values. */
export function sentByPython(event: SqlEvent): SqlEvent | undefined {
  const sent = fromPython.get(event);
  fromPython.delete(event);
  return sent;
}

const WORDS_OF_PRISMA = new Set(['set', 'push', 'equals', 'not', 'in', 'notIn', 'has', 'hasSome', 'hasEvery']);

/** `isAsked`: what the app gave. A text in there may be in no row that comes back. An object inside is a row of another table, so only the name of the field itself counts. */
function fromObjects(secrets: Secrets, holder: Record<string, unknown> | unknown[], path: string, isAsked: boolean): void {
  for (const [name, value] of Object.entries(holder)) {
    if (isAsked && (name === 'orderBy' || name === 'mode')) continue;
    const at = Array.isArray(holder) ? `${path}[#]` : isAsked && WORDS_OF_PRISMA.has(name) ? path : name, original = originalOf(value);
    if (original) {
      secrets.add([at, original.name], original.value);
      (holder as Record<string, unknown>)[name] = OMITTED;
    } else if (typeof value === 'object' && value !== null) fromObjects(secrets, value as Record<string, unknown>, at, isAsked);
    else if (isAsked) secrets.add([at], value);
  }
}

const IN_QUOTES = /'(?:[^']|'')*'/, WITH_BACKSLASH = /'(?:[^'\\]|''|\\[^])*'/;
const partsOfSql = [IN_QUOTES, WITH_BACKSLASH].map(({ source }) => new RegExp(`${source}|--[^\\n]*|/\\*[^]*?\\*/|["\`]([^"\`]+)["\`]|[$?](\\d+)|(\\?)|[:@$]([\\p{L}_][\\p{L}\\p{N}_$]*)|([\\p{L}_][\\p{L}\\p{N}_$]*)|[(),=]`, 'gu'));

/** What the columns are called that each parameter is for: `codes = $2`, or its place in an `insert`. A name that is not found only hides less. */
export function namesOfParams({ text, dialect, names: given = [], params }: Pick<SqlEvent, 'text' | 'dialect' | 'names' | 'params'>): string[][] {
  const all: string[][] = params.map((_, i) => (given[i] ? [given[i]] : []));
  if (text.length > LONGEST_JSON) return all;
  let last = '', column: string | null = null, columnDepth = 0, depth = 0, count = 0;
  let columns: string[] = [], place = -1, reads: 'columns' | 'values' | null = null, readDepth = 0;
  for (const [sign, quoted, number, mark, named, word] of text.matchAll(partsOfSql[dialect === 'mysql' ? 1 : 0]!)) {
    const name = quoted ?? word;
    if (name !== undefined) {
      if (reads === 'columns' && depth > readDepth) columns.push(name);
      const lower = quoted === undefined ? name.toLowerCase() : '';
      if (lower === 'into') [reads, readDepth, columns] = ['columns', depth, []];
      else if (lower === 'values' || lower === 'unnest') [reads, readDepth, place] = ['values', depth, 0];
      else if (lower === 'in' || lower === 'like' || lower === 'ilike') [column, columnDepth] = [last, depth];
      else if (/^(?:and|or|where|set|returning|from|limit|offset|select)$/.test(lower)) column = null;
      last = name;
    } else if (sign === '(') {
      if (++depth === readDepth + 1 && reads === 'values') place = 0;
    } else if (sign === ')') {
      if (--depth === readDepth && reads === 'columns') reads = null;
      if (depth < columnDepth) column = null;
    } else if (sign === ',') {
      if (reads === 'values' && depth === readDepth + 1) place++;
      if (depth <= columnDepth) column = null;
    } else if (sign === '=') [column, columnDepth] = [last, depth];
    else if (number !== undefined || mark || named !== undefined) {
      const at = named !== undefined ? given.indexOf(named) : mark ? count++ : Number(number) - 1;
      const found = column ?? (reads === 'values' && depth > readDepth ? columns[place] : undefined);
      if (found) all[at]?.push(found);
    }
  }
  return all;
}

/** What a text on screen can mean. */
interface Reading {
  text: string;
  languages: string;
  numbers: { number: string; decimals?: number }[];          // decimals: only if the value itself is written with that many
  short: Short | null | undefined;                           // null: the languages of the page do not agree what it means
  beside: string;                                            // the letters around one or two digits: "Dec 7" and "5 PM" are no numbers
  clock: { face: string; utc: boolean } | null;              // the text is a moment in the form 2026-12-07T09:05, or the start of one
  days: { name: string; time: Time | null }[];               // what may be the name of a day, and the time beside it
}
/** 57.3K is 57.3 with one decimal and a thousand as `factor`. */
interface Short { minus: boolean; number: number; decimals: number; factor: number }
interface Time { hour: number; minute: string; second: string | undefined; words: string }      // words: the rest of the text, AM or PM among it
/** What a value is. A face is what a clock shows at that moment: 2026-12-07T12:05:00.000. Without a time zone there are two. */
type Form = { kind: 'text'; text: string } | { kind: 'number'; number: string; decimals: number; clean?: { number: string; decimals: number } }     // clean: without what a float adds
  | { kind: 'date'; local: string[]; utc: string[]; moment: number | null };                                      // moment: null for a day alone, which is in no zone

const NUMBER = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/;
const MOMENT = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d)(?::(\d\d)(?:\.(\d+))?)? ?(Z|[+-]\d\d(?::?\d\d){0,2})?)?$/;
const TIME = /(?<![\d.:/-])(\d{1,2})(?:[:.]| ?h ?)(\d\d)(?:[:.](\d\d)(?:[.,]\d+)?)?(?!\d|[.:/-]\d)/g;
// Django's `P`: "6 p.m.", "noon", "midnight". With minutes, "10:55 p.m.", TIME reads it.
const DJANGO_TIME = /(?<![\d.:/-])(\d{1,2}) ([ap])\.m\.|\b(noon|midnight)\b/g;
// Django's `N`, the months of its English format: four have no dot, five a shorter name than Intl gives them.
const DJANGO_MONTHS = ['Jan.', 'Feb.', 'March', 'April', 'May', 'June', 'July', 'Aug.', 'Sept.', 'Oct.', 'Nov.', 'Dec.'];
const GROUPED = /^([1-9]\d{0,2}([,.' ])(?:\d{2,3}\2)*\d{3})(?:(?!\2)[.,](\d+))?$/;
const PLAIN = /^(0|[1-9]\d*)(?:[.,](\d+))?$/;

const clean = (text: string): string => text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
/** Digits of any script as 0-9. The blocks of India start at 6 of a row of 16, the others at 0. */
const latin = (text: string): string => text.replace(/(?=\p{Nd})[\u0660-\uffff]/gu, (digit) => {
  const code = digit.charCodeAt(0);
  return String((code & 15) - (code >= 0x900 && code < 0xe00 ? 6 : 0));
});
/** One way to write a number, so that text can be compared and no digit of a long one is lost. */
function plainNumber(minus: boolean, whole: string, fraction = ''): string {
  const number = [whole.replace(/^0+(?=\d)/, ''), fraction.replace(/0+$/, '')].filter(Boolean).join('.');
  return minus && number !== '0' ? `-${number}` : number;
}

/** How one language shortens large numbers. `most`: the digits it writes before the decimals; `spaced`: with a space before the unit. */
interface Units { comma: string; names: string[]; units: Map<string, { factor: number; most: number; spaced: boolean }> }
const unitsByLanguage = new Map<string, Units | null>();
/** "Mio" and "mio." are the same. Short ones are not: 3M are three million, 3m are minutes. */
const unitKey = (unit: string): string => (unit.replace(/\.$/, '').length > 2 ? unit.toLowerCase() : unit).replace(/\.$/, '');

function unitsOf(locale: string): Units | null {
  let known = unitsByLanguage.get(locale);
  if (known === undefined) {
    try {
      const language = locale.replaceAll('_', '-'), names = new Set<string>();
      known = { comma: new Intl.NumberFormat(language).formatToParts(1.5).find(({ type }) => type === 'decimal')?.value ?? '.', names: [], units: new Map() };
      for (const compactDisplay of ['short', 'long'] as const) {
        const format = new Intl.NumberFormat(language, { notation: 'compact', compactDisplay });
        for (let power = 3; power < 15; power++) for (const value of [1, 1.2, 2, 5].map((first) => Math.round(first * 10 ** power))) {
          const parts = format.formatToParts(value), at = parts.findIndex(({ type }) => type === 'compact'), name = clean(parts[at]?.value ?? '');
          const [whole, fraction] = ['integer', 'fraction'].map((wanted) => latin(parts.filter(({ type }) => type === wanted).map((part) => part.value).join(''))) as [string, string];
          if (!name || !whole || at < parts.findIndex(({ type }) => type === 'integer')) continue;      // French has "mille" without a number
          const { most = 0 } = known.units.get(unitKey(name)) ?? {};
          known.units.set(unitKey(name), { factor: Math.round(value / Number(`${whole}.${fraction}`)), most: Math.max(most, whole.length), spaced: parts[at - 1]!.type === 'literal' });
          names.add(name);
        }
      }
      // "52 tysiące" has more digits than "2 tysiące", from which the word is known.
      const all = [...known.units.values()];
      for (const unit of all) unit.most = Math.max(...all.filter(({ factor }) => factor === unit.factor).map(({ most }) => most));
      known.names = [...names];
    } catch {
      known = null;                                          // <html lang> can hold anything
    }
    unitsByLanguage.set(locale, known);
  }
  return known;
}
/** English is known everywhere: people write 57.3K in many languages. */
const shortening = (locales: string[]): Units[] => [...new Set([...locales, 'en-US'])].flatMap((locale) => unitsOf(locale) ?? []);

/** What these languages write after a number that they shorten. */
export function unitNames(locales: string[]): string[] {
  return [...new Set(['k', ...shortening(locales).flatMap(({ names }) => names)])];
}

/** Undefined: nothing in it was shortened. */
function shortIn(minus: boolean, digits: string, after: string, locales: string[]): Reading['short'] {
  const [, space, unit] = /^( ?)(\p{L}.*?)(?: ?[\p{Sc}+]| \p{Lu}{2,3})?$/u.exec(after) ?? [], [, whole, sign, fraction = ''] = /^(\d+)(?:([.,])(\d+))?$/.exec(digits) ?? [];
  if (!unit || !whole) return undefined;
  const known = shortening(locales).flatMap(({ comma, units }) => {
    const one = units.get(unitKey(unit)) ?? (unit === 'k' ? units.get('K') : undefined);
    return one && whole.length <= one.most ? { ...one, comma } : [];
  });
  // Some write a dot and no space in any language. Whatever else a language does not do says that the text is not in it: "57,3 B" is Turkish, not English.
  const fitting = known.filter(({ comma, spaced }) => (!sign || sign === '.' || sign === comma) && (!space || spaced));
  const [first, ...others] = new Set((fitting.length ? fitting : known.filter(() => !space || /^[kKM]$/.test(unit))).map(({ factor }) => factor));      // 300 B are bytes
  if (first === undefined) return undefined;
  const number = Number(`${whole}.${fraction}`);
  return others.length || fraction.length > 2 || !number ? null : { minus, number, decimals: fraction.length, factor: first };
}

/** Whether the value is written so once it is rounded. */
function isShortFor({ minus, number, decimals, factor }: Short, value: string): boolean {
  const size = Math.abs(Number(value)), tens = 10 ** decimals;
  if (value.startsWith('-') !== minus || (number >= 1 && size < factor * 0.9995)) return false;     // 600 is not 1K
  return Math.round(Number((size / factor * tens).toPrecision(15))) === Math.round(number * tens);
}

/** Large numbers by their length and first two digits, so that few have to be compared with a shortened one. */
const sizeOf = (number: string): string => {
  const whole = number.replace(/^-|\..*$/g, '');
  return `${whole.length} ${whole.slice(0, 2)}`;
};
function sizesOf({ number, decimals, factor }: Short): Set<string> {
  const half = factor / 10 ** decimals / 2, end = Math.floor(number * factor + half), sizes = new Set([sizeOf(String(end))]);
  for (let at = Math.max(0, Math.floor(number * factor - half)); at < end; at += 10 ** Math.max(0, String(at).length - 2)) sizes.add(sizeOf(String(at)));
  return sizes;
}

/** Whether this is one shortened number, such as 57.3K, also if nobody can tell what it means. */
export function isShortened(text: string, locales: string[]): boolean {
  return read(text, locales).short !== undefined;
}

const NO_NUMBER = { numbers: [], beside: '', short: undefined };
const letters = (text: string): string => text.toLowerCase().replace(/[^\p{L}]/gu, '');

function numbersIn(shown: string, locales: string[]): Pick<Reading, 'numbers' | 'beside' | 'short'> {
  const text = latin(shown).replace(/[\u2212\u2013]/g, '-').replace(/\u2019/g, "'").replace(/\u066b/g, '.').replace(/\u066c/g, ',');
  const [, before = '', digits = '', after = ''] = /^(\D*)(\d(?:.*\d)?)(\D*)$/.exec(text) ?? [];
  // Up to four characters at each end are a currency or "%". Small letters right before the digits are a name: u1, v2.
  const isLong = (end: string): boolean => end.replace(/[ ()+-]/g, '').length > 4;
  if (/^\p{Ll}+$/u.test(before) || isLong(before)) return NO_NUMBER;
  const minus = before.includes('-') || (before.includes('(') && after.includes(')'));
  const short = shortIn(minus, digits, after, locales);
  if (short !== undefined) return { ...NO_NUMBER, short };
  if (isLong(after)) return NO_NUMBER;
  const grouped = GROUPED.exec(digits);
  const plain = PLAIN.exec(digits);
  const whole = (grouped ?? plain)?.[1]?.replace(/\D/g, '');
  const fraction = grouped ? grouped[3] : plain?.[2];
  if (whole === undefined) return NO_NUMBER;                      // a time, a date, a phone number
  const found: Reading['numbers'] = [{ number: plainNumber(minus, whole, fraction) }];
  if (grouped && plain) found.push({ number: plainNumber(minus, plain[1]!, plain[2]), decimals: 3 });      // 20.000 may be 20 written with three decimals
  if (fraction?.length === 2) found.push({ number: plainNumber(minus, whole + fraction), decimals: 0 });   // 19.99 may be kept as 1999 cents
  return { numbers: found, beside: digits.length < 3 ? letters(before + after) : '', short };
}

const LONGEST = 200;                                         // the longest day with its time has 135 characters, in 250 languages
const dayName = (text: string): string => text.replace(/[,،、]$/, '').replace(/(?<!\d)0+(?=\d)/g, '');

function daysIn(shown: string): Reading['days'] {
  if (shown.length > LONGEST || !/\p{Nd}/u.test(shown)) return [];
  const text = latin(shown);
  const found: Reading['days'] = [{ name: dayName(text), time: null }];
  const times = [
    ...[...text.matchAll(TIME)].map((match) => ({ match, hour: Number(match[1]), minute: match[2]!, second: match[3], half: '' })),
    ...[...text.matchAll(DJANGO_TIME)].map((match) => ({ match, hour: match[3] ? (match[3] === 'noon' ? 12 : 0) : Number(match[1]), minute: '00', second: undefined, half: match[2] ? `${match[2]}m` : '' })),
  ];
  for (const { match, hour, minute, second, half } of times) {
    const [before, after] = [text.slice(0, match.index), text.slice(match.index + match[0].length)].map((part) => part.split(' ').filter(Boolean)) as [string[], string[]];
    const add = (day: string[], ...rest: string[][]): void => {
      if (day.some((word) => /\d/.test(word))) found.push({ name: dayName(day.join(' ')),
        time: { hour, minute, second, words: half + letters(rest.flat().join('')) } });
    };
    // Between day and time stand up to three words: "at", "a las", "오후". In Vietnamese the time comes first.
    for (let words = 0; words <= 3; words++) {
      const end = Math.max(before.length - words, 0);
      add(before.slice(0, end), before.slice(end), after);
      add(after.slice(words), before, after.slice(0, words));
    }
  }
  return found;
}

const faceOf = (at: number): string => new Date(at).toISOString().slice(0, 23);
const localFaceOf = (at: number): string => faceOf(at - new Date(at).getTimezoneOffset() * 60_000);

/** The clock faces of a moment written as 2026-12-07T09:05:00.000Z, as Postgres writes it, or as a day alone. */
function facesOf(text: string): { local: string[]; utc: string[]; zoned: boolean; moment: number | null } | null {
  const [, day, time = '00:00', second = '00', fraction = '', zone] = MOMENT.exec(text) ?? [];
  if (!day) return null;
  const face = `${day}T${time}:${second}.${fraction.slice(0, 3).padEnd(3, '0')}`;
  const asUtc = Date.parse(`${face}Z`);
  if (Number.isNaN(asUtc) || faceOf(asUtc) !== face) return null;                  // February 30
  const [sign, hours, minutes = 0, seconds = 0] = zone && zone !== 'Z' ? [zone[0] === '-' ? -1 : 1, ...zone.slice(1).match(/\d\d/g)!.map(Number)] : [0, 0];
  const moments = zone ? [asUtc - sign! * (hours! * 3600 + minutes * 60 + seconds) * 1000] : [asUtc, Date.parse(face)];
  if (zone === 'Z' && face.endsWith('T00:00:00.000')) moments.push(Date.parse(face));                      // a column of type date, as Prisma gives it
  // Without a zone it is the one of UTC, as Django keeps it in SQLite.
  return { local: [...new Set(moments.map(localFaceOf))], utc: [...new Set(moments.map(faceOf))], zoned: zone !== undefined, moment: MOMENT.exec(text)![2] ? moments[0]! : null };
}

function clockIn(text: string): Reading['clock'] {
  const faces = facesOf(text);
  if (!faces) return null;
  const [, , time, second, fraction] = MOMENT.exec(text)!;
  const length = fraction ? 20 + Math.min(fraction.length, 3) : second ? 19 : time ? 16 : 10;              // as exact as the text is
  return { face: (faces.zoned ? faces.utc[0]! : text.replace(' ', 'T')).slice(0, length), utc: faces.zoned };
}

let last: Reading | null = null;                             // the same text is often compared with many values

function read(shown: string, locales: string[]): Reading {
  const text = clean(shown), languages = locales.join();
  if (last?.text !== text || last.languages !== languages) last = { text, languages, ...numbersIn(text, locales), clock: clockIn(text), days: daysIn(text) };
  return last;
}

function formOf(value: Exclude<Scalar, null>): Form {
  const text = String(value);
  const number = NUMBER.exec(text);
  if (number) {
    const form: Form = { kind: 'number', number: plainNumber(number[1] === '-', number[2]!, number[3]), decimals: number[3]?.length ?? 0 };
    // 107.69000000000001 is what a float makes of 107.69: databases and most of what prints one stop at 15 digits.
    const short = typeof value === 'number' && !Number.isInteger(value) ? NUMBER.exec(String(Number(value.toPrecision(15)))) : null;
    if (short && short[0] !== text) form.clean = { number: plainNumber(short[1] === '-', short[2]!, short[3]), decimals: short[3]?.length ?? 0 };
    return form;
  }
  const faces = facesOf(text);
  return faces ? { kind: 'date', local: faces.local, utc: faces.utc, moment: faces.moment } : { kind: 'text', text: clean(text) };
}

const zones = new Map<string, Intl.DateTimeFormat | null>();
function formatOf(zone: string): Intl.DateTimeFormat | null {
  let format = zones.get(zone);
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch {
      format = null;
    }
    zones.set(zone, format);
  }
  return format;
}

/** Whether this names a time zone that a time can be shown in, as "Asia/Kolkata". */
export const isZone = (zone: unknown): zone is string => typeof zone === 'string' && zone !== '' && formatOf(zone) !== null;

const clockFaces = new Map<string, string>();               // `Intl` takes long beside the rest of a comparison

/** What a clock in this zone shows at that moment, as a face. */
function faceIn(zone: string, moment: number): string {
  const key = `${zone} ${moment}`;
  let face = clockFaces.get(key);
  if (face !== undefined) return face;
  const parts = Object.fromEntries(formatOf(zone)!.formatToParts(moment).map(({ type, value }) => [type, value]));
  face = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${faceOf(moment).slice(20)}`;
  if (clockFaces.size >= 100_000) clockFaces.clear();
  clockFaces.set(key, face);
  return face;
}

const DAY_FORMATS: Intl.DateTimeFormatOptions[] = [{ dateStyle: 'full' }, { dateStyle: 'long' }, { dateStyle: 'medium' }, { dateStyle: 'short' }, {},
  ...(['short', 'long'] as const).flatMap((month) => [{ month, day: 'numeric' }, { year: 'numeric', month, day: 'numeric' }] as const)];

/** How one language names days. Every day is formatted once. */
class Calendar {
  readonly days = new Map<string, string[]>();               // by name; "Dec 7" is a day of every year
  readonly halves: string[];                                 // the word for AM or PM at each hour
  readonly words: Set<string>;                               // these and the names of the months, as they stand beside a number
  private readonly names = new Map<string, Set<string>>();
  private readonly formats: Intl.DateTimeFormat[];

  private readonly isEnglish: boolean;

  constructor(language: string) {
    this.isEnglish = /^en\b/i.test(language);
    this.formats = DAY_FORMATS.map((format) => new Intl.DateTimeFormat(language, format));
    const hours = new Intl.DateTimeFormat(language, { hour: 'numeric', hour12: true });
    this.halves = Array.from({ length: 24 }, (_, hour) =>
      letters(hours.formatToParts(new Date(2026, 0, 1, hour)).find((part) => part.type === 'dayPeriod')?.value ?? ''));
    const months = (['short', 'long'] as const).map((month) => new Intl.DateTimeFormat(language, { month, day: 'numeric' }));
    this.words = new Set([...this.halves, ...months.flatMap((format) => Array.from({ length: 12 }, (_, month) => letters(format.format(new Date(2026, month, 7)))))]);
    this.words.delete('');
  }

  /** The names of a day like 2026-12-07, without leading zeros: this covers the forms with two digits. */
  namesOf(day: string): Set<string> {
    let names = this.names.get(day);
    if (!names) {
      const noon = new Date(`${day}T12:00:00`);
      const month = DJANGO_MONTHS[noon.getMonth()]!, date = noon.getDate();
      const django = this.isEnglish ? [`${month} ${date}`, `${month} ${date}, ${noon.getFullYear()}`] : [];
      names = new Set([day, ...django, ...this.formats.map((format) => format.format(noon))].map((name) => dayName(latin(clean(name)))));
      this.names.set(day, names);
      for (const name of names) this.days.set(name, [...this.days.get(name) ?? [], day]);
    }
    return names;
  }
}

const calendars = new Map<string, Calendar | null>();

function calendarsOf(locales: string[]): Calendar[] {
  return [...new Set([...locales, 'en-US'])].flatMap((locale) => {
    let calendar = calendars.get(locale);
    if (calendar === undefined) {
      try {
        calendar = new Calendar(locale.replaceAll('_', '-'));
      } catch {
        calendar = null;                                     // <html lang> can hold anything
      }
      calendars.set(locale, calendar);
    }
    return calendar ?? [];
  });
}

function sameTime({ hour, minute, second, words }: Time, face: string, known: Calendar[]): boolean {
  if (minute !== face.slice(14, 16) || (second && second !== face.slice(17, 19))) return false;
  const real = Number(face.slice(11, 13));
  const halves = known.map((calendar) => calendar.halves).filter(([half]) => half);
  if (halves.some((each) => words.includes(each[real]!))) return hour % 12 === real % 12;
  return hour === real && !halves.some((each) => each.some((half) => words.includes(half)));
}

/** `zone`: compares a moment by its clock in that zone only. */
function fits(shown: Reading, value: Exclude<Scalar, null>, locales: string[], zone?: string): boolean {
  if (!shown.text) return false;
  const form = formOf(value);
  if (zone !== undefined && (form.kind !== 'date' || form.moment === null)) return false;
  if (form.kind === 'text') return shown.text === form.text;
  if (shown.text === String(value)) return true;
  if (form.kind === 'number' && shown.short) return isShortFor(shown.short, form.number);
  if (form.kind === 'number') return [form, ...(form.clean ? [form.clean] : [])].some((one) => shown.numbers.some(({ number, decimals = one.decimals }) => number === one.number && decimals === one.decimals))
    && !(shown.beside && calendarsOf(locales).some((calendar) => calendar.words.has(shown.beside)));
  const { clock, days } = shown;
  const faces = zone === undefined ? form.local : [faceIn(zone, form.moment!)];
  if (clock && (zone === undefined ? [...form.utc, ...(clock.utc ? [] : form.local)] : clock.utc ? [] : faces).some((face) => face.startsWith(clock.face))) return true;
  const known = calendarsOf(locales);
  return days.some(({ name, time }) => faces.some((face) =>
    (!time || sameTime(time, face, known)) && known.some((calendar) => calendar.namesOf(face.slice(0, 10)).has(name))));
}

/**
 * The values that the text shows if they are rounded to the decimals that it is written with, at least two, as money has: from, to. With one, as "4.5" stars, too
 * many numbers would fit. Only for a column that is declared decimal, and only in an app of Python, as Django's converter of SQLite rounds.
 */
export function roundedFrom(text: string, locales: string[]): [from: number, to: number][] {
  const shown = read(text, locales), written = /[.,](\d+)\D*$/.exec(latin(shown.text))?.[1];
  if (!written || written.length < 2) return [];
  const half = 0.5 / 10 ** written.length, slack = (number: number): number => half + half * 1e-6 + Math.abs(number) * 1e-12;
  return shown.numbers.filter(({ number, decimals }) => decimals === undefined && (number.split('.')[1] ?? '') === written.replace(/0+$/, ''))
    .map(({ number }) => [Number(number) - slack(Number(number)), Number(number) + slack(Number(number))]);
}

/** Whether the text is this number rounded so. */
export const roundsTo = (text: string, value: Scalar, locales: string[]): boolean =>
  typeof value === 'number' && roundedFrom(text, locales).some(([from, to]) => value >= from && value <= to);

/** Whether the text shows this number only after it was rounded: to the decimals of a decimal column, or without the rest that a float has. */
export function isShownRounded(text: string, value: Scalar, locales: string[]): boolean {
  if (typeof value !== 'number') return false;
  const shown = read(text, locales), form = formOf(value);
  if (form.kind !== 'number' || shown.short || shown.text === String(value)) return false;
  const isWritten = (one: { number: string; decimals: number }): boolean => shown.numbers.some(({ number, decimals = one.decimals }) => number === one.number && decimals === one.decimals);
  return !isWritten(form) && ((form.clean !== undefined && isWritten(form.clean)) || roundsTo(text, value, locales));
}

/**
 * Whether this text on screen shows this value. Dates are written the usual ways and compared, never parsed. 57.3K shows every value that is rounded to it.
 * `zone`: Django has told that it shows times in this zone, which counts as well as the local one.
 */
export function sameValue(text: string, value: Scalar, locales: string[], zone?: string): boolean {
  if (value === null) return false;
  const shown = read(text, locales);
  return fits(shown, value, locales) || (zone !== undefined && fits(shown, value, locales, zone));
}

type Values = Set<Exclude<Scalar, null>>;
type Faces = Map<string, Map<string, Values>>;               // day, then time: 2026-12-07, 12:05

/** Finds by `sameValue` without walking through every value. */
export class ValueIndex<T> {
  private readonly items = new Map<Scalar, Set<T>>();
  private readonly texts = new Map<string, Values>();
  private readonly numbers = new Map<string, Values>();
  private sizes: Map<string, Values> | null = null;          // the same numbers by their size, once somebody asks for a shortened one
  private readonly local: Faces = new Map();
  private readonly utc: Faces = new Map();
  private readonly inZone = new Map<string, Faces>();        // by the clock of each zone that was asked for
  private readonly days: string[] = [];                      // every day seen so far, local or of a zone
  private readonly seenDays = new Set<string>();
  private readonly named = new Map<Calendar, number>();      // how many of them this language has named

  add(value: Scalar, item: T): void {
    if (value === null) return;
    const items = this.items.get(value);
    if (items) {
      items.add(item);
      return;
    }
    this.items.set(value, new Set([item]));
    this.place(value, (places, key) => {
      const values = places.get(key);
      if (values) values.add(value);
      else places.set(key, new Set([value]));
    });
  }

  delete(value: Scalar, item: T): void {
    const items = this.items.get(value);
    if (value === null || !items?.delete(item) || items.size) return;
    this.items.delete(value);
    this.place(value, (places, key) => {
      const values = places.get(key);
      if (values?.delete(value) && !values.size) places.delete(key);
    });
  }

  /**
   * Every item whose value fits, once, in no particular order. `zones`: those in which Django shows times. A value that fits by the clock of one of them counts
   * as well, for the items that `isIn` says it holds for: never one instead of the other.
   */
  find(text: string, locales: string[], zones: Iterable<string> = [], isIn: (item: T, zone: string) => boolean = () => false): T[] {
    const shown = read(text, locales);
    if (!shown.text) return [];
    const found = new Set<Exclude<Scalar, null>>(this.texts.get(shown.text));
    const check = (values: Values | undefined): void => values?.forEach((value) => { if (fits(shown, value, locales)) found.add(value); });
    for (const { number } of shown.numbers) check(this.numbers.get(number));
    if (shown.short) {
      this.sizes ??= this.bySize();
      for (const size of sizesOf(shown.short)) check(this.sizes.get(size));
    }
    this.lookIn(shown, locales, [this.utc, this.local], check, found);
    const items = new Set([...found].flatMap((value) => [...this.items.get(value)!]));
    for (const zone of zones) {
      const values = new Set<Exclude<Scalar, null>>();
      this.lookIn(shown, locales, [this.facesIn(zone)], (more) => more?.forEach((value) => { if (fits(shown, value, locales, zone)) values.add(value); }), null);
      for (const value of values) for (const item of this.items.get(value)!) if (isIn(item, zone)) items.add(item);
    }
    return [...items];
  }

  /** The moments by the clock of this zone, from the first time that it is asked for. */
  private facesIn(zone: string): Faces {
    let faces = this.inZone.get(zone);
    if (!faces) {
      this.inZone.set(zone, faces = new Map());
      for (const value of this.items.keys()) this.placeIn(zone, faces, value as Exclude<Scalar, null>, (places, key) => {
        const values = places.get(key);
        if (values) values.add(value as Exclude<Scalar, null>);
        else places.set(key, new Set([value as Exclude<Scalar, null>]));
      });
    }
    return faces;
  }

  /**
   * Shows to `check` the values whose day and time the text may name. `maps`: by UTC and by the local time, or by the clock of a zone alone. `found`: takes the
   * values of a day that is named without a time as they are; null: they are checked too.
   */
  private lookIn(shown: Reading, locales: string[], maps: Faces[], check: (values: Values | undefined) => void, found: Values | null): void {
    const [byUtc, byClock] = maps.length > 1 ? maps as [Faces, Faces] : [undefined, maps[0]!];
    const all = (times: Map<string, Values> | undefined): void => times?.forEach((values) => { if (found) values.forEach((value) => found.add(value)); else check(values); });
    if (shown.clock) {
      const [day, time] = shown.clock.face.split('T');
      for (const faces of shown.clock.utc ? (byUtc ? [byUtc] : []) : [byUtc, byClock]) {
        if (time) check(faces?.get(day!)?.get(time.slice(0, 5)));
        else all(faces?.get(day!));
      }
    }
    if (shown.days.length && this.days.length) for (const calendar of calendarsOf(locales)) {
      for (let i = this.named.get(calendar) ?? 0; i < this.days.length; i++) calendar.namesOf(this.days[i]!);
      this.named.set(calendar, this.days.length);
      for (const { name, time } of shown.days) for (const day of calendar.days.get(name) ?? []) {
        const times = byClock.get(day);
        if (!time) all(times);
        else for (const hour of [time.hour, (time.hour + 12) % 24]) check(times?.get(`${String(hour).padStart(2, '0')}:${time.minute}`));
      }
    }
  }

  private bySize(): Map<string, Values> {
    const sizes = new Map<string, Values>();
    for (const [number, values] of this.numbers) {
      const size = sizeOf(number), same = sizes.get(size);
      if (same) values.forEach((value) => same.add(value));
      else sizes.set(size, new Set(values));
    }
    return sizes;
  }

  /** Calls back for every place where this value is looked for. */
  private place(value: Exclude<Scalar, null>, each: (places: Map<string, Values>, key: string) => void): void {
    const form = formOf(value);
    if (form.kind === 'number') each(this.numbers, form.number);
    if (form.kind === 'number' && form.clean) each(this.numbers, form.clean.number);
    if (form.kind === 'number' && this.sizes) each(this.sizes, sizeOf(form.number));
    if (form.kind === 'text') each(this.texts, form.text);
    if (form.kind !== 'date') return;
    for (const [faces, places] of [[form.local, this.local], [form.utc, this.utc]] as const) for (const face of faces) this.placeAt(places, face, places === this.local, each);
    for (const [zone, places] of this.inZone) this.placeIn(zone, places, value, each);
  }

  private placeIn(zone: string, places: Faces, value: Exclude<Scalar, null>, each: (places: Map<string, Values>, key: string) => void): void {
    const form = formOf(value);
    if (form.kind === 'date' && form.moment !== null) this.placeAt(places, faceIn(zone, form.moment), true, each);
  }

  private placeAt(places: Faces, face: string, isNamed: boolean, each: (places: Map<string, Values>, key: string) => void): void {
    const day = face.slice(0, 10);
    let times = places.get(day);
    if (!times) places.set(day, times = new Map());
    if (isNamed && !this.seenDays.has(day)) {
      this.seenDays.add(day);
      this.days.push(day);
    }
    each(times, face.slice(11, 16));
  }
}
