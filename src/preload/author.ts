// Who wrote a query. Its text stands in the code of the call that wrote it, or in a constant that this call names. A helper only hands it on.

/** The parts of a text in the code, without the values between them. */
interface Literal { at: number; parts: string[] }
/** `code`: as long as the source, but empty inside of texts and comments. `names`: where each gets its value. */
export interface Source { code: string; literals: Literal[]; blocks: { from: number; to: number }[]; names: Map<string, number[]> }

const MOST_SOURCE = 1_000_000;                               // characters: more is a whole app in one file
const MOST_NAMES = 200;                                      // that one call leads to
const MOST_TEXT = 20_000;                                    // of a query. What comes later is a list of values

const REGEX = /(?<=(?:^|[(,=:[!&|?{};\n]|\breturn)\s{0,99})\/(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\//;
const TOKEN = new RegExp(`//.*|/\\*[^]*?\\*/|'(?:[^'\\\\\\n]|\\\\[^])*'|"(?:[^"\\\\\\n]|\\\\[^])*"|[\`{}]|${REGEX.source}`, 'g');
const TEMPLATE = /(?:[^`\\$]|\\[^]|\$(?!\{))*/y;
const TYPE = /(?:[^=;,(){}<>\n]|=>|<(?:[^<>]|<[^<>]*>)*>|\([^()]*\)|\{[^{}]*\})*/;
const NAME = new RegExp(`(?<![\\w$])(?:function\\s+([\\w$]+)|([\\w$]+)\\s*(?::${TYPE.source})?\\+?=(?![=>]))`, 'g');

/** Reads the code just so far that its texts, names and blocks are known. Null: too much of it. */
export function readSource(source: string): Source | null {
  if (source.length > MOST_SOURCE) return null;
  const literals: Literal[] = [], blocks: Source['blocks'] = [], open: (Literal | number)[] = [], pieces: string[] = [];
  let at = 0;
  const copy = (to: number): void => { pieces.push(source.slice(at, to)); at = to; };
  const put = (text: string): void => { pieces.push(text); at += text.length; };
  // The code inside of `${ }` belongs to the expression around the text.
  const template = (literal: Literal): void => {
    TEMPLATE.lastIndex = at;
    const [part] = TEMPLATE.exec(source)!;
    literal.parts.push(part);
    put(' '.repeat(part.length));
    if (source[at] === '$') open.push(literal);
    if (at < source.length) put(source[at] === '$' ? ' (' : "'");
  };

  TOKEN.lastIndex = 0;
  for (let found = TOKEN.exec(source); found; TOKEN.lastIndex = at, found = TOKEN.exec(source)) {
    const [token] = found;
    copy(found.index);
    if (token === '`') {
      const literal = { at, parts: [] };
      literals.push(literal);
      put("'");
      template(literal);
    } else if (token === '{') {
      open.push(at);
      copy(at + 1);
    } else if (token === '}') {
      const start = open.pop();
      if (typeof start === 'object') {
        put(')');
        template(start);
      } else {
        blocks.push({ from: start ?? 0, to: at });
        copy(at + 1);
      }
    } else if (token[0] === '/') {
      put(token[1] === '/' || token[1] === '*' ? ' '.repeat(token.length) : `'${' '.repeat(token.length - 2)}'`);
    } else {
      literals.push({ at, parts: [token.slice(1, -1)] });
      put(`'${' '.repeat(token.length - 2)}'`);
    }
  }
  copy(source.length);

  const code = pieces.join(''), names: Source['names'] = new Map();
  for (const { index, 0: { length }, 1: made, 2: name = made! } of code.matchAll(NAME)) names.set(name, [...names.get(name) ?? [], index + length]);
  return { code, literals, blocks, names };
}

/** Where the expression that starts here ends. Without a semicolon it ends with its line, unless something shows that it goes on. */
function endOf(code: string, from: number): number {
  let depth = 0, last = '';
  for (let i = from; i < code.length; i++) {
    const char = code[i]!;
    if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char) && --depth < 0) return i;
    else if (depth === 0 && (char === ';' || char === ',')) return i;
    else if (depth === 0 && char === '<') i = endOfTypes(code, i);
    else if (depth === 0 && char === '\n' && /[\w$'")\]}]/.test(last) && /^\s*(?:[\w$@}]|$)/.test(code.slice(i, i + 200))) return i;
    if (char.trim()) last = code[i]!;
  }
  return code.length;
}

/** Where `<A, B>` ends, or the place itself when this is a comparison. */
function endOfTypes(code: string, from: number): number {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const char = code[i]!;
    if (depth === 1 && char === '(' && /[\w$]/.test(code[i - 1]!)) return from; // a call, which no type has
    if ('<([{'.includes(char)) depth++;
    else if (')]}'.includes(char) || (char === '>' && code[i - 1] !== '=')) {
      if (--depth === 0) return char === '>' && !/^\s*[\w$]/.test(code.slice(i + 1, i + 200)) ? i : from;
    } else if (depth === 1 && ';+*/%!'.includes(char)) return from;
  }
  return from;
}

/** Where the function around this place starts, or null. One that is handed to a call belongs to the function around it: `ids.map((id) => { ... })`. */
export function functionAround({ code, blocks }: Source, at: number): number | null {
  const around = blocks.filter(({ from, to }) => from < at && at < to && isBody(code, from)).map(({ from }) => from).sort((a, b) => b - a);
  const isHandedOn = (from: number, outer: number): boolean => [...code.slice(outer + 1, from)].reduce((depth, char) =>
    depth + ('(['.includes(char) ? 1 : ')]'.includes(char) ? -1 : 0), 0) > 0;
  return around.find((from, i) => around[i + 1] === undefined || !isHandedOn(from, around[i + 1]!)) ?? null;
}

/**
 * Which part of the function around this place it belongs to, as a number. Mostly that is its statement: V8 names the call in there first, and the
 * `await` later. A promise that is kept can be awaited in any other statement, so all those that keep or await one are the whole function.
 */
export function unitAround(source: Source, at: number, top: number): number {
  const { code, blocks } = source;
  let from = Math.max(top, ...blocks.filter((block) => block.from < at && at < block.to && !isObject(code, block.from)).map((block) => block.from + 1));
  let to = endOf(code, from);
  // A place from an old source map can lie behind the end.
  for (; to < code.length && (to < at || code[to] === ','); to = endOf(code, to + 1)) if (code[to] !== ',') from = to + 1;
  const isAwaited = /\b(?:await|return)\b/.test(code.slice(from, at + 'await'.length)) && !KEPT.test(code.slice(from, to));
  return isAwaited ? from : functionAround(source, at) ?? -1;
}

const KEPT = /\b(?:await|return)\s+(?:Promise\s*\.|[\w$.]+\s*(?:[;,)\]}]|$))/;
const isObject = (code: string, from: number): boolean => /(?:[(,:=[?&|]|\breturn)\s*$/.test(code.slice(Math.max(0, from - 100), from));

/** Whether the block that opens here is a function, and not one of `if`, a class or an object. */
function isBody(code: string, from: number): boolean {
  let before = code.slice(Math.max(0, from - 1_000), from);
  if (/=>\s*$/.test(before)) return true;
  // Everything in brackets becomes one sign: "#" for what can be the parameters, "0" for a part of a type.
  before = before.replaceAll('=>', '  ').replaceAll('#', ' ');
  for (let longer = ''; longer !== before;) {
    longer = before;
    before = before.replace(/([(<{[])[^(){}<>[\]]*[)>}\]]/g, (_, open: string) => (open === '(' ? '#' : '0'));
  }
  return /(?<!\b(?:if|for|await|while|switch|catch|with)\s*)#(?:\s*:\s*[\w$'"|&][\w$'"|&.?:#\s]*)?\s*$/.test(before);
}

/** The texts that a call is made of, each in its parts. `own`: in the call itself. `named`: in the constants and functions around it that it names. */
export interface Texts { own: string[][]; named: string[][] }

export function textsAt({ code, literals, blocks, names }: Source, call: number): Texts {
  // What another function calls the same says nothing here.
  const isVisible = (at: number): boolean => blocks.every(({ from, to }) => at < from || at > to || (call > from && call < to));
  const ranges = [call], seen = new Set<string>(), own = new Set<Literal>(), named = new Set<Literal>();
  for (const from of ranges) {
    const to = endOf(code, from);
    for (const literal of literals) if (literal.at >= from && literal.at < to && !own.has(literal)) (from === call ? own : named).add(literal);
    // `texts[key]`: whoever chose the key chose the text.
    for (const [name] of code.slice(from, to).matchAll(/(?<![\w$])[a-z_$][\w$]*(?![\w$]|\s*\[)/gi)) {
      if (seen.has(name) || seen.size === MOST_NAMES) continue;
      seen.add(name);
      ranges.push(...(names.get(name) ?? []).filter(isVisible));
    }
  }
  return { own: withTable(own), named: withTable(named) };
}

const withTable = (literals: Set<Literal>): string[][] => [...literals].map(({ parts }) =>
  parts.flatMap((part) => evened(part.replace(/\\[nrt]/g, ' ').replace(/\\([^])/g, '$1')).split(/\$\d+|\?/)).map((part) => part.trim()).filter(Boolean))
  .filter((parts) => parts.some((part) => MAIN.test(part)));

const evened = (text: string): string => text.replace(/\s+/g, ' ');
/** The command with its table. */
const MAIN = /\b(?:insert into|delete from|merge into|update(?: only)?|truncate(?: table)?|from) (?:"[^"]+"|[\w$]+)(?: ?\. ?(?:"[^"]+"|[\w$]+))?/i;

/** Which of these calls wrote the query, by the texts of each: one of them names the table and stands in the query as it is, except for the values in it. */
export function authorOf(calls: string[][][], query: string): number {
  if (!calls.some((texts) => texts.length)) return -1;
  const text = evened(query.slice(0, MOST_TEXT)), [main] = MAIN.exec(text) ?? [];
  if (main === undefined) return -1;
  return calls.findIndex((texts) => texts.some((parts) => {
    if (!parts.some((part) => part.includes(main))) return false;
    let at = 0;
    return parts.every((part) => {
      const start = text.indexOf(part, at);
      at = start + part.length;
      return start >= 0;
    });
  }));
}
