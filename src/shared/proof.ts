import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

// The port of a collector that is gone may belong to another program by now. Only the collector knows the answer to a question, and
// every request brings a new one: nobody can have heard the answer before.

const proofOf = (token: string, question: string): string => createHmac('sha256', token).update(question).digest('hex');

/** For a request to the collector with this token: the header with the question, and whether an answer comes from that collector. */
export function askForProof(token: string): { headers: Record<string, string>; isIn(answer: IncomingMessage): boolean } {
  const question = randomUUID(), proof = Buffer.from(proofOf(token, question));
  return {
    headers: { 'x-but-why-question': question },
    isIn({ headers }) {
      const given = Buffer.from(String(headers['x-but-why-proof'] ?? ''));
      return given.length === proof.length && timingSafeEqual(given, proof);
    },
  };
}

/**
 * The token of the collector with this key. A page has to send the key with a question. Everybody can reach the app's port, but only a
 * browser on this machine the collector's, which gives the key out. The app has the token in its environment, and many a bundler writes
 * that into the page: so nobody can get from the token to the key.
 */
export const tokenOf = (key: string): string => createHash('sha256').update(key).digest('hex');

/** Whether the key of this token is in the header, or in the cookie of a browser that a person has confirmed. */
export function hasPageKey(token: string, { headers }: IncomingMessage): boolean {
  const expected = Buffer.from(token);
  return [headers['x-but-why-key'], /(?:^|;\s*)but-why=([\da-f]+)/.exec(headers.cookie ?? '')?.[1]].some((one) => {
    const given = Buffer.from(tokenOf(String(one ?? '')));
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/** The collector's side. Without a question there is no proof: a fixed one could be used again. */
export function giveProof(token: string, { headers }: IncomingMessage, answer: ServerResponse): void {
  const question = headers['x-but-why-question'];
  if (question) answer.setHeader('x-but-why-proof', proofOf(token, String(question)));
}
