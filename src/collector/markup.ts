/** A stretch between two tags: text as it is written, or code in braces. */
export interface Part { isCode: boolean; at: number; end: number }
export interface Tag { tag: string; at: number; end: number;     // end: of its first tag, `<p class="a">`
  runs: Part[][] }                                               // what stands in it itself, cut where a tag stands
/** How the language writes code into its markup: `one`: {a}, `two`: {{ a }} or <%= a %>. */
export type Braces = 'one' | 'two';

const VOID = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i, RAW = /^(?:script|style)$/i;
const ENDS_ITSELF = /^(?:li|p|td|th|tr|option|dt|dd)$/i;         // the next one of these ends it, without a tag of its own
const OPEN = /<(?:([A-Za-z][\w.:-]*)|(?=>))/y, CLOSE = /<\/([\w.:-]*)\s*>/y;

const matchAt = (pattern: RegExp, text: string, at: number): RegExpExecArray | null => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/** Behind a string that begins here. A quote without a second one on its line is an apostrophe. */
function afterString(text: string, at: number): number {
  const quote = text[at]!;
  for (let i = at + 1; i < text.length; i++) {
    const letter = text[i];
    if (letter === '\\') i++;
    else if (letter === quote) return i + 1;
    else if (letter === '\n' && quote !== '`') return at + 1;
    else if (quote === '`' && letter === '$' && text[i + 1] === '{') i = afterCode(text, i + 1) - 1;
  }
  return at + 1;
}

/** Behind the brace that closes the one here. */
export function afterCode(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const letter = text[i]!;
    if (letter === '{') depth++;
    else if (letter === '}' && --depth === 0) return i + 1;
    else if (/["'`]/.test(letter)) i = afterString(text, i) - 1;
    else if (letter === '/' && text[i + 1] === '*') i = text.indexOf('*/', i + 2) + 1 || text.length;
    else if (letter === '/' && text[i + 1] === '/' && text[i - 1] !== ':') i = (text.indexOf('\n', i) + 1 || text.length + 1) - 1;
  }
  return text.length;
}

/** Behind the `>` of a tag whose name ends here. */
function afterTag(text: string, at: number, braces: Braces): number {
  for (let i = at; i < text.length; i++) {
    const letter = text[i]!;
    if (letter === '>') return i + 1;
    if (letter === '"' || letter === "'") i = (text.indexOf(letter, i + 1) + 1 || text.length) - 1;
    else if (letter === '{' && braces === 'one') i = afterCode(text, i) - 1;
  }
  return text.length;
}

/** The elements in a piece of markup, in the order in which they begin. It forgives what a browser forgives. `one`: stops where the first one ends. */
export function tagsIn(text: string, braces: Braces, at = 0, to = text.length, one = false): Tag[] {
  const found: Tag[] = [], open: Tag[] = [];
  const cut = (): void => { open.at(-1)?.runs.push([]); };
  const add = (isCode: boolean, start: number, end: number): void => { if (end > start) open.at(-1)?.runs.at(-1)!.push({ isCode, at: start, end }); };
  while (at < to) {
    if (text.startsWith('<!--', at)) {
      at = text.indexOf('-->', at) + 3;
      if (at < 3) break;
      continue;
    }
    const close = matchAt(CLOSE, text, at), begin = close ? null : matchAt(OPEN, text, at);
    if (close) {
      const name = close[1]!.toLowerCase(), place = open.map(({ tag }) => tag.toLowerCase()).lastIndexOf(name);
      if (place >= 0) {
        open.length = place;
        cut();
      }
      at += close[0].length;
      if (one && !open.length) break;
    } else if (begin) {
      const tag = begin[1] ?? '', end = afterTag(text, at + begin[0].length, braces), last = open.at(-1);
      if (braces !== 'one' && ENDS_ITSELF.test(tag) && last?.tag.toLowerCase() === tag.toLowerCase()) {
        open.pop();
        cut();
      }
      const element: Tag = { tag, at, end, runs: [[]] };
      found.push(element);
      if (text[end - 2] === '/' || VOID.test(tag)) {
        if (one && !open.length) break;
        cut();
        at = end;
      } else if (RAW.test(tag)) {
        const stop = text.slice(end).search(/<\/(?:script|style)\s*>/i);
        at = stop < 0 ? to : end + stop;
        open.push(element);
      } else {
        open.push(element);
        at = end;
      }
    } else if (braces === 'one' && text[at] === '{') {
      const end = Math.min(afterCode(text, at), to);
      add(true, at, end);
      if (!one && /<[A-Za-z>]/.test(text.slice(at, end))) found.push(...tagsIn(text, braces, at + 1, end - 1));
      at = end;
    } else if (braces === 'two' && text.startsWith('{{', at)) {
      const end = text.indexOf('}}', at) + 2 || to;
      add(true, at, end < 2 ? to : end);
      at = end < 2 ? to : end;
    } else if (braces === 'two' && text.startsWith('<%', at)) {
      const end = text.indexOf('%>', at) + 2;
      add(true, at, end < 2 ? to : end);
      at = end < 2 ? to : end;
    } else {
      const next = text.slice(at + 1, to).search(/[<{]/), end = next < 0 ? to : at + 1 + next;
      add(false, at, end);
      at = end;
    }
  }
  return found;
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** The text as a page has it, with single spaces and none at its ends. */
export const plainText = (text: string): string => text
  .replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex?: string, number?: string, name?: string) => {
    if (name) return NAMED[name.toLowerCase()] ?? all;
    const code = hex ? parseInt(hex, 16) : Number(number);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  }).replace(/\s+/g, ' ').trim();
