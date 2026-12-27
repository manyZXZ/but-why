import type { Call } from './context.js';
import type { Frame } from './site.js';

export interface Claim { call: Call; db: string }

/**
 * Prisma's adapter sends its queries through `pg` too. This function says whose a query is. Null: the app's own.
 * 'hidden': Prisma's, and Prisma reports it itself; only `tx` events are sent. A claim: sent as `sql` for this call and database.
 */
export type Claimer = (text: string, values: unknown[], frames: Frame[]) => Claim | 'hidden' | null;

export function claimQueries(_claimer: Claimer): void {}

export function watchClient(_Client: Function): void {}

export function watchPool(_Pool: Function): void {}

/** One name per database a connection points to. */
export function dbOf(config: { host?: string; port?: number; database?: string; user?: string }): string {
  return `${config.host ?? 'localhost'}:${config.port ?? 5432}/${config.database ?? config.user ?? ''}`;
}
