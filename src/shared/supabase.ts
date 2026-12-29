import type { RowKey, Scalar } from './protocol.js';

// What the page and the collector say to each other about supabase-js. It asks the database from the page, so no process of the app sees that.

/** One request, once it is answered. Its headers stay in the page: they hold the session of the person who uses it. */
export interface RestCall { id: string;                      // `page-` and a UUID, given by the page
  base: string; schema: string; table: string;               // base: the address up to `/rest/v1`
  rpc: boolean;                                              // `table` is a function of the database
  method: string; query: [string, string][]; prefer: string;
  status: number; range: string | null;                      // range: `Content-Range`, the only place that tells how many rows a write changed
  body: unknown; json: unknown; cut: boolean;                // of a long list only the first rows. cut: the page could not read all of the answer
  sent: number; got: number;                                 // how many rows `body` and `json` had
  left: number | null;                                       // after a DELETE: how many of the rows it asked for are still there. null: not known
  at: number; done: number; clickId: string | null; label: string | null;
  job: string | null;                                        // the same for all requests that one call of a function has sent
  places: { file: string; line: number; column: number; name: string | null }[] }    // the calls that led to it, the innermost first. name: of the function around it

/** A cell that only the page can look at, with the session that it has. */
export interface Look { base: string; schema: string; table: string; column: string; key: RowKey }
/** What it found there. */
export type Looked = { stored: Scalar } | { gone: true } | { error: string };

const OWN = 'supabase ';
/** The name of the database behind such an address. */
export const databaseAt = (base: string): string => OWN + base;
export const isInPage = (db: string): boolean => db.startsWith(OWN);
export const addressIn = (db: string): string => db.slice(OWN.length);
export const PAGE_ID = /^page-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
export const MOST_ROWS = 200;                                // of an answer, as from every other database
