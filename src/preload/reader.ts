import type { Cell, Scalar } from '../shared/protocol.js';

/** Tells the tool how to ask this database on a connection of its own. The first time it also sends the catalog. */
export function addReader(_db: string, _query: (sql: string, params: Scalar[]) => Promise<Scalar[][]>): void {}

/** What Postgres holds in this cell now, as text. Undefined: the row is gone. */
export async function readCell(_cell: Cell, db: string): Promise<string | null | undefined> {
  throw new Error(`No reader for ${db}`);
}

export async function refreshCatalog(_db: string): Promise<void> {}
