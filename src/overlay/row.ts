import { textsIn } from './pick.js';

/** Another row inside of this one: what it says is about itself. */
const ROW = 'li, tr, [role="listitem"], [role="row"]';
const LISTS = 3;                                             // around one text, from the inside out
const TEXTS = 30;                                            // with words, in one row: more of them are a section of the page
const MOST = 12;                                             // that are told of one row
const LENGTH = 200;
const BUDGET = 50_000;                                       // texts looked at per press of Alt

/**
 * What tells a row of a list from its neighbours where no framework says which record it is: the texts with words that no other row has.
 * A button or a label stands in every row, and a number can mean anything.
 */
export class Rows {
  private readonly words = new Map<Element, Set<string>>();
  private readonly lists = new Map<Element, Map<string, Map<string, number>>>();       // by what is around the list, then by the kind of its elements: how many of them have a text
  private left = BUDGET;

  /** These texts, once for every list that the text stands in, from the inside out. Nothing if there is too much to look at. */
  around(node: Text): string[][] {
    const found: string[][] = [];
    for (let row = node.parentElement; row?.parentElement && row !== document.body && found.length < LISTS; row = row.parentElement) {
      const words = this.wordsIn(row);
      if (words.size > TEXTS) break;
      const rows = words.size ? this.listOf(row, row.parentElement) : null, own = rows ? Array.from(words).filter((text) => rows.get(text) === 1) : [];
      if (own.length) found.push(own.slice(0, MOST));
    }
    return this.left < 0 ? [] : found;
  }

  private wordsIn(row: Element): Set<string> {
    let words = this.words.get(row);
    if (words) return words;
    this.words.set(row, words = new Set());
    for (const { data, parentElement } of textsIn(row)) {
      if (--this.left < 0) break;
      const text = data.replace(/\s+/g, ' ').trim(), inner = parentElement!.closest(ROW);
      if (text.length <= LENGTH && /\p{L}/u.test(text) && (!inner || inner.contains(row))) words.add(text);
    }
    return words;
  }

  /** Null: nothing of its kind stands beside this element. */
  private listOf({ nodeName }: Element, around: Element): Map<string, number> | null {
    const lists = this.lists.get(around) ?? new Map<string, Map<string, number>>();
    this.lists.set(around, lists);
    let rows = lists.get(nodeName);
    if (!rows) {
      const all = Array.from(around.children).filter((one) => one.nodeName === nodeName);
      lists.set(nodeName, rows = new Map());
      if (all.length > 1) for (const row of all) for (const text of this.wordsIn(row)) rows.set(text, (rows.get(text) ?? 0) + 1);
    }
    return rows.size ? rows : null;
  }
}
