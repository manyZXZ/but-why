import type { Scalar } from '../shared/protocol.js';

export const TIMES = new Set(['timestamptz', 'timestamp', 'date', 'time', 'timetz']);
const WHOLE = new Set(['int2', 'int4', 'int8', 'oid']);
const AS_IS = new Set(['text', 'varchar', 'citext', 'name', 'enum']);
/** Types that `storedText` brings to one form. */
const HAS_ONE_FORM = new Set([...WHOLE, ...AS_IS, 'numeric', 'float4', 'float8', 'bool', 'bpchar', 'inet', 'uuid', 'timestamp', 'timestamptz', 'date']);

/**
 * Whether Postgres holds what was written, in the form of `storedText`. It rewrites money and time in ways of its own,
 * and it rounds a `numeric` to the digits of the column. The catalog does not have those; most hold cents.
 */
export function isKeptAs(value: Scalar | undefined, type: string): boolean {
  return value === null || HAS_ONE_FORM.has(type) && !(type === 'numeric' && /\.\d{3}/.test(storedText(value ?? null, type) ?? ''));
}

/** A value as Postgres holds it, in one form. Undefined: it cannot be told. Never throws. */
export function storedText(value: Scalar, type: string, timeZone?: string | null): string | null | undefined {
  if (value === null) return null;
  const text = String(value);
  if (WHOLE.has(type)) return /^\s*[+-]?\d+\s*$/.test(text) ? decimal(text) : undefined;
  switch (type) {
    case 'numeric': return decimal(text);
    case 'float4': case 'float8': return float(text, type === 'float4');
    case 'bool': return /^\s*(t|tr|tru|true|y|ye|yes|on|1)\s*$/i.test(text) ? 'true' : /^\s*(f|fa|fal|fals|false|n|no|of|off|0)\s*$/i.test(text) ? 'false' : undefined;
    case 'bpchar': return text.replace(/ +$/, '');
    case 'inet': return text.trim().toLowerCase().replace(text.includes(':') ? /\/128$/ : /\/32$/, '');
    case 'uuid': return uuid(text);
    case 'date': case 'timestamp': case 'timestamptz': return moment(text, type, timeZone ?? null);
    // To the millisecond as well. Prisma gives it as a moment on 1 January 1970.
    case 'time': return text.replace(/^1970-01-01T(.*)Z$/, '$1').replace(/(\.\d{3})\d+$/, '$1').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    case 'json': case 'jsonb': return undefined;             // the app sees the parsed value
    default: return text;
  }
}

/** Plain digits, without an exponent and without zeros at the ends. */
function decimal(text: string): string | undefined {
  if (/^\s*(nan|[+-]?inf(inity)?)\s*$/i.test(text)) return special(text);
  const [, sign, whole = '', rest = '', exponent = '0'] = /^\s*([+-]?)(\d*)\.?(\d*)(?:e([+-]?\d+))?\s*$/i.exec(text) ?? [];
  const shift = Number(exponent), digits = whole + rest;
  if (!digits || Math.abs(shift) > 1000) return undefined;
  const point = whole.length + shift;
  const all = '0'.repeat(Math.max(0, -point)) + digits + '0'.repeat(Math.max(0, point - digits.length));
  const at = Math.max(0, point);
  const left = all.slice(0, at).replace(/^0+/, '') || '0', right = all.slice(at).replace(/0+$/, '');
  const plain = right ? `${left}.${right}` : left;
  return sign === '-' && plain !== '0' ? `-${plain}` : plain;
}

const special = (text: string) => /nan/i.test(text) ? 'NaN' : text.includes('-') ? '-Infinity' : 'Infinity';

function float(text: string, single: boolean): string | undefined {
  if (/^\s*(nan|[+-]?inf(inity)?)\s*$/i.test(text)) return special(text);
  if (!/^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(text)) return undefined;
  // Prisma 5 and 6 keep only so many digits, when they read and when they write.
  return String(single ? rounded(Math.fround(Number(text)), 7) : rounded(Number(text), 16));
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

const MOMENT = /^\s*(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d)(?::(\d\d)(?:\.(\d+))?)?)?\s*(?:(Z)|([+-])(\d\d)(?::?(\d\d))?(?::?(\d\d))?)?\s*$/i;

/** To the millisecond. `date` and `timestamp`: what stands before the time zone. `timestamptz`: the moment in UTC. */
function moment(text: string, type: string, timeZone: string | null): string | undefined {
  if (/^\s*[+-]?infinity\s*$/i.test(text)) return text.includes('-') ? '-infinity' : 'infinity';
  const match = MOMENT.exec(text);
  if (!match) return undefined;
  const [, day = '', clock = '00:00', seconds = '00', fraction = '', utc, sign, hours, minutes = '0', rest = '0'] = match;
  const written = Date.parse(`${day}T${clock}:${seconds}.${fraction.padEnd(3, '0').slice(0, 3)}Z`);
  if (Number.isNaN(written)) return undefined;
  if (type === 'date') return day;
  if (type === 'timestamp') return new Date(written).toISOString().replace('T', ' ').slice(0, -1);
  if (timeZone !== null) return inZone(written, timeZone);
  if (!utc && !sign) return undefined;
  const offset = Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(rest);
  return new Date(written - (sign === '-' ? -offset : offset) * 1000).toISOString();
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
