import { createHash } from 'node:crypto';

/** What the collector with this token answers to `/health`. A program that got the port of a dead collector does not know it. */
export const proofOf = (token: string): string => createHash('sha256').update(token).digest('hex');
