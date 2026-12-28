import type { DocValue, DocWrite } from '../shared/docs.js';
import { HIDDEN } from '../shared/sentences.js';
import { isSecretPath } from '../shared/value.js';

/** Also for a path with a place in a list, `bots.0.token`. isText: under a name like `tokens` a text is one of them, and a number their count. */
const isSecretField = (path: string, isText = false): boolean => isSecretPath(`${path.replace(/\.(?:\d+|\$[^.]*)(?=\.|$)/g, '[#]')}${isText ? '[#]' : ''}`);

/** The texts of all values in secret fields, wherever they are in a filter or a change. */
function secretsIn(value: DocValue | null | undefined, names: string[] = []): string[] {
  if (value === null || value === undefined || typeof value === 'boolean') return [];
  if (typeof value === 'object') {
    if ('doc' in value) return Object.entries(value.doc).flatMap(([name, inner]) => secretsIn(inner, name.startsWith('$') ? names : [...names, name]));
    if ('list' in value) return value.list.flatMap((inner, at) => secretsIn(inner, [...names, String(at)]));
    if ('omitted' in value) return [];
  }
  return names.length && isSecretField(names.join('.'), typeof value === 'string') ? [String(typeof value === 'object' ? value.as : value)] : [];
}

/** One or two letters are also a part of other words. */
const without = (text: string, secret: string): string => (secret.length > 2 ? text.replaceAll(secret, HIDDEN)
  : text.replace(/[\p{L}\p{N}]+|[^\p{L}\p{N}]+/gu, (word) => (word === secret ? HIDDEN : word)));

/** Mongoose: `Cast to Number failed for value "…" (type string) at path "pin"`. */
const CAST = /(failed for value )[^]*?( \(type \w+\)[^"]* at path "([^"]*)")/g;

/** The message of an error without the secrets in it. MongoDB quotes the key that is there already, and Mongoose what did not fit. */
export function safeMessage(message: string, writes: DocWrite[]): string {
  const secrets = new Set(writes.flatMap(({ filter, change, elements }) => [filter, change, elements].flatMap((part) => secretsIn(part))));
  const text = Array.from(secrets).filter(Boolean).sort((a, b) => b.length - a.length)
    .reduce(without, message.replace(CAST, (all, before: string, after: string, path: string) => (isSecretField(path) ? `${before}"${HIDDEN}"${after}` : all)));
  // `{ apiToken: "…" }`, maybe of a field that the write did not name. The value can hold anything, so all that follows goes with it.
  const named = Array.from(text.matchAll(/[{,]\s?([^\s{},:"]+): /g)).find(({ 0: { length }, 1: name, index }) => isSecretField(name!, text[index + length] === '"'));
  if (!named) return text;
  const start = named.index + named[0].length;
  return text.slice(0, start) + HIDDEN + (/\s?\}[^}]*$/.exec(text.slice(start))?.[0] ?? '');
}
