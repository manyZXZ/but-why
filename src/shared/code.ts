import type { Site } from './protocol.js';

/** A place in the code as the page knows it. `file`: a path or an address; without `line` only the file is known. Both numbers start at 1. */
export interface CodePlace { file: string; line?: number | undefined; column?: number | undefined;
  tag: string | null }                                       // what is written there: an element, or a component by the name in its own file. Null: a component without a known name
/** What the page tells about the text that was clicked, so that the collector can find it in the project's files. */
export interface CodeHint {
  text: string;                                              // all of the text, not only the clicked number in it
  tag: string; id: string; classes: string[];                // of the element around it
  nth: number; of: number;                                   // which one it is, from 0, of the same texts in the same kind of element
  places: CodePlace[] }                                      // from the framework: the element first, then the components around it from the inside out

/** Where a value that did not come from the database stands in the code. */
export interface InCode {
  how: 'hand' | 'constant' | 'computed';                     // hand: the page's own text; constant: a number or a text that something else puts on the page; computed: nothing in the code can be it
  exact: boolean;                                            // this very place, and not only one with the same value
  isNumber: boolean;
  site: Site | null;                                         // of the value. Null: computed
  form: string | null;                                       // how the code writes it, if that is not what the screen shows
  shownAt: Site | null;                                      // the line that puts it on the page, if that is another one
  givenBy: Site | null;                                      // the line that hands it to that component
  name: string | null;                                       // what the code calls it there, if that is one name
  plain?: string;                                            // a number of Python under `KEYS`: the name to judge it by, which is not the one on the card
  written: string | null;                                    // the code of `site`, or else of `givenBy`, or else of `shownAt`
  others: Site[]; more: number;                              // the same value in other places; more: how many are left out
  count: number | null }                                     // computed: how often the code has this value all the same. Null: not all files were read

export const MOST_PLACES = 6, MOST_HINTS = 20;
