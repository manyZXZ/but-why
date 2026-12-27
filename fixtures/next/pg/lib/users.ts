import { query } from './db';

export type User = { id: string; name: string; coins: number };

/** On top of the other helper: one row, or none. */
export async function one<Row extends object>(text: string, params: unknown[]): Promise<Row | undefined> {
  const { rows } = await query<Row>(text, params);
  return rows[0];
}
