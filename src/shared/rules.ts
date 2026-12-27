// Rules that the collector and the page share. No `node:` import.

/** A request with one of these methods never counts as the one that should have saved something. */
export const onlyReads = (method: string): boolean => /^(GET|HEAD|OPTIONS)$/i.test(method);

/** The id of a request begins like the id of its command. So a request that the collector does not know is either late or older than the tool. */
export const markOf = (run: string): string => run.slice(0, 8);

/** Prisma did not find the row to change. That write is among those that changed 0 rows. */
export const isNotFound = (code: string | null): boolean => code === 'P2025';
