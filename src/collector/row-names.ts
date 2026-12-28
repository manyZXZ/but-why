import type { Cell, CellRead } from '../shared/protocol.js';

/** What a column says about some rows of its table. */
interface Word { value: string; table: string; column: string; rows: Set<string> }

const LONGEST = 200;
const isLetter = (character: string | undefined): boolean => character !== undefined && /[\p{L}\p{N}_]/u.test(character);
/** What a value begins with: its first two words, or its only one. */
const startsOf = (text: string): string[] => { const all = tokensOf(text); return [...all, ...all.slice(1).map((token, i) => `${all[i]} ${token}`)]; };
const tokensOf = (text: string): string[] => text.match(/[\p{L}\p{N}_]+/gu) ?? [];

/** "Mug (bl…": the page has cut off the end. */
const CUT = /\s*(?:…|\.{3})$/;
const joined = (text: string): string => text.replace(/\s+/g, '');
/** Whether a value stands in these texts one after the other, and not only the first digits of a number. */
function standsIn(texts: string[]): (value: string) => boolean {
  const ends = new Set<number>();
  let all = '';
  for (const part of texts.join(' ').split(/\s+/)) ends.add((all += part).length);
  return (value) => {
    const wanted = joined(value);
    for (let at = all.indexOf(wanted); at >= 0; at = all.indexOf(wanted, at + 1)) if (ends.has(at + wanted.length) || !/\d$/.test(wanted) || !/^[.,'’]?\d/.test(all.slice(at + wanted.length))) return true;
    return false;
  };
}

const common = (some: Set<string> | undefined, others: Set<string>): Set<string> => (some ? new Set([...some].filter((one) => others.has(one))) : others);

const columnOf = ({ table, column }: Word): string => `${table} ${column}`;

export const tableId = ({ db, schema, table }: Cell): string => JSON.stringify([db, schema, table]);
export const rowId = ({ key }: Cell): string => JSON.stringify(Object.entries(key ?? {}).sort());

/** Where these words begin in the text. Not inside of longer ones: "Cap" is not in "Capital", and "Pack 1" not in "Pack 1.234,50 ₺". */
function placeOf(text: string, words: string): number {
  for (let at = text.indexOf(words); at >= 0; at = text.indexOf(words, at + 1)) {
    const end = at + words.length;
    if (!isLetter(text[at - 1]) && !isLetter(text[end]) && !(/\d$/.test(words) && /^[.,'’]\d/.test(text.slice(end, end + 2)))) return at;
  }
  return -1;
}

/** Finds the rows that the texts of a page name. */
export class RowNames {
  private readonly words = new Map<string, Word[]>();        // by the first two words of the value
  private readonly columns = new Map<string, Map<string, Word>>();          // by table and column, then by the value
  private readonly lines = new Map<string, string>();        // the values of a column, each between line breaks: one search finds all that hold a word
  private readonly found = new Map<string, Word[]>();        // by the text: a long list asks for the same ones again and again
  private readonly longer = new Map<Word, Word[]>();

  /** `reads`: all that the page read. */
  constructor(reads: CellRead[]) {
    const known = new Map<string, Word>();
    for (const { cell, value } of reads) {
      if (!cell.key || typeof value !== 'string' || value.length > LONGEST || !/\p{L}/u.test(value)) continue;
      const text = value.replace(/\s+/g, ' ').trim(), table = tableId(cell), name = JSON.stringify([table, cell.column, text]);
      let word = known.get(name);
      if (!word) {
        known.set(name, word = { value: text, table, column: cell.column, rows: new Set() });
        const first = tokensOf(text).slice(0, 2).join(' '), others = this.words.get(first);
        if (others) others.push(word);
        else this.words.set(first, [word]);
        const column = this.columns.get(columnOf(word));
        if (column) column.set(text, word);
        else this.columns.set(columnOf(word), new Map([[text, word]]));
      }
      word.rows.add(rowId(cell));
    }
  }

  /**
   * By table, the rows that the texts around a value can be about. A table without an entry is not named, or the texts name several rows of it.
   * `lists`: what only the row of the value says in a list, for each list around it, from the inside out. The inner ones know better.
   * `rows`: all that this row says. A name in there that other rows have too can be the one of this row as well: a person has many tasks.
   */
  rowsIn(lists: string[][], rows: string[][] = []): Map<string, Set<string>> {
    const named = new Map<string, Set<string>>(), settled = new Set<string>();
    for (const [i, texts] of lists.entries()) {
      const own = texts.flatMap((text) => this.wordsIn(text)), others = this.othersIn(own, rows[i] ?? []);
      const here = new Map<string, Set<string>>(), all = others.length ? new Map<string, Set<string>>() : here;      // all: with the names that other rows have too
      for (const word of own) {
        here.set(word.table, common(here.get(word.table), word.rows));
        if (!others.length) continue;
        const same = others.filter((other) => columnOf(other) === columnOf(word));
        all.set(word.table, common(all.get(word.table), same.length ? new Set([word, ...same].flatMap(({ rows }) => [...rows])) : word.rows));
      }
      for (const [table, rows] of here) if (!settled.has(table)) {
        const before = named.get(table), both = before ? common(before, rows) : all.get(table)!;
        if (both.size) named.set(table, both);
        else settled.add(table);
        // The word that named the row stands in other rows of this list too: it may be a label and no name.
        const either = all.get(table)!;
        if (before && !both.size && rows.size && common(before, either).size) named.set(table, new Set([...before, ...either]));
      }
    }
    return named;
  }

  /** The other values of these columns that stand in the row, also in parts: <mark>Mug</mark> (blue). */
  private othersIn(own: Word[], row: string[]): Word[] {
    if (!own.length || !row.length) return [];
    const isHere = standsIn(row), columns = new Set(own.map(columnOf));
    return [...new Set([...row.flatMap((text) => this.wordsIn(text)).filter((word) => columns.has(columnOf(word))),
      ...own.flatMap((word) => this.longerThan(word)).filter(({ value }) => isHere(value))])].filter((word) => !own.includes(word));
  }

  private longerThan(word: Word): Word[] {
    const { value } = word, name = columnOf(word), column = this.columns.get(name)!;
    let longer = this.longer.get(word), lines = this.lines.get(name);
    if (longer) return longer;
    if (lines === undefined) this.lines.set(name, lines = `\n${[...column.keys()].join('\n')}\n`);
    this.longer.set(word, longer = []);
    for (let at = lines.indexOf(value); at >= 0; at = lines.indexOf(value, lines.indexOf('\n', at))) {
      const other = column.get(lines.slice(lines.lastIndexOf('\n', at) + 1, lines.indexOf('\n', at)));
      if (other && other.value !== value) longer.push(other);
    }
    return longer;
  }

  /** The values that stand in this text. In "Mug (blue)" that is no "Mug", if there is one with this name too. */
  private wordsIn(text: string): Word[] {
    let known = this.found.get(text);
    if (!known) {
      known = this.whole(text);
      if (CUT.test(text) && !known.some(({ value }) => value === text)) known = this.startingWith(text.replace(CUT, ''));
      this.found.set(text, known);
    }
    return known;
  }

  /** By column, one for all values that begin like this. */
  private startingWith(start: string): Word[] {
    return start.length < 2 ? [] : [...this.columns.values()].flatMap((words) => {
      const [first, ...more] = [...words.values()].filter(({ value }) => value.startsWith(start));
      return first ? [more.length ? { ...first, value: start, rows: new Set([first, ...more].flatMap(({ rows }) => [...rows])) } : first] : [];
    });
  }

  private whole(text: string): Word[] {
    const found = [...new Set(startsOf(text))].flatMap((first) => this.words.get(first) ?? []).flatMap((word) => {
      const start = placeOf(text, word.value);
      return start < 0 ? [] : [{ word, start, end: start + word.value.length }];
    });
    return found.filter(({ word, start, end }) => !found.some((other) => other.word !== word && columnOf(other.word) === columnOf(word)
      && other.start <= start && other.end >= end)).map(({ word }) => word);
  }
}
