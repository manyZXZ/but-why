import type { Collector } from './server.js';

/** Answers `POST /api/<name>` from the page. An error in here becomes `{ error }` with status 200. */
export async function answerPage(_collector: Pick<Collector, 'store' | 'readNow' | 'root'>, name: string, _body: unknown): Promise<unknown> {
  throw new Error(`Unknown request: ${name}`);
}
