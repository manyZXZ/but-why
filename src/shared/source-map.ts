// Runs in the page too: no `node:` import.

export interface RawMap { mappings?: string; sources?: (string | null)[]; sourceRoot?: string | null;
  sections?: { offset: { line: number; column: number }; map: RawMap }[] }
export interface Original { source: string; line: number; column: number }

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VALUES = new Map(Array.from(LETTERS, (letter, value) => [letter.charCodeAt(0), value]));
const COMMA = 44, SEMICOLON = 59;

/** Where a line begins in `mappings`, and source, line and column of the last place before it: every place is told by its distance from there. */
type Beginning = readonly [at: number, source: number, line: number, column: number];

/** Of each map that was asked once: to find a line deep in the map of a whole bundle takes long, and a page asks for many places. */
const beginnings = new WeakMap<RawMap, Beginning[]>();

/** Reads one line and gives where the next one begins. Null: this is no map. */
function readLine(mappings: string, [start, ...last]: Beginning, each?: (place: number[]) => void): Beginning | null {
  const now = [0, ...last];                                  // column here, source, line and column there
  let field = 0, value = 0, shift = 0;
  for (let i = start; ; i++) {
    const code = i < mappings.length ? mappings.charCodeAt(i) : SEMICOLON;
    if (code === COMMA || code === SEMICOLON) {
      if (field >= 4) each?.(now);
      if (code === SEMICOLON) return [i + 1, now[1]!, now[2]!, now[3]!];
      field = 0;
      continue;
    }
    const digit = VALUES.get(code);
    if (digit === undefined) return null;
    value += (digit & 31) * 2 ** shift;
    shift += 5;
    if (digit & 32) continue;
    if (field < 4) now[field]! += value % 2 ? -Math.floor(value / 2) : value / 2;
    field++;
    value = shift = 0;
  }
}

function beginningsOf(map: RawMap): Beginning[] {
  const known = beginnings.get(map), { mappings = '' } = map;
  if (known) return known;
  const all: Beginning[] = [];
  for (let next: Beginning | null = [0, 0, 0, 0]; next && next[0] <= mappings.length; next = readLine(mappings, next)) all.push(next);
  beginnings.set(map, all);
  return all;
}

/** The place in the source for a place in the code that runs. All numbers start at 1. */
export function originalAt(map: RawMap, line: number, column: number): Original | null {
  if (map.sections) {
    const part = map.sections.filter(({ offset }) => offset.line < line - 1 || (offset.line === line - 1 && offset.column < column)).at(-1);
    return part ? originalAt(part.map, line - part.offset.line, line - 1 === part.offset.line ? column - part.offset.column : column) : null;
  }
  const begin = beginningsOf(map)[line - 1];
  let best: number[] = [];
  if (!begin || !readLine(map.mappings ?? '', begin, (now) => { if (now[0]! < column || !best.length) best = now.slice(1); })) return null;
  const [source, there, columnThere] = best, name = source === undefined ? null : map.sources?.[source];
  return name ? { source: (map.sourceRoot ?? '') + name, line: there! + 1, column: columnThere! + 1 } : null;
}

/** What the last comment of this kind in a script says: the address of its map, which can hold the map itself. */
export function mapAddress(code: string): string | null {
  const start = '//# sourceMappingURL=', at = code.lastIndexOf(start);
  return at < 0 ? null : code.slice(at + start.length).split(/\s/, 1)[0] || null;
}
