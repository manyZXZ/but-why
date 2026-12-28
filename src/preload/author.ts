// Who wrote a query. Its text stands in the code of the call that wrote it, or in a constant that this call names. A helper only hands it on.
// This runs inside of somebody's app, on whatever code that has. So nothing here looks at the same part of a source again and again: each step
// goes over it once, or counts what it does and gives up.

/** The parts of a text in the code, without the values between them. */
interface Literal { at: number; parts: string[] }
/** Where a name gets its value, and the bracket around that, by its index in `openers`. */
interface Value { at: number; inside: number }
export interface Source {
  code: string;                                              // as long as the source, but empty inside of texts and comments
  literals: Literal[];                                       // those that can name a table
  pairs: Int32Array;                                         // for each bracket the place of its other one, or -1. Also for the `<` and `>` of a type
  openers: number[]; parents: number[];                      // where a bracket opens, and the index of the one around it
  names: Map<string, Value[]>;
}

const MOST_SOURCE = 1_000_000;                               // characters: more is a whole app in one file
const MOST_BRACKETS = 200_000, MOST_VALUES = 40_000;         // a real source of that length has a tenth of it
const MOST_LOST = 1_000_000;                                 // characters read for a text or pattern that was none
const MOST_READ = 300_000;                                   // characters that one call leads to
const MOST_NAMES = 200;                                      // that one call leads to
const MOST_TEXTS = 500;                                      // of one call: every query is compared with them
const MOST_TEXT = 20_000;                                    // of a query. What comes later is a list of values
const MOST_STEPS = 1_000;                                    // back from a function to its parameters, over the type of what it returns
const MOST_DEPTH = 1_000;                                    // brackets, functions or templates around a call

const OTHER: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
/** A table of these signs: this is the fastest way to pass the others. */
const tableOf = (signs: string): Uint8Array => Uint8Array.from({ length: 256 }, (_, i) => Number(signs.includes(String.fromCharCode(i))));
const WORDS = tableOf('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$');
const isWord = (char: string | undefined): boolean => char !== undefined && WORDS[char.charCodeAt(0)] === 1;
const isSpace = (char: string): boolean => char <= ' ' || char === '\u00a0';
/** The last place before this one that is no space, or -1. */
function lastBefore(code: string, at: number): number {
  let i = at - 1;
  while (i >= 0 && isSpace(code[i]!)) i--;
  return i;
}
/** The first place from this one on that is no space, or the end. */
function nextFrom(code: string, at: number): number {
  let i = at;
  while (i < code.length && isSpace(code[i]!)) i++;
  return i;
}
/** Where the word that ends before this place starts. */
function wordBefore(code: string, at: number): number {
  let i = at;
  while (isWord(code[i - 1])) i--;
  return i;
}

const STARTS = tableOf('"\'`/{}'), SIGNS = tableOf('()[]{}<>;+*/%!&|\n=f');
const NEWLINE = 10, SPACE = 32, BACKSLASH = 92;

/** Reads the code just so far that its texts, names and brackets are known. Null: too much of it. */
export function readSource(source: string): Source | null {
  if (source.length > MOST_SOURCE) return null;
  // One byte for each character. Others only matter in texts, and those are taken from the source.
  const bytes = Buffer.from(source.replace(/[^\0-\u00ff]/g, ' '), 'latin1'), literals = readTexts(source, bytes);
  if (!literals) return null;
  const code = bytes.toString('latin1'), brackets = readBrackets(code, bytes);
  return brackets && { code, literals, ...brackets };
}

const CAN_NAME_TABLE = /(?:into|from|update|truncate)[\s\\]/i;

/** Finds the texts, and empties them and the comments in `code`. */
function readTexts(source: string, code: Buffer): Literal[] | null {
  const literals: Literal[] = [], open: (Literal | null)[] = [];
  let lost = 0, templates = 0;                               // templates: that are open
  const put = (at: number, char: string): void => { code[at] = char.charCodeAt(0); };
  const blank = (from: number, to: number): void => { if (to > from) code.fill(SPACE, from, to); };
  const add = (literal: Literal): void => { if (literal.parts.some((part) => CAN_NAME_TABLE.test(part))) literals.push(literal); };
  // The code inside of `${ }` belongs to the expression around the text.
  const template = (from: number, literal: Literal): number => {
    let to = from;
    while (to < source.length && source[to] !== '`' && !(source[to] === '$' && source[to + 1] === '{')) to += source[to] === '\\' ? 2 : 1;
    to = Math.min(to, source.length);
    literal.parts.push(source.slice(from, to));
    blank(from, to);
    if (source[to] === '$') {
      open.push(literal);
      put(to++, ' ');
      put(to, '(');
    } else {
      add(literal);
      templates--;
      if (to < source.length) put(to, "'");
    }
    return to + 1;
  };

  for (let i = 0; i < source.length && open.length <= MOST_BRACKETS;) {
    if (!STARTS[code[i]!]) {
      i++;
      continue;
    }
    const char = source[i]!, from = i++;
    if (char === '/' && (source[i] === '/' || source[i] === '*')) {
      const end = source[i] === '/' ? source.indexOf('\n', i) : source.indexOf('*/', i + 1) + 2;
      i = end < 2 ? source.length : end;
      blank(from, i);
    } else if (char === '"' || char === "'" || (char === '/' && source[i] !== '>' && isPatternAfter(code, from))) {
      const end = char === '/' ? endOfPattern(source, i) : endOfText(code, i);
      if (end > 0) {
        if (char === '/') put(from, "'");
        else add({ at: from, parts: [source.slice(i, end)] });
        blank(i, end);
        put(end, "'");
        i = end + 1;
      } else if ((lost -= end) > MOST_LOST) return null;
    } else if (char === '`') {
      if (++templates > MOST_DEPTH) return null;
      put(from, "'");
      i = template(i, { at: from, parts: [] });
    } else if (char === '{') open.push(null);
    else if (char === '}') {
      const literal = open.pop();
      if (literal) {
        put(from, ')');
        i = template(i, literal);
      }
    }
  }
  return literals.sort((a, b) => a.at - b.at);
}

/** Where a text in quotes ends, or how many characters show that it is none, as a negative number: an apostrophe in JSX for example. */
function endOfText(code: Buffer, from: number): number {
  const quote = code[from - 1];
  let i = from;
  for (; i < code.length && code[i] !== NEWLINE; i++) {
    if (code[i] === quote) return i;
    if (code[i] === BACKSLASH) i++;
  }
  return from - i - 1;
}

/** The same for a regular expression. */
function endOfPattern(source: string, from: number): number {
  let i = from, isClass = false;
  for (; i < source.length && source[i] !== '\n'; i++) {
    const char = source[i];
    if (char === '/' && !isClass) return i;
    if (char === '\\' && source[i + 1] !== '\n') i++;
    else if (char === '[') isClass = true;
    else if (char === ']') isClass = false;
  }
  return from - i - 1;
}

/** Whether a regular expression can start here. Otherwise the slash divides. */
function isPatternAfter(code: Buffer, at: number): boolean {
  let last = at - 1;
  for (; last >= 0 && code[last]! <= SPACE; last--) if (code[last] === NEWLINE) return true;
  return last < 0 || /(?:[(,=:[!&|?{};]|=>|\b(?:return|case))$/.test(code.toString('latin1', Math.max(0, last - 8), last + 1));
}

const FUNCTION = /function[\s*]+([\w$]+)/y;

function readBrackets(code: string, bytes: Buffer): Pick<Source, 'pairs' | 'openers' | 'parents' | 'names'> | null {
  const pairs = new Int32Array(code.length).fill(-1), openers: number[] = [], parents: number[] = [], names: Source['names'] = new Map();
  const open: number[] = [], count: Record<string, number> = { '(': 0, '[': 0, '{': 0 };
  let inside = -1, line = 0, left = MOST_VALUES;
  const isInType = (): boolean => open.length > 0 && code[open[open.length - 1]!] === '<';
  const isNone = (): void => { while (isInType()) open.pop(); };                      // a comparison, not a type
  const addValue = (name: string, at: number): void => {
    left--;
    const values = names.get(name);
    if (values) values.push({ at, inside });
    else names.set(name, [{ at, inside }]);
  };

  for (let i = 0; i < bytes.length; i++) {
    if (!SIGNS[bytes[i]!]) continue;
    if (left < 0 || openers.length > MOST_BRACKETS) return null;
    const char = code[i]!;
    switch (char) {
      case '(': case '[': case '{':
        if (char === '(' && isInType() && isWord(code[i - 1])) isNone();                // no type has a call
        parents.push(inside);
        inside = openers.push(i) - 1;
        open.push(i);
        count[char]!++;
        break;
      case ')': case ']': case '}': {
        const other = OTHER[char]!;
        if (!count[other]) break;                                                     // it closes nothing
        for (let from = open.pop()!; ; from = open.pop()!) {
          const opener = code[from]!;
          if (opener === '<') continue;
          count[opener]!--;
          inside = parents[inside]!;
          if (opener !== other) continue;
          pairs[from] = i;
          pairs[i] = from;
          break;
        }
        break;
      }
      case '<': open.push(i); break;
      case '>':
        if (code[i - 1] !== '=' && isInType()) {
          const from = open.pop()!;
          if (isWord(code[nextFrom(code, i + 1)])) break;
          pairs[from] = i;
          pairs[i] = from;
        }
        break;
      case ';': case '+': case '*': case '/': case '%': case '!': isNone(); break;
      case '&': case '|': if (code[i + 1] === char) isNone(); break;
      case '\n': line = i; break;
      case '=': {
        if (code[i + 1] === '>') break;
        if (isInType() && open[open.length - 1]! < line) isNone();                            // of a line before. In its own line it can be `<T = string>`
        const name = code[i + 1] === '=' ? '' : nameBefore(code, pairs, i);
        if (name) addValue(name, i + 1);
        break;
      }
      case 'f':
        FUNCTION.lastIndex = i;
        if (code[i + 1] === 'u' && !isWord(code[i - 1])) {
          const [found, name] = FUNCTION.exec(code) ?? [];
          if (name) addValue(name, i + found!.length);
        }
    }
  }
  return { pairs, openers, parents, names };
}

/** The name that gets a value at this `=`, before its type if it has one. Empty: it is another operator, or it has no name. */
function nameBefore(code: string, pairs: Int32Array, at: number): string {
  if ('=!<>-*/%&|^?'.includes(code[at - 1] ?? '=')) return '';
  const end = lastBefore(code, code[at - 1] === '+' ? at - 1 : at) + 1, name = code.slice(wordBefore(code, end), end);
  for (let i = end - 1; i >= 0; i--) {
    const char = code[i]!;
    if (char === ':') {
      const before = lastBefore(code, i) + 1, to = '?!'.includes(code[before - 1] ?? ' ') ? before - 1 : before, from = wordBefore(code, to);
      const typed = code.slice(from, to), isCase = typed === 'default' || code.slice(Math.max(0, from - 5), from) === 'case ';
      return isCase || code[from - 1] === '.' ? name : typed || name;
    }
    if (char === '>' && code[i - 1] === '=') i--;
    else if (')]}>'.includes(char)) {
      if (pairs[i]! < 0) return name;
      i = pairs[i]!;
    } else if ('([{<;,=\n'.includes(char)) return name;
  }
  return name;
}

/** The index in `openers` of the innermost bracket around a place, or -1. `inside`: where to start from, the last one that opens before it. */
function bracketAround({ pairs, openers, parents }: Source, at: number, inside: number): number {
  let i = inside;
  while (i >= 0 && pairs[openers[i]!]! < at) i = parents[i]!;
  return i;
}

/** The index of the first of these places that is not before this one. */
function indexFrom(count: number, placeOf: (index: number) => number, at: number): number {
  let from = 0, to = count;
  while (from < to) {
    const middle = (from + to) >> 1;
    if (placeOf(middle) < at) from = middle + 1;
    else to = middle;
  }
  return from;
}

/** The brackets around a place, the innermost first. Null: too many. */
function bracketsAround(source: Source, at: number): number[] | null {
  const { openers, parents } = source, found: number[] = [];
  let i = bracketAround(source, at, indexFrom(openers.length, (index) => openers[index]!, at) - 1);
  for (; i >= 0 && found.length <= MOST_DEPTH; i = bracketAround(source, at, parents[i]!)) found.push(openers[i]!);
  return found.length > MOST_DEPTH ? null : found;
}

/** Whether a statement ends with this line, when no semicolon says it. */
const isEnd = (last: string, next: string | undefined): boolean => /[\w$'")\]}]/.test(last) && (next === undefined || /[\w$@}]/.test(next));

/** Where the expression that starts here ends. Without a semicolon it ends with its line, unless something shows that it goes on. */
function endOf({ code, pairs }: Source, from: number): number {
  let last = -1;
  for (let i = from; i < code.length; i++) {
    switch (code[i]) {
      case ' ': case '\t': case '\r': continue;
      case '\n': {
        const next = nextFrom(code, i);
        if (last >= 0 && isEnd(code[last]!, code[next])) return i;
        i = next - 1;
        continue;
      }
      case ';': case ',': case ')': case ']': case '}': return i;
      case '(': case '[': case '{':
        if (pairs[i]! < 0) return i;                                                   // nobody knows what is in it
        i = pairs[i]!;
        break;
      case '<': i = Math.max(i, pairs[i]!);
    }
    last = i;
  }
  return code.length;
}

/** A part of the code, up to `to`. */
interface Range { from: number; to: number }

/** The parameters of the function that starts before this place, or null: `if (a) {`, a class and an object have none. */
function parametersBefore({ code, pairs }: Source, end: number, isBeforeArrow = false): Range | null {
  let behind = '', signs = 0;
  for (let i = lastBefore(code, end), steps = 0; i >= 0 && steps < MOST_STEPS; i--, steps++) {
    const char = code[i]!;
    if (isSpace(char)) continue;
    if (char === ')' && (signs === 0 || (behind === ':' && signs > 1))) {
      const from = pairs[i]!, isOther = /(?<![\w$.])(?:if|for|await|while|switch|catch|with)\s*$/.test(code.slice(Math.max(0, from - 20), Math.max(0, from)));
      return from < 0 || isOther ? null : { from, to: i + 1 };
    }
    if (')]}'.includes(char) || (char === '>' && code[i - 1] !== '=')) {
      if (pairs[i]! < 0 || isWord(behind) || behind === "'") return null;
      i = pairs[i]!;
    } else if (!/[\w$'"|&.?:=>]/.test(char) || (char === '=' && (behind !== '>' || isBeforeArrow))) return null;
    behind = code[i]!;
    signs++;
  }
  return null;
}

/** The parameters of the function that has its arrow before this place. */
function parametersOfArrow(source: Source, end: number): Range {
  const to = lastBefore(source.code, end - 2) + 1;
  return parametersBefore(source, to, true) ?? { from: wordBefore(source.code, to), to };
}

const isArrow = (code: string, at: number): boolean => code[at] === '>' && code[at - 1] === '=';

/** The parameters of the function whose body this bracket opens. Null: it opens something else. */
function parametersOf(source: Source, opener: number): Range | null {
  if (source.code[opener] !== '{') return null;
  const last = lastBefore(source.code, opener);
  return isArrow(source.code, last) ? parametersOfArrow(source, last + 1) : parametersBefore(source, opener);
}

/** Where the function around this place starts, or null. One that is handed to a call belongs to the function around it: `ids.map((id) => { ... })`. */
export function functionAround(source: Source, at: number): number | null {
  let found: number | null = null, isHandedOn = false;
  for (const opener of bracketsAround(source, at) ?? []) {
    if (source.code[opener] !== '{') isHandedOn = true;
    else if (parametersOf(source, opener)) {
      if (found !== null && !isHandedOn) return found;
      found = opener;
      isHandedOn = false;
    }
  }
  return found;
}

/**
 * Which part of the function around this place it belongs to, as a number. Mostly that is its statement: V8 names the call in there first, and the
 * `await` later. A promise that is kept can be awaited in any other statement, so all those that keep or await one are the whole function.
 */
export function unitAround(source: Source, at: number, top: number): number {
  const { code } = source, around = bracketsAround(source, at);
  if (!around) return -1;
  const block = around.find((opener) => code[opener] === '{' && !isObject(code, opener)) ?? -1;
  let from = Math.max(top, block + 1), to = endOf(source, from);
  // A place from an old source map can lie behind the end.
  for (; to < code.length && (to < at || code[to] === ','); to = endOf(source, to + 1)) if (code[to] !== ',') from = to + 1;
  const isAwaited = /\b(?:await|return)\b/.test(code.slice(from, at + 'await'.length)) && !KEPT.test(code.slice(from, to));
  return isAwaited ? from : functionAround(source, at) ?? -1;
}

const KEPT = /\b(?:await|return)\s+(?:Promise\s*\.|[\w$.]+\s*(?:[;,)\]}]|$))/;

function isObject(code: string, opener: number): boolean {
  const last = lastBefore(code, opener);
  return '(,:=[?&|'.includes(code[last] ?? ' ') || code.slice(wordBefore(code, last + 1), last + 1) === 'return';
}

/** The parameters of the functions around this place, each with the part of the code where it has its value. Null: too many. */
function parametersAt(source: Source, call: number, around: number[]): Map<string, Range> | null {
  const { code, pairs } = source, found: { names: Range; to: number }[] = [];
  let from = call;
  for (const opener of [...around, -1]) {
    let next = code[from], end = -1;
    // Back to the start of the statement, for the arrows in it.
    for (let i = from - 1; i > opener; i--) {
      const char = code[i]!;
      if (char === '\n') {
        const last = lastBefore(code, i);
        if (last <= opener || isEnd(code[last]!, next)) break;
        i = last + 1;
        continue;
      }
      if (isSpace(char)) continue;
      if (';,([{'.includes(char)) break;
      if (isArrow(code, i)) {
        if (found.length > MOST_DEPTH) return null;
        const names = parametersOfArrow(source, i + 1);
        if (end < 0) end = endOf(source, from);
        found.push({ names, to: end });
        i = Math.min(i - 1, names.from);
      } else if (')]}>'.includes(char) && pairs[i]! >= 0) i = pairs[i]!;
      next = code[i];
    }
    const names = opener < 0 ? null : parametersOf(source, opener);
    if (names) found.push({ names, to: pairs[opener]! });
    from = opener;
  }
  const parameters = new Map<string, Range>();
  for (const { names, to } of found.reverse()) {
    for (const [, name] of code.slice(names.from, names.to).matchAll(/(?:^|[(,{:[]|\.\.\.)\s*([\w$]+)/g)) parameters.set(name!, { from: names.from, to });
  }
  return parameters;
}

/** This part of the code without the bodies of functions in it: what those send has a call of its own. */
function withoutBodies(source: Source, { from, to }: Range): Range[] {
  const { openers, pairs } = source, found: Range[] = [];
  let start = from;
  for (let i = indexFrom(openers.length, (index) => openers[index]!, from); i < openers.length && openers[i]! < to; i++) {
    const opener = openers[i]!;
    if (opener < start || pairs[opener]! < 0 || !parametersOf(source, opener)) continue;
    found.push({ from: start, to: opener });
    start = pairs[opener]!;
  }
  return [...found, { from: start, to }];
}

const RUNS = /(?:run|get|all|iterate)\b/y;

/** Where the chain starts that runs a prepared statement, which brings its text along: `db` in `db.prepare('…').run(id)`, `one` in `one.get(id)`. Any other call starts with itself. */
function startOfChain({ code, pairs }: Source, call: number): number {
  RUNS.lastIndex = call;
  if (!RUNS.test(code)) return call;
  let start = call;
  for (;;) {
    const dot = lastBefore(code, start), last = lastBefore(code, dot), isCall = code[last] === ')' && pairs[last]! >= 0;
    const end = (isCall ? lastBefore(code, pairs[last]!) : last) + 1, name = wordBefore(code, end);
    if (code[dot] !== '.' || name === end) return start;
    start = name;
  }
}

/** The texts that a call is made of, each in its parts. `own`: in the call itself. `named`: in the constants and functions around it that it names. */
export interface Texts { own: string[][]; named: string[][] }

export function textsAt(source: Source, call: number): Texts {
  const { code, literals, pairs, openers, names } = source, around = bracketsAround(source, call), parameters = around && parametersAt(source, call, around);
  if (!parameters) return { own: [], named: [] };
  // What another function calls the same says nothing here, nor does a constant when a parameter has its name.
  const isKnown = (name: string, { at, inside }: Value): boolean => {
    const own = parameters.get(name), opener = openers[inside] ?? -1;
    if (own && (at < own.from || at > own.to)) return false;
    return opener < 0 || (opener < call && pairs[opener]! > call) || (own?.from === opener && code[opener] === '(');
  };
  const first = startOfChain(source, call), starts = [first], seen = new Set<string>(), own = new Set<Literal>(), named = new Set<Literal>();
  const body = first === call ? null : functionAround(source, call);
  let left = MOST_READ;
  /** A function that has a statement of this name itself does not mean the one around it. */
  const inFunction = (name: string, values: Value[]): Value[] => {
    if ((left -= call - body!) < 0) return [];
    const inside = values.filter(({ at }) => at > body!), mark = `${name.replaceAll('$', '\\$')}(?![\\w$])`;
    return inside.length || new RegExp(`\\b(?:const|let|var)\\s+(?:${mark}|[{[][^=;)}\\]]{0,300}?(?<![\\w$.])${mark})`).test(code.slice(body!, call)) ? inside : values;
  };
  for (const from of starts) {
    const range = { from, to: endOf(source, from) }, isOwn = from === first;
    for (const part of isOwn ? withoutBodies(source, range) : [range]) {
      for (let i = indexFrom(literals.length, (index) => literals[index]!.at, part.from); i < literals.length && literals[i]!.at < part.to; i++) {
        if (!own.has(literals[i]!)) (isOwn ? own : named).add(literals[i]!);
      }
      left -= part.to - part.from + 50;
      if (left < 0) return { own: withTable(own), named: [] };
      // `texts[key]`: whoever chose the key chose the text. `db.prepare`: what this object did before says nothing.
      for (const { 0: name, index } of code.slice(part.from, part.to).matchAll(/(?<![\w$])[a-z_$][\w$]*(?![\w$]|\s*\[|\s*\??\.\s*prepare\b)/gi)) {
        if (seen.size === MOST_NAMES) break;
        if (seen.has(name) || (isOwn && first !== call && part.from + index === call)) continue;
        seen.add(name);
        const known = (names.get(name) ?? []).filter((value) => isKnown(name, value));
        for (const { at } of isOwn && known.length && body !== null ? inFunction(name, known) : known) starts.push(at);
      }
    }
  }
  return { own: withTable(own), named: withTable(named) };
}

const withTable = (literals: Set<Literal>): string[][] => (literals.size > MOST_TEXTS ? [] : [...literals].map(({ parts }) =>
  parts.flatMap((part) => evened(part.replace(/\\[nrt]/g, ' ').replace(/\\([^])/g, '$1')).split(/\$\d+|\?/)).map((part) => part.trim()).filter(Boolean))
  .filter((parts) => parts.some((part) => MAIN.test(part))));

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
