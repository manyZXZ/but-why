import type { CatalogColumn, Scalar, ValueForm } from '../shared/protocol.js';

const WHOLE = new Set(['int2', 'int4', 'int8', 'oid']);
const NUMBERS = new Set([...WHOLE, 'numeric', 'float4', 'float8', 'float']);              // `float`: of MySQL, which shows one digit less than `float4`
const TEXTS = new Set(['text', 'varchar', 'citext']);
/** Of SQLite, where a column takes every value. `any` makes a number of a text that looks like one, `blob` changes nothing. */
const LOOSE = new Set(['any', 'blob']);
/** Types whose texts `storedText` brings to one form. Postgres rewrites the others, like money and MAC addresses, in ways of its own. */
const HAS_ONE_FORM = new Set([...NUMBERS, ...TEXTS, ...LOOSE, 'enum', 'bool', 'bpchar', 'year', 'inet', 'uuid', 'timestamp', 'timestamptz', 'date', 'time']);
/** A text that a trigger may well have written in another way, for example in small letters. */
export const isText = (type: string): boolean => TEXTS.has(type) || type === 'bpchar';
const PLAIN_ADDRESS = /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){3}(\/[1-9]?\d)?$/;

/** A date of the app as the tool notes it. What MySQL gets, and writes into a text, looks different. */
export const IS_DATE = /^\d{4,}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d$/;

const isWhole = (value: Scalar) => /^\s*[+-]?\d+\s*$/.test(String(value));
const digitsOf = (value: Scalar) => String(value).replace(/e[^]*$/i, '').replace(/^[^1-9]+|\D/g, '').length;
/** SQLite keeps whole numbers of 64 bits, and 15 digits of any other number that it reads from a text. */
const isCut = (text: string) => digitsOf(text) > 15 && decimal(text) !== undefined && !(isWhole(text) && BigInt.asIntN(64, BigInt(text)) === BigInt(text));

/** SQLite makes 0 or infinity of most of them. */
const HAS_LONG_EXPONENT = /^\s*[+-]?[\d.]+e[+-]?\d{3,}\s*$/i;

/** What `models` calls these forms, where a type would stand. */
export const formOf = (type: string): ValueForm | undefined => (type === 'flag' || type === 'seconds' || type === 'ms' ? type : undefined);

/** What the code makes of what the database holds. Undefined: that is no such number. */
export function inForm(stored: Scalar, form: ValueForm | undefined): Scalar | undefined {
  if (!form || stored === null) return stored;
  if (form === 'flag') return Number(stored) === 1;
  const date = new Date(Number(stored) * (form === 'seconds' ? 1_000 : 1));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** The other way round. */
export const outOfForm = (value: Scalar, form: string): Scalar =>
  (form === 'seconds' ? Date.parse(String(value)) / 1_000 : form === 'ms' ? Date.parse(String(value)) : value);

/** What a column holds after `value` was written into it, in the form of `storedText`. Undefined: it cannot be told. */
export function heldText(value: Scalar, { type, modifier = -1 }: Pick<CatalogColumn, 'type' | 'modifier'>, timeZone?: string | null): string | null | undefined {
  if (value !== null && (!HAS_ONE_FORM.has(type) || type === 'inet' && !PLAIN_ADDRESS.test(String(value)))) return undefined;
  // MySQL makes 2005 of 5, and rounds in a way of its own for a FLOAT(7, 3).
  if (value !== null && (type === 'year' && !(Number(value) > 1900) || /^float8?$/.test(type) && modifier >= 0)) return undefined;
  if (type === 'any' && typeof value === 'string' && (isCut(value) || HAS_LONG_EXPONENT.test(value))) return undefined;
  return storedText(value, type, timeZone, modifier);
}

/** Whether a cast leaves a value as it is on its way into a column of this type. One between kinds of time, for example, goes through the time zone of the session. */
export function isPlainCast(cast: string, value: Scalar, type: string): boolean {
  if (value === null || cast === type || type === 'enum' || TEXTS.has(cast)) return true;
  if (LOOSE.has(type) ? amountOf(value) === undefined || type === 'blob' && typeof value === 'string' : !NUMBERS.has(type)) return false;
  if (WHOLE.has(cast)) return isWhole(value);
  // A float becomes a number with so many digits.
  return cast === 'numeric' || cast === 'float8' && digitsOf(value) <= 15 || cast === 'float4' && type !== 'float8' && digitsOf(value) <= 6;
}

/** A number that is added. Undefined: it is something else, like a time or the key of a JSON object. */
export function amountOf(value: unknown): number | undefined {
  const isNumber = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '');
  return isNumber && Number.isFinite(Number(value)) ? Number(value) : undefined;
}

/** Whether a column holds this amount as it is. If it rounds it, nobody knows the sum. */
export const isExact = (amount: number, column: Pick<CatalogColumn, 'type' | 'modifier'>): boolean => Number(heldText(amount, column) ?? NaN) === amount;

/** Whether JavaScript has rounded this number, because it is longer than its own can be. */
export function isRounded(value: Scalar, type: string): boolean {
  return type === 'int8' || LOOSE.has(type) && Number.isInteger(value) ? !Number.isSafeInteger(Number(value)) : type === 'numeric' && digitsOf(value) > 15;
}

/** A value as Postgres holds it, in one form. `modifier`: of the column it is written into. Undefined: it cannot be told. Never throws. */
export function storedText(value: Scalar, type: string, timeZone?: string | null, modifier = -1): string | null | undefined {
  const isJson = type === 'json' || type === 'jsonb';        // the app sees the parsed value, and SQL's null looks like the one of JSON
  if (value === null || isJson) return isJson ? undefined : null;
  const text = String(LOOSE.has(type) && typeof value === 'boolean' ? Number(value) : value);
  // Postgres makes another number of a negative oid.
  if (WHOLE.has(type)) return typeof value === 'boolean' ? String(Number(value)) : isWhole(text) && !(type === 'oid' && text.includes('-')) ? decimal(text) : undefined;
  switch (type) {
    case 'numeric': return modifier < 0 ? decimal(text) : toScale(decimal(text), modifier - 4 << 21 >> 21);
    case 'float4': case 'float8': case 'float': return float(text, type);
    case 'year': return decimal(text);
    case 'bool': return /^\s*(t|tr|tru|true|y|ye|yes|on|1)\s*$/i.test(text) ? 'true' : /^\s*(f|fa|fal|fals|false|n|no|of|off|0)\s*$/i.test(text) ? 'false' : undefined;
    case 'varchar': return modifier < 0 ? text : [...text].slice(0, modifier - 4).join('');       // only blanks can be too many
    case 'bpchar': return text.replace(/ +$/, '');
    case 'inet': return text.trim().toLowerCase().replace(text.includes(':') ? /\/128$/ : /\/32$/, '');
    case 'uuid': return uuid(text);
    case 'date': case 'timestamp': case 'timestamptz': return moment(text, type, timeZone ?? null, modifier);
    case 'time': return clockTime(text, modifier);
    case 'any': return loose(text);
    case 'blob': return typeof value === 'number' ? loose(text) : text;
    default: return text;
  }
}

/** Plain digits, without an exponent and without zeros at the ends. */
function decimal(text: string): string | undefined {
  if (/^\s*(nan|[+-]?inf(inity)?)\s*$/i.test(text)) return special(text);
  const [, sign, whole = '', rest = '', exponent = '0'] = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?\s*$/i.exec(text) ?? [];
  const shift = Number(exponent), digits = whole + rest;
  if (!digits || Math.abs(shift) > 1000) return undefined;
  const point = whole.length + shift;
  const all = '0'.repeat(Math.max(0, -point)) + digits + '0'.repeat(Math.max(0, point - digits.length));
  const at = Math.max(0, point);
  const left = all.slice(0, at).replace(/^0+/, '') || '0', right = all.slice(at).replace(/0+$/, '');
  const plain = right ? `${left}.${right}` : left;
  return sign === '-' && plain !== '0' ? `-${plain}` : plain;
}

const loose = (text: string): string => /\d/.test(text) ? decimal(text) ?? text : text;

/** Rounds what `decimal` gives to so many places, the half away from zero. Below zero: to tens, hundreds and so on. */
function toScale(plain: string | undefined, scale: number): string | undefined {
  const [, sign = '', whole = '', rest = ''] = /^(-?)(\d+)\.?(\d*)$/.exec(plain ?? '') ?? [];
  const extra = rest.length - scale;
  if (!whole || extra <= 0) return plain;
  const unit = 10n ** BigInt(extra);
  return decimal(`${sign}${(BigInt(whole + rest) + unit / 2n) / unit}e${-scale}`);
}

const special = (text: string) => /nan/i.test(text) ? 'NaN' : text.includes('-') ? '-Infinity' : 'Infinity';

function float(text: string, type: string): string | undefined {
  if (/^\s*(nan|[+-]?inf(inity)?)\s*$/i.test(text)) return special(text);
  if (!/^\s*[+-]?(\d+(?:\.\d*)?|\.\d+)(e[+-]?\d+)?\s*$/i.test(text)) return undefined;
  // Prisma 5 and 6 keep only so many digits, when they read and when they write.
  return String(type === 'float8' ? rounded(Number(text), 16) : rounded(Math.fround(Number(text)), type === 'float' ? 6 : 7));
}

/** Rounds as they do: what lies exactly in the middle goes to the even digit. JavaScript would take it up. */
function rounded(value: number, digits: number): number {
  const [, start, exponent] = new RegExp(`^(-?\\d\\.\\d{${digits - 2}}[02468])50*(e.*)$`).exec(value.toExponential(100)) ?? [];
  return Number(start ? start + exponent : value.toExponential(digits - 1));
}

function uuid(text: string): string | undefined {
  const digits = text.trim().toLowerCase().replace(/^\{(.*)\}$/, '$1').replaceAll('-', '');
  return /^[\da-f]{32}$/.test(digits) ? digits.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5') : undefined;
}

const START = Date.UTC(2000, 0, 1);                          // where Postgres starts to count
const DAY = 86_400_000;

/** The milliseconds of a part of a second, rounded to the digits of the column. The half goes away from the start of Postgres's count. */
function millis(fraction: string, modifier: number, isBefore = false): number {
  const digits = modifier >= 10 ? modifier - 10 : modifier < -1 ? -2 - modifier : modifier;
  if (modifier < -1) return Number(fraction.slice(0, Math.min(digits, 3)).padEnd(3, '0'));
  const exact = Number(`0.${fraction}`) * 1e6, unit = 10 ** (6 - (digits < 0 ? 6 : digits));
  const micros = exact % 1 === 0.5 ? 2 * Math.round(exact / 2) : Math.round(exact);              // C's rint
  return Math.floor((isBefore && modifier < 10 ? Math.ceil(micros / unit - 0.5) : Math.floor(micros / unit + 0.5)) * unit / 1000);
}

const MOMENT = /^\s*(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d)(?::(\d\d)(?:\.(\d+))?)?)?\s*(?:(Z)|([+-])(\d\d)(?::?(\d\d))?(?::?(\d\d))?)?\s*$/i;

/** To the millisecond. `date` and `timestamp`: what stands before the time zone. `timestamptz`: the moment in UTC. */
function moment(text: string, type: string, timeZone: string | null, modifier: number): string | undefined {
  if (/^\s*[+-]?infinity\s*$/i.test(text)) return text.includes('-') ? '-infinity' : 'infinity';
  const match = MOMENT.exec(text);
  if (!match) return undefined;
  const [, day = '', clock = '00:00', seconds = '00', fraction = '', utc, sign, hours, minutes = '0', rest = '0'] = match;
  const second = Date.parse(`${day}T${clock}:${seconds}Z`);
  if (Number.isNaN(second)) return undefined;
  if (type === 'date') return modifier < 10 ? day : new Date(second + millis(fraction, modifier)).toISOString().slice(0, 10);     // MySQL first rounds to a second
  const offset = type === 'timestamp' || timeZone !== null ? 0 : (Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(rest)) * (sign === '-' ? -1000 : 1000);
  const written = second - offset + millis(fraction, modifier, second - offset < START);
  if (type === 'timestamp') return new Date(written).toISOString().replace('T', ' ').slice(0, -1);
  if (timeZone !== null) return inZone(written, timeZone);
  return utc || sign ? new Date(written).toISOString() : undefined;
}

// Prisma gives a time as a moment on 1 January 1970.
const CLOCK = /^\s*(?:\d{4}-\d\d-\d\dT(?=.*Z$))?(\d?\d):([0-5]\d)(?::([0-5]\d)(?:\.(\d+))?)?Z?\s*$/;

/** To the millisecond, without zeros at the end. */
function clockTime(text: string, modifier: number): string | undefined {
  const match = CLOCK.exec(text);
  if (!match) return undefined;
  const [, hours, minutes, seconds = '0', fraction = ''] = match;
  const at = ((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000 + millis(fraction, modifier);
  if (at >= DAY) return at === DAY ? '24:00:00' : undefined;
  return new Date(at).toISOString().slice(11, -1).replace(/\.?0+$/, '');
}

/** A TIME of MySQL as Python prints it, which takes it for a length of time: `8:30:00`. Null: it is no time of a day. Any other one has no cell, see `clockTime`. */
export function lengthText(value: Scalar): string | null {
  const [, clock, fraction = ''] = /^(?=\d\d:)0?(\d{1,2}:\d\d:\d\d)(?:\.(\d{1,6}))?$/.exec(String(value)) ?? [];
  return clock === undefined ? null : Number(fraction) ? `${clock}.${fraction.padEnd(6, '0')}` : clock;
}

const clocks = new Map<string, Intl.DateTimeFormat | null>();

function clockOf(timeZone: string): Intl.DateTimeFormat | null {
  if (!clocks.has(timeZone)) {
    try {
      clocks.set(timeZone, new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    } catch {
      clocks.set(timeZone, null);
    }
  }
  return clocks.get(timeZone) ?? null;
}

/** The moment at which clocks in this zone show `written`, a clock time given as if it were UTC. */
function inZone(written: number, timeZone: string): string | undefined {
  const clock = clockOf(timeZone);
  if (!clock) return undefined;
  const whole = Math.floor(written / 1000) * 1000;
  const shown = (at: number) => Date.parse(`${clock.format(at).replace(' ', 'T')}Z`);
  const guess = whole - (shown(whole) - whole), at = whole - (shown(guess) - guess) + (written - whole);
  return Number.isNaN(at) ? undefined : new Date(at).toISOString();
}
