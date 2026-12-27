import type { Scalar } from './protocol.js';

/** An object that carries the value on screen: found by the page, read by the collector. */
export interface Evidence { from: 'json' | 'react'; requestId: string | null;
  key: string; siblings: Record<string, Scalar>;             // key: the field of the value; siblings: the other scalar fields of the object
  distance: number;                                          // from the component that made the text; 99 for json
  row: 'none' | 'bound' | 'loose';                           // reached without an array; every array element is tied to a React key above the text; not tied
  passed: boolean;                                           // the component got the value alone, as a prop, and this object is somewhere else in it
  asProp: boolean }                                          // the props themselves of a component that got the value alone
export interface Shown { text: string; locales: string[]; evidence: Evidence[]; rowHints: string[];   // rowHints: the React keys above, from the inside out
  rival: boolean; literal: boolean; cut: boolean }           // rival: something else has the same value; literal: React got the number as a string of plain digits; cut: the search hit its limit

/** Whether this column holds something that must not be shown. */
export function isSecret(column: string): boolean {
  return /pass|secret|token|apikey/i.test(column);
}

/** Whether this text on screen shows this value. */
export function sameValue(text: string, value: Scalar, _locales: string[]): boolean {
  return value !== null && text.trim() === String(value);
}

/** Finds by `sameValue` without walking through every value. */
export class ValueIndex<T> {
  private entries: { value: Scalar; item: T }[] = [];

  add(value: Scalar, item: T): void {
    this.entries.push({ value, item });
  }

  delete(value: Scalar, item: T): void {
    this.entries = this.entries.filter((entry) => entry.value !== value || entry.item !== item);
  }

  find(text: string, locales: string[]): T[] {
    return this.entries.filter((entry) => sameValue(text, entry.value, locales)).map((entry) => entry.item);
  }
}
