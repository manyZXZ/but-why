import type { SqlDialect, Stored } from '../shared/protocol.js';

/** One piece of a text for MySQL or SQLite. */
export interface Token {
  kind: 'word' | 'name' | 'text' | 'number' | 'bytes' | 'param' | 'variable' | 'sign';  // name: in quotes, or behind a dot
  text: string;                                              // without its quotes
  is: string;                                                // a word in capitals, or a sign; '' for everything else
  close: number;                                             // of `(` and of CASE: the token that ends it. -1: of everything else
  param: number;                                             // its place in `params`. -1: not known, or not a parameter
}

const NOT_UNDERSTOOD = new Error('This SQL is not understood.');
export const fail = (): never => { throw NOT_UNDERSTOOD; };

/** What `work` gives. Null: it came upon something it does not understand. */
export function understood<T>(work: () => T): T | null {
  try {
    return work();
  } catch (error) {
    if (error !== NOT_UNDERSTOOD) throw error;
    return null;
  }
}

const DEEPEST = 300;
/** Every server we know runs a comment for this version. MariaDB leaves out those for a later MySQL. */
const EVERY_VERSION = 50_700;
const WORD = /[\w$\u0080-\uffff]+/y, VERSION = /(?:\d{5,6})?/y, DIGITS = /\d*/y, HEX = /0x[\da-f]+/iy, BITS = /0b[01]+/y;
const NUMBER = { mysql: /(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/iy, sqlite: /(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:e[+-]?\d[\d_]*)?/iy };
const SIGN = /<=>|->>|<<|>>|<=|>=|<>|!=|==|&&|\|\||:=|->|[-+*/%=<>(),.;&|~!^{}:]/y;
const ESCAPED: Record<string, string> = { 0: '\0', b: '\b', n: '\n', r: '\r', t: '\t', Z: '\x1a', '%': '\\%', _: '\\_' };

const isDigit = (code: number) => code >= 48 && code <= 57;

/** Takes a text apart. Fails where quotes, brackets or comments do not end, and on a sign that neither database has. */
export function tokenize(text: string, dialect: SqlDialect, params: Stored[], names?: string[]): Token[] {
  const isMysql = dialect === 'mysql', tokens: Token[] = [], open: number[] = [], placeOf = places(params.length, names);
  const run = (pattern: RegExp, from: number) => { pattern.lastIndex = from; return pattern.exec(text)?.[0] ?? ''; };
  const add = (kind: Token['kind'], content: string, is = '', param = -1) => { tokens.push({ kind, text: content, is, close: -1, param }); };
  const begin = () => { if (open.push(tokens.length) > DEEPEST) fail(); };
  const end = () => { tokens[open.pop()!]!.close = tokens.length; };
  let at = 0, isCounted = false;                             // isCounted: inside a comment of MySQL that is run
  while (at < text.length) {
    const char = text[at]!, next = text[at + 1] ?? '', before = tokens.at(-1);
    if (char <= ' ') at++;
    else if (char === '-' && next === '-' && (!isMysql || !((text[at + 2] ?? ' ') > ' ')) || char === '#' && isMysql) at = (text.indexOf('\n', at) + 1 || text.length + 1) - 1;
    else if (isMysql && char === '/' && /^\*M?!/.test(text.slice(at + 1, at + 4))) {
      const version = run(VERSION, at + 3);
      if (isCounted || next + text[at + 2] !== '*!' || Number(version) > EVERY_VERSION) fail();
      isCounted = true;
      at += 3 + version.length;
    } else if (char === '/' && next === '*') {
      const last = text.indexOf('*/', at + 2);
      if (last < 0 && isMysql) fail();
      at = last < 0 ? text.length : last + 2;
    } else if (isCounted && char === '*' && next === '/') {
      isCounted = false;
      at += 2;
    } else if (char === "'" || char === '"' || char === '`' || char === '[' && !isMysql) {
      const isText = char === "'" || char === '"' && isMysql, { content, after } = quoted(text, at, isMysql && isText);
      add(isText ? 'text' : 'name', content);
      at = after;
    } else if (isDigit(char.charCodeAt(0)) && before?.is === '.' || char !== '.' && !isDigit(char.charCodeAt(0)) && !(char === '$' && !isMysql) && run(WORD, at)) {
      const word = run(WORD, at), prefix = text[at + word.length] === "'" ? word.toUpperCase() : '';
      if (prefix === 'X' || isMysql && (prefix === 'B' || prefix === 'N')) {
        const { content, after } = quoted(text, at + 1, prefix === 'N');
        add(prefix === 'N' ? 'text' : 'bytes', content);
        at = after;
        continue;
      }
      const is = before?.is === '.' ? '' : word.toUpperCase();
      if (is === 'CASE') begin();
      if (is === 'END' && tokens[open.at(-1) ?? -1]?.is === 'CASE') end();
      add(is ? 'word' : 'name', word, is);
      at += word.length;
    } else if (isDigit(char.charCodeAt(0)) || char === '.' && isDigit(next.charCodeAt(0)) && !(before?.kind === 'word' || before?.kind === 'name')) {
      const bytes = run(HEX, at) || (isMysql ? run(BITS, at) : ''), number = bytes || run(NUMBER[dialect], at), rest = run(WORD, at + number.length);
      if (rest && !(isMysql && /^\w+$/.test(number))) fail();
      if (rest) add('word', number + rest, (number + rest).toUpperCase());                               // MySQL: 2fa
      else if (bytes && isMysql) add('bytes', bytes);
      else add('number', bytes ? String(BigInt.asIntN(64, BigInt(bytes))) : number.replaceAll('_', ''));
      at += number.length + rest.length;
    } else if (isMysql && char === '?' && next === '?') {    // the name in the parameters
      const name = params[placeOf('')];
      add('name', typeof name === 'string' && !name.includes('.') ? name : fail());
      at += 2;
    } else if (char === '?') {
      const number = isMysql ? '' : run(DIGITS, at + 1);
      add('param', '', '', number ? placeOf(number, Number(number)) : placeOf(''));
      at += 1 + number.length;
    } else if (isMysql ? char === ':' && names && run(WORD, at + 1) : char === ':' || char === '@' || char === '$') {
      const name = run(WORD, at + 1) || fail();
      add('param', name, '', placeOf(name));
      at += 1 + name.length;
    } else if (char === '@') {
      const from = at + (next === '@' ? 2 : 1), isQuoted = /['"`]/.test(text[from] ?? '');
      add('variable', '');
      at = isQuoted ? quoted(text, from, text[from] !== '`').after : from + run(WORD, from).length;
    } else {
      const sign = run(SIGN, at) || fail();
      if (sign === '(') begin();
      if (sign === ')') tokens[open.at(-1) ?? -1]?.is === '(' ? end() : fail();
      add('sign', sign, sign);
      at += sign.length;
    }
  }
  return open.length || isCounted ? fail() : tokens;
}

/** Reads from a quote to the one that ends it. */
function quoted(text: string, at: number, hasEscapes: boolean): { content: string; after: number } {
  const quote = text[at] === '[' ? ']' : text[at]!;
  let content = '', from = at + 1;
  for (let i = from; i < text.length; i++) {
    const isEscape = hasEscapes && text[i] === '\\';
    if (!isEscape && text[i] !== quote) continue;
    if (!isEscape && (quote === ']' || text[i + 1] !== quote)) return { content: content + text.slice(from, i), after: i + 1 };
    const escaped = text[i + 1] ?? '';
    content += text.slice(from, i) + (isEscape ? ESCAPED[escaped] ?? escaped : quote);
    from = i + 2;
    i++;
  }
  return fail();
}

/**
 * Gives the place of each parameter in the list, in the order of the text. `name`: without its sign, '' for a plain `?`.
 * `number`: of `?5`. Without `names` nobody says in which order the driver was given the named ones.
 */
function places(count: number, names: string[] | undefined): (name: string, number?: number) => number {
  const byName = new Map(names?.map((name, index) => [name, index])), plain = names ? names.flatMap((name, index) => name ? [] : [index]) : null;
  let last = 0, isMixed = false;
  return (name, number) => {
    if (plain) return (name ? byName.get(name) : plain[last++]) ?? -1;
    if (name && number === undefined) isMixed = true;
    if (isMixed) return -1;
    const place = number ?? last + 1;
    last = Math.max(last, place);
    return place <= count ? place - 1 : -1;
  };
}
