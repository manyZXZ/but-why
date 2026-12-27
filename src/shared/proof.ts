import { createHash } from 'node:crypto';

/** What every answer of the collector with this token has in its header `x-but-why-proof`. A program that got the port of a dead collector does not know it. */
export const proofOf = (token: string): string => createHash('sha256').update(token).digest('hex');
