import type { Dialect, Stored } from '../shared/protocol.js';
import type { Query } from './sql.js';

/** The same as `readSql` for a database that is not Postgres. */
export function readOther(_text: string, _params: Stored[], _dialect: Dialect, _names?: string[]): Query | null {
  return null;
}
