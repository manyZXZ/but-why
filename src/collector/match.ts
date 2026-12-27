import type { CellRead } from '../shared/protocol.js';
import type { Shown } from '../shared/value.js';
import type { History } from './store.js';

export type Source =
  | { kind: 'strong' | 'weak' | 'cache'; read: CellRead; confirmed: boolean }   // confirmed: a piece of evidence confirmed the cell
  | { kind: 'candidates'; reads: CellRead[] }                                   // at most 8
  | { kind: 'computed'; requestId: string; key: string }
  | { kind: 'missing' };
export type Known = Pick<History, 'request' | 'rowsWithKey'>;

/** The cell this text most likely came from. `fed` and `older`: the result of `History.find`. */
export function findSource(_shown: Shown, _fed: CellRead[], _older: CellRead[], _pageRequests: string[], _known: Known): Source {
  return { kind: 'missing' };
}
