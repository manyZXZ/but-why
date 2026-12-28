import { textsIn } from './pick.js';

/** Another row inside of this one: what it says is about itself. */
const ROW = 'li, tr, [role="listitem"], [role="row"]';
const HIDDEN = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'OPTION', 'OPTGROUP', 'title']);      // what `textsIn` leaves out, by the parent of the text
const LISTS = 3;                                             // around one text, from the inside out
const LEVELS = 40;                                           // elements above it
const TEXTS = 30;                                            // with words, in one row: more of them are a section of the page
const PARTS = 100;                                           // and of any kind
const MOST = 12;                                             // that are told of one row
const LENGTH = 200;
const BUDGET = 80_000;                                       // texts looked at per press of Alt

/** `beside`: the texts that no other row of the list has. `row`: all texts of the row, in their order. */
export interface List { beside: string[]; row: string[] }
interface Row { words: Map<string, Element[]>; parts: { text: string; element: Element }[] }

const plain = (data: string): string => {
  const text = data.trim();
  return /\s\s|[^\S ]/.test(text) ? text.replace(/\s+/g, ' ') : text;
};
const hasWords = (text: string): boolean => text.length <= LENGTH && /\p{L}/u.test(text);
const isSeen = (element: Element): boolean => element.checkVisibility({ opacityProperty: true, visibilityProperty: true });

/**
 * What tells a row of a list from its neighbours where no framework says which record it is: the texts with words that no other row has.
 * A button or a label stands in every row, and a number can mean anything.
 */
export class Rows {
  private readonly rows = new Map<Element, Row | null>();
  private readonly lists = new Map<Element, Map<string, Map<string, Element | null>>>();       // by what is around the list, then by the kind of its elements: the row that has a text, null if several have it
  private left = BUDGET;

  /** One for every list that the text stands in, from the inside out. Nothing if there is too much to look at. */
  around(node: Text): List[] {
    const found: List[] = [];
    let row = node.parentElement;
    for (let level = 0; row?.parentElement && row !== document.body && found.length < LISTS && level < LEVELS && this.left > 0; row = row.parentElement, level++) {
      const here = this.rowOf(row);
      if (!here) break;
      const holders = here.words.size ? this.listOf(row, row.parentElement, here.parts.length) : null;
      const beside = holders ? Array.from(here.words).filter(([text, elements]) => holders.get(text) === row && elements.some(isSeen)).map(([text]) => text) : [];
      if (beside.length) found.push({ beside: beside.slice(0, MOST), row: here.parts.filter(({ element }) => isSeen(element)).map(({ text }) => text) });
    }
    return this.left > 0 ? found : [];
  }

  /** Null: too much for a row. */
  private rowOf(row: Element): Row | null {
    const known = this.rows.get(row);
    if (known !== undefined) return known;
    const words: Row['words'] = new Map(), parts: Row['parts'] = [];
    let all = 0;
    for (const { data, parentElement } of textsIn(row, `, ${ROW}`)) {
      this.left--;
      const text = plain(data), element = parentElement!;
      if (++all > PARTS) break;
      if (text.length > LENGTH) continue;
      parts.push({ text, element });
      if (hasWords(text)) words.set(text, [...(words.get(text) ?? []), element]);
      if (words.size > TEXTS) break;
    }
    const made = all > PARTS || words.size > TEXTS ? null : { words, parts };
    this.rows.set(row, made);
    return made;
  }

  /** Null: nothing of its kind stands beside this element. `texts`: how many it has. If the others have as many and that is too much, it is not worth to begin. */
  private listOf({ nodeName }: Element, around: Element, texts: number): Map<string, Element | null> | null {
    const lists = this.lists.get(around) ?? new Map<string, Map<string, Element | null>>();
    this.lists.set(around, lists);
    let holders = lists.get(nodeName);
    if (!holders) {
      lists.set(nodeName, holders = new Map());
      const rows = Array.from(around.children).filter((one) => one.nodeName === nodeName);
      if (rows.length * texts > this.left) this.left = 0;
      if (rows.length > 1) for (const row of rows) this.count(row, holders);
    }
    return holders.size ? holders : null;
  }

  /** Without a filter in the walker, which takes most of the time in a long list. */
  private count(row: Element, holders: Map<string, Element | null>): void {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let isNested: boolean | undefined;
    while (walker.nextNode() && this.left-- > 0) {
      const text = plain((walker.currentNode as Text).data);
      if (!hasWords(text)) continue;
      const holder = holders.get(text);
      if (holder === null || holder === row) continue;
      const element = walker.currentNode.parentElement!, inner = (isNested ??= !!row.querySelector(ROW)) ? element.closest(ROW) : null;
      if (!HIDDEN.has(element.nodeName) && (!inner || inner.contains(row))) holders.set(text, holder ? null : row);
    }
  }
}
