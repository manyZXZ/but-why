import type { Catalog, CellChanges, Models, ObjectsEvent } from '../shared/protocol.js';

/** What an operation of Prisma or a relational query of Drizzle read and wrote, cell by cell. */
export function objectCells(_event: ObjectsEvent, _models: Models, _catalog: Catalog): CellChanges {
  throw new Error('Not written yet');
}
