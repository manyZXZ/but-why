import type { Scalar } from '../shared/protocol.js';
import { sameValue } from '../shared/value.js';
import { piecesOf, type Piece } from './pick.js';

/** A text in one of these is one of the values that can be chosen, whichever of them is set. */
export const CHOICE = ['button', 'label', 'option', 'summary', ...['button', 'tab', 'radio', 'option', 'menuitem', 'menuitemradio', 'switch', 'checkbox'].map((role) => `[role="${role}"]`)].join();
/** A draft, or no text of the page at all. */
const NO_TEXT = 'select, textarea, script, style, noscript, template, but-why';
const CHECKS = 10_000;                                       // comparisons with a date per press of Alt

const digitsOf = (text: string): string => text.replace(/\D/g, '').replace(/^0+|0+$/g, '');
const lengthOf = (number: string): number => number.match(/\p{Nd}/gu)?.length ?? 0;
/** The number with fewer decimals, as a page may show it: 4.25 as 4 or 4.3. */
const rounded = (number: string): string[] => Array.from({ length: number.split('.')[1]?.length ?? 0 }, (_, decimals) => Number(number).toFixed(decimals));
/** The number in `− 2 +`: it is only chosen. */
const isBetweenButtons = ({ previousElementSibling: before, nextElementSibling: after }: Element): boolean => !!before?.matches('button') && !!after?.matches('button');
const isLetter = (character: string | undefined): boolean => character !== undefined && /[\p{L}\p{N}_]/u.test(character);

/** Whether these words stand in the text, and not inside of longer ones: "ship" is not in "shipped". */
function hasWords(text: string, words: string): boolean {
  for (let at = text.indexOf(words); at >= 0; at = text.indexOf(words, at + 1)) if (!isLetter(text[at - 1]) && !isLetter(text[at + words.length])) return true;
  return false;
}

/** The children of the list with one of these elements in them. Null: one of the elements is outside of the list. */
function rowsWith(elements: Element[], list: Element): Set<Element> | null {
  const rows = new Set<Element>();
  for (let at of elements) {
    while (at.parentElement !== list) {
      if (!at.parentElement) return null;
      at = at.parentElement;
    }
    rows.add(at);
  }
  return rows;
}

/** What the texts of the page show. They are collected once per press of Alt, and only if somebody asks. */
export class Written {
  private texts: Text[] | null = null;
  private numbers: Map<string, Piece[]> | null = null;       // the pieces with a number, by its digits without the zeros at both ends
  private readonly places = new Map<Scalar, { elements: Element[]; inList: Map<Element, Set<Element> | null> } | null>();   // null: nobody can tell
  private left = CHECKS;

  constructor(private readonly locales: string[]) {}

  /**
   * Whether the page shows this value somewhere, or nobody can tell. A choice does not count, and neither does what is typed or selected.
   * `row`: the elements in a list that are about the record with this value. The other rows of that list are about something else.
   */
  shows(value: Scalar, row: Element[]): boolean {
    let places = this.places.get(value);
    if (places === undefined) {
      const elements = this.find(value);
      this.places.set(value, places = elements && { elements, inList: new Map() });
    }
    if (!places) return true;
    const list = row[0]?.parentElement, { elements, inList } = places;
    if (!list) return elements.length > 0;
    let rows = inList.get(list);
    if (rows === undefined) inList.set(list, rows = rowsWith(elements, list));
    return rows === null || row.some((element) => rows.has(element));
  }

  /** Null: an empty value cannot be seen, a long fraction gets rounded, for 0 a page may have words like "Sold out!", and there may be too many dates to compare. */
  private find(value: Scalar): Element[] | null {
    const text = String(value ?? ''), isNumber = /^-?\d+(?:\.\d+)?$/.test(text), isDate = /^\d{4}-\d\d-\d\d/.test(text);
    if (!text || (isNumber && /\.\d{3}/.test(text))) return null;
    this.texts ??= this.collect();
    const pieces = isNumber || isDate ? this.pieces(isDate ? null : digitsOf(text)) : [];
    if (isDate && (this.left -= pieces.length) < 0) return null;
    const nodes = isNumber || isDate ? pieces.filter((piece) => sameValue(piece.text, value, this.locales)).map(({ node }) => node) : this.texts.filter(({ data }) => hasWords(data, text));
    // "$20.00" has all its decimals: it is no 19.99.
    if (isNumber) for (const number of rounded(text)) {
      nodes.push(...this.pieces(digitsOf(number)).filter((piece) => lengthOf(piece.text) === lengthOf(number) && sameValue(piece.text, number, this.locales)).map(({ node }) => node));
    }
    if (isNumber && !nodes.length && Number(text) === 0 && !this.isTyped(value)) return null;
    return nodes.map((node) => node.parentElement!).filter((element) => !element.closest(`${CHOICE}, ${NO_TEXT}`) && !isBetweenButtons(element));
  }

  private isTyped(value: Scalar): boolean {
    return Array.from(document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea')).some((field) => sameValue(field.value, value, this.locales));
  }

  private collect(): Text[] {
    const texts: Text[] = [], walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) texts.push(walker.currentNode as Text);
    return texts;
  }

  /** Those with these digits, or with digits of another script. Null: all of them. */
  private pieces(digits: string | null): Piece[] {
    if (!this.numbers) {
      this.numbers = new Map();
      for (const node of this.texts!) if (/\p{Nd}/u.test(node.data)) for (const piece of piecesOf(node, this.locales)) {
        const own = digitsOf(piece.text), same = this.numbers.get(own);
        if (same) same.push(piece);
        else this.numbers.set(own, [piece]);
      }
    }
    return digits === null ? Array.from(this.numbers.values()).flat() : [...this.numbers.get(digits) ?? [], ...(digits && this.numbers.get('') || [])];
  }
}
