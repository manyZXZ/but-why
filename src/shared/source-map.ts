// Runs in the page too: no `node:` import.

export interface RawMap { mappings?: string; sources?: (string | null)[]; sourceRoot?: string | null;
  sections?: { offset: { line: number; column: number }; map: RawMap }[] }
export interface Original { source: string; line: number; column: number }

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VALUES = new Map(Array.from(LETTERS, (letter, value) => [letter.charCodeAt(0), value]));
const COMMA = 44, SEMICOLON = 59;

/** The place in the source for a place in the code that runs. All numbers start at 1. */
export function originalAt(map: RawMap, line: number, column: number): Original | null {
  if (map.sections) {
    const part = map.sections.filter(({ offset }) => offset.line < line - 1 || (offset.line === line - 1 && offset.column < column)).at(-1);
    return part ? originalAt(part.map, line - part.offset.line, line - 1 === part.offset.line ? column - part.offset.column : column) : null;
  }
  const { mappings = '', sources = [] } = map, now = [0, 0, 0, 0];         // column here, source, line and column there
  let best: [number, number, number] | null = null, at = 0, field = 0, value = 0, shift = 0;
  const end = (): void => {
    if (at === line - 1 && field >= 4 && (now[0]! < column || !best)) best = [now[1]!, now[2]!, now[3]!];
    field = 0;
  };
  for (let i = 0; i < mappings.length && at < line; i++) {
    const code = mappings.charCodeAt(i);
    if (code === COMMA) end();
    else if (code === SEMICOLON) {
      end();
      at++;
      now[0] = 0;
    } else {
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
  if (at < line) end();
  const [source, there, columnThere] = best ?? [];
  const name = source === undefined ? null : sources[source];
  return name ? { source: (map.sourceRoot ?? '') + name, line: there! + 1, column: columnThere! + 1 } : null;
}

/** What the last comment of this kind in a script says: the address of its map, which can hold the map itself. */
export function mapAddress(code: string): string | null {
  const start = '//# sourceMappingURL=', at = code.lastIndexOf(start);
  return at < 0 ? null : code.slice(at + start.length).split(/\s/, 1)[0] || null;
}
