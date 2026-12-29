import { afterCode, type Braces, type Tag } from './markup.js';

/** What stands in a tag beside its name: `price={5}`, `:price="5"`, `{price}`, `{...item}`. `at` and `end`: of its value, without braces and quotes. */
export interface Attribute { name: string; at: number; end: number; isCode: boolean; isSpread: boolean }

const NO_NAMES = new Set(('as async await boolean break case catch class const continue default delete do else export extends false finally for from function if import in '
  + 'instanceof interface let new null number of return string super switch this throw true try type typeof undefined var void while yield Array Boolean Date Intl JSON Math Number Object String console').split(' '));
const STRINGS = /(["'])(?:\\.|(?!\1)[^\\\n])*\1|\/\*[^]*?\*\/|(?<!:)\/\/[^\n]*/g;
const CHAIN = /(?<![\w$.])[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*|\[\d+\])*/g;
const LONGEST = 600;                                         // characters of an expression

/** The variables and fields that this code reads, as it writes them: `item.price` in `{money(item.price)}`. */
export function chainsIn(code: string): string[] {
  const plain = code.replace(STRINGS, '""').replace(/`[^`]*`/g, (text) => [...text.matchAll(/\$\{([^}]*)\}/g)].map(([, inside]) => inside).join(' '));
  return [...new Set([...plain.matchAll(CHAIN)].flatMap(({ 0: chain, index }) => {
    const parts = chain.split(/\??\./), after = plain.slice(index + chain.length);
    if (/^\s*(?:\?\.)?\(/.test(after)) parts.pop();          // what is called is no value
    if (/^\s*:(?!:)/.test(after) && /[{,]\s*$/.test(plain.slice(0, index))) return [];       // `{ style: 'currency' }`
    return parts.length && !NO_NAMES.has(parts[0]!) ? [parts.join('.')] : [];
  }))];
}

export const namesOf = (chains: string[]): Set<string> => new Set(chains.flatMap((chain) => chain.replace(/\[\d+\]/g, '').split('.')));

/** Behind an expression that begins here. */
export function expressionEnd(text: string, at: number): number {
  let depth = 0;
  const end = Math.min(text.length, at + LONGEST);
  for (let i = at; i < end; i++) {
    const letter = text[i]!;
    if (/["'`]/.test(letter)) {
      const close = letter === '`' ? text.indexOf('`', i + 1) : text.slice(i + 1).search(new RegExp(`${letter}|\\n`)) + i + 1;
      i = close > i ? close : i;
    } else if (/[([{]/.test(letter)) depth++;
    else if (/[)\]}]/.test(letter)) {
      if (--depth < 0) return i;
    } else if (depth === 0 && (letter === ';' || letter === ',')) return i;
    else if (depth === 0 && letter === '\n' && !/[=(,?:&|+*/-]\s*$/.test(text.slice(at, i)) && !/^\s*[.?:&|+*/-]/.test(text.slice(i))) return i;
  }
  return end;
}

/** Where this file gives a variable its value. `isState`: it is the first element of a list, as in `const [price, setPrice] = useState(5)`. */
export function declarationsOf(text: string, name: string): { at: number; end: number; isState: boolean }[] {
  const own = name.replace(/\$/g, '\\$&');
  const pattern = new RegExp(`(?<![\\w$.])(?:const|let|var)\\s+(?:${own}(?![\\w$])|(\\[)\\s*${own}(?![\\w$])[^\\]=]*\\])\\s*(?::[^=;\\n]+)?=(?![=>])\\s*`, 'g');
  return [...text.matchAll(pattern)].map((match) => {
    const at = match.index + match[0].length;
    return { at, end: expressionEnd(text, at), isState: match[1] !== undefined };
  });
}

/** `my-price`, `:myPrice` and `v-bind:my-price` are the same name. */
const plainName = (name: string): string => name.replace(/^(?:v-bind)?:/, '').replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());

export function attributesOf(text: string, { tag, at, end }: Tag, braces: Braces): Attribute[] {
  const found: Attribute[] = [], NAME = /[^\s"'>/={}]+/y;
  for (let i = at + 1 + tag.length; i < end - 1;) {
    if (text[i] === '{' && braces === 'one') {
      const close = afterCode(text, i), inside = text.slice(i + 1, close - 1).trim(), start = text.indexOf(inside, i + 1);
      const isSpread = inside.startsWith('...');
      if (isSpread || /^[\w$]+$/.test(inside)) found.push({ name: isSpread ? '' : inside, at: start + (isSpread ? 3 : 0), end: start + inside.length, isCode: true, isSpread });
      i = close;
      continue;
    }
    NAME.lastIndex = i;
    const name = NAME.exec(text)?.[0];
    if (!name) {
      i++;
      continue;
    }
    i += name.length;
    const value = /^\s*=\s*/.exec(text.slice(i, i + 20));
    if (!value) continue;
    i += value[0].length;
    const mark = text[i]!, isBound = braces === 'two' && /^(?:v-bind)?:/.test(name);
    if (mark === '{' && braces === 'one') {
      const close = afterCode(text, i);
      found.push({ name: plainName(name), at: i + 1, end: close - 1, isCode: true, isSpread: false });
      i = close;
    } else if (mark === '"' || mark === "'") {
      const close = text.indexOf(mark, i + 1);
      if (close < 0) break;
      found.push({ name: plainName(name), at: i + 1, end: close, isCode: isBound, isSpread: false });
      i = close + 1;
    } else {
      const length = Math.max(1, text.slice(i, end - 1).search(/[\s>]|$/));
      found.push({ name: plainName(name), at: i, end: i + length, isCode: false, isSpread: false });
      i += length;
    }
  }
  return found;
}
