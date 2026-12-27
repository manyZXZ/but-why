import type { CellRead, CellWrite, Cell, Failure, RowKey, Scalar, Site, TableName, TableWrite } from '../shared/protocol.js';

export interface RequestInfo { id: string; run: string; method: string; path: string; status: number | null; at: number;
  tab: string | null; clickId: string | null; label: string | null;                            // of a child request: taken from the outermost parent
  writes: number;                                            // confirmed write queries, also those whose row is not known, without those that changed 0 rows
  tableWrites: TableWrite[]; rolledBack: Site | null;        // rolledBack: the line of the last write that was rolled back
  queries: (Site | null)[];                                  // the line of every database query, also of those without cells
  errors: (Failure & { site: Site | null; write: boolean })[];
  truncated: boolean; unanswered: boolean }                  // unanswered: no answer came from a child request
export type Now = { stored: string | null } | { gone: true } | { error: string };
export interface KnownRow { table: TableName; key: RowKey; values: Record<string, Scalar> }     // values: last seen, by the names the code uses

/** What the match, the diagnosis and the card read from the history. */
export interface History {
  reads(requestIds: string[]): CellRead[];                   // with child requests and with what the requests wrote themselves (fromWrite)
  find(text: string, locales: string[], requestIds: string[]): { fed: CellRead[]; older: CellRead[] };   // that fit the text; older: only from the runs of these requests, cells they did not read
  rowsWithKey(keyValue: string): KnownRow[];                 // known rows with this value in their key
  writes(cell: Cell): CellWrite[];                           // confirmed, newest first
  tableWrites(table: TableName): TableWrite[];               // confirmed, rows not 0, newest first; also those whose table is not known
  request(id: string): RequestInfo | undefined;              // with the reads, writes and errors of its children
  action(tab: string): RequestInfo[];                        // the last action of that tab
  readonly forgotWrites: boolean;                            // a write was dropped because of the limit
}
