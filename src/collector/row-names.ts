import type { Cell, CellRead } from '../shared/protocol.js';

/** What a column says about some rows of its table. */
interface Word { value: string; table: string; column: string; rows: Set<string> }

const LONGEST = 200;
const isLetter = (character: string | undefined): boolean => character !== undefined && /[\p{L}\p{N}_]/u.test(character);
const tokensOf = (text: string): string[] => text.match(/[\p{L}\p{N}_]+/gu) ?? [];

const common = (some: Set<string> | undefined, others: Set<string>): Set<string> => (some ? new Set([...some].filter((one) => others.has(one))) : others);

export const tableId = ({ db, schema, table }: Cell): string => JSON.stringify([db, schema, table]);
export const rowId = ({ key }: Cell): string => JSON.stringify(Object.entries(key ?? {}).sort());

/** Where these words begin in the text. Not inside of longer ones: "Cap" is not in "Capital". */
function placeOf(text: string, words: string): number {
  for (let at = text.indexOf(words); at >= 0; at = text.indexOf(words, at + 1)) if (!isLetter(text[at - 1]) && !isLetter(text[at + words.length])) return at;
  return -1;
}

/** Finds the rows that the texts of a page name. */
export class RowNames {
  private readonly words = new Map<string, Word[]>();        // by the first word of the value

  /** `reads`: all that the page read. */
  constructor(reads: CellRead[]) {
    const known = new Map<string, Word>();
    for (const { cell, value } of reads) {
      if (!cell.key || typeof value !== 'string' || value.length > LONGEST || !/\p{L}/u.test(value)) continue;
      const text = value.replace(/\s+/g, ' ').trim(), table = tableId(cell), name = JSON.stringify([table, cell.column, text]);
      let word = known.get(name);
      if (!word) {
        known.set(name, word = { value: text, table, column: cell.column, rows: new Set() });
        const [first = ''] = tokensOf(text), others = this.words.get(first);
        if (others) others.push(word);
        else this.words.set(first, [word]);
      }
      word.rows.add(rowId(cell));
    }
  }

  /**
   * By table, the rows that the texts around a value can be about. A table without an entry is not named, or the texts name several rows of it.
   * `lists`: what only the row of the value says in a list, for each list around it, from the inside out. The inner ones know better.
   */
  rowsIn(lists: string[][]): Map<string, Set<string>> {
    const named = new Map<string, Set<string>>(), settled = new Set<string>();
    for (const texts of lists) {
      const here = new Map<string, Set<string>>();
      for (const { table, rows } of texts.flatMap((text) => this.wordsIn(text))) here.set(table, common(here.get(table), rows));
      for (const [table, rows] of here) if (!settled.has(table)) {
        const both = common(named.get(table), rows);
        if (both.size) named.set(table, both);
        else settled.add(table);
      }
    }
    return named;
  }

  /** The values that stand in this text. In "Mug (blue)" that is no "Mug", if there is one with this name too. */
  private wordsIn(text: string): Word[] {
    const found = [...new Set(tokensOf(text))].flatMap((first) => this.words.get(first) ?? []).flatMap((word) => {
      const start = placeOf(text, word.value);
      return start < 0 ? [] : [{ word, start, end: start + word.value.length }];
    });
    return found.filter(({ word, start, end }) => !found.some((other) => other.word !== word && other.word.table === word.table && other.word.column === word.column
      && other.start <= start && other.end >= end)).map(({ word }) => word);
  }
}
