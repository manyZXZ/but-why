// What the tool asks a database, for the process of the app and for the collector. Nothing in this folder imports from `preload`, where loading a file can change the process.
import type { Catalog, Cell, Scalar } from '../shared/protocol.js';

/** `keep`: how many ms the connection stays for the next question. */
export type Ask = (sql: string, params: Scalar[], keep?: number) => Promise<Scalar[][]>;
/** What the tool asks a kind of database. One for each name: it may keep what it learns. */
export interface Questions {
  /** `keep` is for `ask`. */
  catalog(ask: Ask, keep: number): Promise<Omit<Catalog, 'db'>>;
  /** What the database holds in this cell now, as a text that `storedText` reads. Undefined: the row is gone. */
  cell(ask: Ask, cell: Cell): Promise<string | null | undefined>;
  /** False: the last catalog lacks something that `cell` needs. */
  knows?(cell: Cell): boolean;
}

export const LIMIT = 2_000;                                  // ms for one query
export const KEEP = 500;                                     // for the other values of a card. No longer: `drop database` waits for it
export const NO_WAY = 'no way';                              // the code of an error that comes again each time: a second connection cannot be had, or does harm

export const noWay = (reason: string): Error => Object.assign(new Error(reason), { code: NO_WAY });
