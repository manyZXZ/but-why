// Reads the documents that the driver sends and gets from their bytes. So nothing of the app runs a second time (`toBSON`, a getter), and
// what is told is what the server has, however the app wants its numbers and dates.
import type { DocValue } from '../shared/docs.js';

/** A value in some bytes. `at`: where it begins, behind its name. `end`: the first byte behind it. */
export interface Raw { bytes: Buffer; type: number; at: number; end: number }
/** How much may still be told: values, and characters of texts. */
export interface Budget { values: number; characters: number }

const LONGEST = 2_000;                                       // characters of a text
const DEEPEST = 12;
export const budget = (values = 20_000): Budget => ({ values, characters: 1_000_000 });

const DOUBLE = 1, TEXT = 2, DOCUMENT = 3, LIST = 4, BINARY = 5, UNDEFINED = 6, OBJECT_ID = 7, BOOLEAN = 8, DATE = 9, NULL = 10, REGEX = 11, POINTER = 12,
  CODE = 13, SYMBOL = 14, SCOPED_CODE = 15, INT = 16, TIMESTAMP = 17, LONG = 18, DECIMAL = 19;
const FIXED = new Map([[DOUBLE, 8], [UNDEFINED, 0], [OBJECT_ID, 12], [BOOLEAN, 1], [DATE, 8], [NULL, 0], [INT, 4], [TIMESTAMP, 8], [LONG, 8], [DECIMAL, 16], [255, 0], [127, 0]]);
const omitted = (): DocValue => ({ omitted: true });

export const isDocument = (raw: Raw | undefined): raw is Raw => raw?.type === DOCUMENT;
export const isList = (raw: Raw | undefined): raw is Raw => raw?.type === LIST;

/** The library of the driver may work with plain `Uint8Array`s. */
export const bufferOf = (bytes: Uint8Array): Buffer => (Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));

export function documentAt(bytes: Buffer, at = 0): Raw {
  const end = at + bytes.readInt32LE(at);
  if (end > bytes.length || end < at + 5) throw new RangeError('A document of MongoDB is cut off');
  return { bytes, type: DOCUMENT, at, end };
}

function endOf(bytes: Buffer, type: number, at: number): number {
  const fixed = FIXED.get(type);
  if (fixed !== undefined) return at + fixed;
  switch (type) {
    case TEXT: case CODE: case SYMBOL: return at + 4 + bytes.readInt32LE(at);
    case DOCUMENT: case LIST: case SCOPED_CODE: return at + bytes.readInt32LE(at);
    case BINARY: return at + 5 + bytes.readInt32LE(at);
    case POINTER: return at + 16 + bytes.readInt32LE(at);
    case REGEX: return bytes.indexOf(0, bytes.indexOf(0, at) + 1) + 1;
    default: throw new RangeError(`MongoDB has a type ${type} that is not known here`);
  }
}

/** The fields of a document or the elements of a list, in their order. */
export function* fieldsOf({ bytes, at, end }: Raw): Generator<[name: string, value: Raw]> {
  for (let next = at + 4; next < end - 1;) {
    const type = bytes[next]!, stop = bytes.indexOf(0, next + 1), start = stop + 1;
    const value = { bytes, type, at: start, end: endOf(bytes, type, start) };
    if (stop < 0 || value.end > end || value.end < start) throw new RangeError('A document of MongoDB cannot be read');
    yield [bytes.toString('utf8', next + 1, stop), value];
    next = value.end;
  }
}

export function fieldOf(raw: Raw | undefined, name: string): Raw | undefined {
  if (isDocument(raw)) for (const [field, value] of fieldsOf(raw)) if (field === name) return value;
  return undefined;
}

export const elementsOf = (raw: Raw | undefined): Raw[] => (isList(raw) ? Array.from(fieldsOf(raw), ([, value]) => value) : []);

/** Whatever a server means by a number. */
export function numberOf(raw: Raw | undefined): number | null {
  if (raw?.type === INT) return raw.bytes.readInt32LE(raw.at);
  if (raw?.type === DOUBLE) return raw.bytes.readDoubleLE(raw.at);
  return raw?.type === LONG ? Number(raw.bytes.readBigInt64LE(raw.at)) : null;
}
export const textOf = (raw: Raw | undefined): string | null => (raw?.type === TEXT ? raw.bytes.toString('utf8', raw.at + 4, raw.end - 1) : null);
/** As the server reads an option: also a number stands for yes or no. */
export const isYes = (raw: Raw | undefined): boolean => (raw?.type === BOOLEAN ? raw.bytes[raw.at] === 1 : Boolean(numberOf(raw)));

/** A value that can be one side of an equality without a second meaning: no document, list, regular expression or `null`. */
export const isScalar = (raw: Raw | undefined): raw is Raw => [DOUBLE, TEXT, OBJECT_ID, BOOLEAN, DATE, INT, TIMESTAMP, LONG, DECIMAL].includes(raw?.type ?? 0) || isUuid(raw);
export const isText = (raw: Raw | undefined): boolean => raw?.type === TEXT;
const isUuid = (raw: Raw | undefined): boolean => raw?.type === BINARY && raw.bytes[raw.at + 4] === 4 && raw.end - raw.at === 21;

export const isSame = (a: Raw, b: Raw): boolean => a.type === b.type && a.bytes.subarray(a.at, a.end).equals(b.bytes.subarray(b.at, b.end));

/** The value as the collector takes it. What is too much for `left` or too deep is not there half, only its place is told. */
export function valueOf(raw: Raw, left: Budget, depth = 0): DocValue {
  const { bytes, type, at, end } = raw;
  switch (type) {
    case DOUBLE: {
      const number = bytes.readDoubleLE(at);
      return Number.isFinite(number) ? number : { is: 'double', as: String(number) };
    }
    case TEXT: case SYMBOL: {
      if (end - at > LONGEST * 4 + 5) return omitted();
      const text = bytes.toString('utf8', at + 4, end - 1);
      if (text.length > LONGEST || text.length > left.characters) return omitted();
      left.characters -= text.length;
      return text;
    }
    case DOCUMENT: case LIST: return containerOf(raw, left, depth);
    case BINARY: return isUuid(raw) ? { is: 'uuid', as: bytes.toString('hex', at + 5, end).replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-') } : omitted();
    case OBJECT_ID: return { is: 'objectId', as: bytes.toString('hex', at, end) };
    case BOOLEAN: return bytes[at] === 1;
    case DATE: {
      const date = new Date(Number(bytes.readBigInt64LE(at)));
      return Number.isNaN(date.getTime()) ? omitted() : { is: 'date', as: date.toISOString() };
    }
    case UNDEFINED: case NULL: return null;
    case REGEX: {
      const [source = '', flags = ''] = bytes.toString('utf8', at, end - 1).split('\0');
      return source.length > LONGEST ? omitted() : { is: 'regex', as: `/${source}/${flags}` };
    }
    case INT: return bytes.readInt32LE(at);
    case TIMESTAMP: return { is: 'timestamp', as: String(bytes.readBigUInt64LE(at)) };
    case LONG: {
      const long = bytes.readBigInt64LE(at), number = Number(long);
      return Number.isSafeInteger(number) ? number : { is: 'long', as: String(long) };
    }
    case DECIMAL: return { is: 'decimal', as: decimalText(bytes, at) };
    default: return omitted();
  }
}

function containerOf(raw: Raw, left: Budget, depth: number): DocValue {
  if (depth >= DEEPEST) return omitted();
  const fields: [string, Raw][] = [];
  for (const field of fieldsOf(raw)) if (fields.push(field) > left.values) return omitted();
  left.values -= fields.length;
  if (raw.type === LIST) return { list: fields.map(([, value]) => valueOf(value, left, depth + 1)) };
  const doc: Record<string, DocValue> = Object.create(null);  // a field can be called `__proto__`
  for (const [name, value] of fields) doc[name] = valueOf(value, left, depth + 1);
  return { doc };
}

/** The text that the driver makes of it, so what `toString()` gives the app. */
function decimalText(bytes: Buffer, at: number): string {
  const low = bytes.readBigUInt64LE(at), high = bytes.readBigUInt64LE(at + 8), sign = high >> 63n ? '-' : '';
  const special = (high >> 58n) & 31n;
  if (special === 31n) return 'NaN';
  if (special === 30n) return `${sign}Infinity`;
  // With these two bits the number has more digits than the type allows, and counts as zero.
  const isLarge = ((high >> 61n) & 3n) === 3n, exponent = Number((high >> (isLarge ? 47n : 49n)) & 0x3fffn) - 6176;
  const number = isLarge ? 0n : ((high & 0x1ffffffffffffn) << 64n) | low;
  const digits = String(number >= 10n ** 34n ? 0n : number), scientific = digits.length - 1 + exponent;
  if (scientific >= 34 || scientific <= -7 || exponent > 0) {
    const rest = digits.slice(1);
    return `${sign}${digits[0]}${rest && `.${rest}`}E${scientific < 0 ? '' : '+'}${scientific}`;
  }
  if (exponent === 0) return sign + digits;
  const whole = digits.length + exponent;
  return whole > 0 ? `${sign}${digits.slice(0, whole)}.${digits.slice(whole)}` : `${sign}0.${'0'.repeat(-whole)}${digits}`;
}
