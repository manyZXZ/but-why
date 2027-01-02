// Rules that the collector and the page share. No `node:` import.

/** A request with one of these methods never counts as the one that should have saved something. */
export const onlyReads = (method: string): boolean => /^(GET|HEAD|OPTIONS)$/i.test(method);

/** `set NODE_ENV=production && node server.js` leaves a space behind the word on Windows. */
export const isProduction = (name: string | undefined): boolean => name?.trim().toLowerCase() === 'production';

/** A request id begins like the command id until the collector changes. Then the process picks a new beginning. */
export const markOf = (run: string): string => run.slice(0, 8);

/** Prisma did not find the row to change. That write is among those that changed 0 rows. */
export const isNotFound = (code: string | null): boolean => code === 'P2025';

/** What MySQL does with more digits than a column has: it rounds them, the half always up, or cuts them. As `modifier` of the column, where Postgres has a plain number of digits. */
export const roundsUp = (digits: number): number => 10 + digits, cutsOff = (digits: number): number => -2 - digits;

/**
 * Whether a column holds what was sent, or an error comes, in the `sql_mode` that these words name. Without a strict one MySQL changes what does not fit,
 * and two others make something else of the quotes and backslashes in a text.
 */
export const isPlainMode = (words: string): boolean => /STRICT_(?:TRANS|ALL)_TABLES|TRADITIONAL/i.test(words) && !/ANSI|NO_BACKSLASH_ESCAPES/i.test(words);
