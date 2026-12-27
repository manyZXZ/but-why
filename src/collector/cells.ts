import type { Catalog, CellChanges, Scalar, SqlEvent } from '../shared/protocol.js';

/** What a query read and wrote, cell by cell. */
export async function sqlCells(_event: SqlEvent, _catalog: Catalog): Promise<CellChanges> {
  throw new Error('Not written yet');
}

/** A value as Postgres holds it, in one form. Undefined: it cannot be told. Never throws. */
export function storedText(value: Scalar, _type: string, _timeZone?: string | null): string | null | undefined {
  return value === null ? null : String(value);
}
