import type { Scalar } from '../shared/protocol.js';
import { isShortened, sameValue } from '../shared/value.js';
import { plainText } from './markup.js';

/** A value as code writes it. `at` and `end` are places in the file. */
export interface Literal { kind: 'text' | 'string' | 'number';   // text: between two tags
  at: number; end: number; value: Scalar;
  key: string | null;                                        // the name before it: `price: 5`, `price = 5`, `price={5}`
  whole: boolean }                                           // text: nothing else stands between the two tags

const TOKEN = /\/\*[^]*?(?:\*\/|$)|<!--[^]*?(?:-->|$)|(?<!:)\/\/[^\n]*|(["'])((?:\\.|(?!\1)[^\\\n])*)\1|`((?:\\.|[^\\`])*)`|(?<![\w$.#])(-?(?:\d[\d_]*(?:\.\d[\d_]*)?(?:e[+-]?\d+)?|\.\d+))n?(?![\w$])/gi;
const KEY = /([\w$-]+)["']?\s*(?:\??:|(?<![=!<>])=)\s*\{?\s*$/, TYPED = /([\w$]+)\s*\??:\s*[\w$<>[\]|. ]+(?<![=!<>])=\s*$/;
const NUMERIC = /^-?\d[\d_]*(?:\.\d+)?$/, DATE = /^\d{4}-\d\d-\d\d/;
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r' };

const unescaped = (text: string): string => text.replace(/\\(?:u\{?([\da-f]{4,6})\}?|x([\da-f]{2})|(.))/gis, (_, long?: string, short?: string, letter?: string) =>
  (long ?? short ? String.fromCodePoint(Math.min(parseInt((long ?? short)!, 16), 0x10ffff)) : ESCAPES[letter!] ?? letter!));
/** Its digits without the zeros at both ends: 1.500, 1500 and 1.5 are the same here. */
const digitsOf = (text: string): string => text.replace(/\D/g, '').replace(/^0+|0+$/g, '');
const keyBefore = (text: string, at: number): string | null => {
  const before = text.slice(Math.max(0, at - 80), at);
  return (TYPED.exec(before) ?? KEY.exec(before))?.[1] ?? null;
};

/** Finds the value on screen in code. `whole`: all of the text that it is a part of. */
export class Wanted {
  readonly isNumber: boolean;
  readonly digits: string;
  private readonly plain: string;
  private readonly whole: string;
  private readonly inText: RegExp;
  private readonly isShort: boolean;
  private readonly quick: RegExp;

  constructor(readonly shown: string, whole: string, private readonly locales: string[]) {
    this.plain = plainText(shown);
    this.whole = plainText(whole);
    this.digits = digitsOf(shown);
    this.isNumber = /\d/.test(shown) && !/\p{L}{4}.*\p{L}{4}/su.test(shown);
    this.isShort = isShortened(shown, locales);
    const words = this.plain.split(' ').map((word) => word.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'));
    this.inText = new RegExp(`(?<![\\p{L}\\p{N}]|\\d[.,])${words.join('(?:\\s|&nbsp;|&#160;)+')}(?![\\p{L}\\p{N}]|[.,]\\d)`, 'gu');
    const inCode = this.digits ? [...(this.isShort ? this.digits.slice(0, 2) : this.digits)].join('[_.]?') : null;
    this.quick = new RegExp([words[0]!, ...(inCode ? [inCode] : []), ...(this.isNumber && /\d{4}|\d\D+\d/.test(shown) ? ['\\d{4}-\\d\\d-\\d\\d'] : [])].join('|'), 'u');
  }

  /** Whether it is worth looking closer at this file. */
  mayBeIn(text: string): boolean {
    return this.quick.test(text);
  }

  /** Where it stands in a text that a person wrote for the page. */
  placesIn(text: string): { at: number; end: number }[] {
    return [...text.matchAll(this.inText)].map(({ index, 0: found }) => ({ at: index, end: index + found.length }));
  }

  isAll(text: string): boolean {
    return plainText(text) === this.whole;
  }

  is(value: Scalar): boolean {
    if (typeof value === 'string') {
      const text = value.replace(/\s+/g, ' ').trim();
      if (text !== '' && (text === this.plain || text === this.whole)) return true;
      if (!this.isNumber || !(NUMERIC.test(text) || DATE.test(text))) return false;
      return this.is(NUMERIC.test(text) ? Number(text.replace(/_/g, '')) : null) || (DATE.test(text) && sameValue(this.shown, text, this.locales));
    }
    if (typeof value !== 'number' || !this.isNumber) return false;
    const digits = digitsOf(String(value));
    return (this.isShort ? digits.startsWith(this.digits.slice(0, 1)) : digits === this.digits) && sameValue(this.shown, value, this.locales);
  }
}

/** The texts, strings and numbers in this stretch of code that are the wanted value. `hasMarkup`: it can hold elements, as JSX does. 'tags': only in its strings, as
 *  Python does, where a brace is the border of no text: between the `}` of one f-string and the `{` of the next stands code. */
export function literalsIn(text: string, wanted: Wanted, hasMarkup: boolean | 'tags', from = 0, to = text.length): Literal[] {
  const code = text.slice(from, to), found: Literal[] = [], texts: { at: number; end: number }[] = [];
  if (hasMarkup) {
    for (const { at, end } of wanted.placesIn(code)) {
      const braces = hasMarkup !== 'tags';
      const start = Math.max(code.lastIndexOf('>', at - 1), braces ? code.lastIndexOf('}', at - 1) : -1), rest = code.slice(end).search(braces ? /[<{]/ : /</), stop = end + rest;
      // `a => 5`, `a > 5` and `5 < a` are no text between two tags.
      if (start < 1 || rest < 0 || /[=\s]/.test(code[start - 1]!) && code[start] === '>' && !/\n\s*$/.test(code.slice(0, start)) || !/^(?:<[/\p{L}>]|\{)/u.test(code.slice(stop, stop + 2))) continue;
      // `<td class="{{ kind }}" colspan="4">`: the brace stands inside of a tag that has begun and not ended.
      if (code[start] === '}' && /^<[\p{L}\/!][^>]*$/u.test(code.slice(code.lastIndexOf('<', start), start))) continue;
      const between = code.slice(start + 1, stop);
      // `<td colspan="4">`: a tag begins in there, so the value can stand in its attributes. `a < b` and `<3` begin none.
      if (/[;"'`]\s*$|=>|&&|\|\||^\s*[,);\]]|<[\p{L}\/!]/u.test(between)) continue;
      texts.push({ at: start + 1, end: stop });
      found.push({ kind: 'text', at: from + at, end: from + end, value: wanted.shown, key: null, whole: wanted.isAll(between) });
    }
  }
  for (const match of code.matchAll(TOKEN)) {
    const { index: at, 0: all, 2: quoted, 3: template, 4: number } = match, end = at + all.length;
    if (texts.some((one) => at >= one.at && at < one.end)) continue;
    const value = number !== undefined ? Number(number.replace(/_/g, '')) : quoted !== undefined ? unescaped(quoted) : template !== undefined && !template.includes('${') ? unescaped(template) : null;
    if (value !== null && wanted.is(value)) found.push({ kind: typeof value === 'number' ? 'number' : 'string', at: from + at, end: from + end, value, key: keyBefore(code, at), whole: true });
    // `onClick="buy(1499)"`: code in a string, as in a template of Vue.
    else if (quoted !== undefined && !hasMarkup && /[(\[?=+*/-]/.test(quoted)) found.push(...literalsIn(text, wanted, false, from + at + 1, from + end - 1));
  }
  return found.sort((a, b) => a.at - b.at);
}
