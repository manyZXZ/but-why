// What the hook of MongoDB and the collector say to each other. Everything else about an event is as in `protocol.ts`.
import type { Failure, Place, Seen } from './protocol.js';

/**
 * A value of a document. What JSON has goes as it is, everything else says what it is, so that a document with a field called `is` is
 * no riddle. is: the name of the BSON type (`objectId`, `date`, `long`, `decimal`, `uuid`), as: its text (a date as ISO text with Z).
 * omitted: binary data, code, texts over 2,000 characters, and what lies too deep or behind too many others.
 */
export type DocValue = string | number | boolean | null | { is: string; as: string } | { list: DocValue[] } | { doc: Record<string, DocValue> } | { omitted: true };

export interface DocWrite {
  does: 'insert' | 'update' | 'replace' | 'delete';
  row: DocValue | null;                                      // `_id` of the one document that this write can have touched. null: not known, or several
  rowIsNew: boolean | null;                                  // the write has made it. null: not known
  filter: DocValue | null;                                   // which documents it asked for
  change: DocValue | null;                                   // the new document, or the operators ($set, $inc, …). null: not to be told, as for a pipeline
  elements?: DocValue | null;                                // `arrayFilters`: which elements $[name] in `change` stands for
  many: boolean; upsert: boolean;
  matched: number | null; changed: number | null;            // documents. null: the answer does not tell it for this write alone
  removed: number | null;
  returned: 'before' | 'after' | null;                       // `docs` of the event is this one document, as it was before or after the write
}

/** One operation of the driver, once, however often the driver has sent it. */
export interface DocsEvent extends Seen { t: 'docs'; db: string; tx: string | null; database: string; collection: string;
  does: string;                                              // the command: find, aggregate, distinct, count, insert, update, delete, findAndModify, bulkWrite
  writes: DocWrite[];
  asked?: DocValue[];                                        // the filters of a read, only to know the secrets in them
  docs: DocValue[];                                          // the documents that came back, 200 at most
  shape: 'whole' | 'part' | 'computed';                      // part: a projection has left fields out. computed: a field may be no field of the database, as after `aggregate`
  truncated: boolean; error: Failure | null; stack?: Place[] }

/** A step on the way to a field: its name, the element of a list with this `_id`, or the element at this place of a list. */
export type Step = string | { id: string } | { at: number };

/** `settings.prefix`, `items[66f…].count`, `tags[#0]`. null: a name that cannot stand in it. */
export function pathOf(steps: Step[]): string | null {
  if (steps.some((step) => (typeof step === 'string' ? !step || /[.[\]]/.test(step) : 'id' in step && /[[\]]|^#|^\*$/.test(step.id)))) return null;
  return steps.map((step, i) => (typeof step === 'string' ? `${i ? '.' : ''}${step}` : 'id' in step ? `[${step.id}]` : `[#${step.at}]`)).join('');
}

export function stepsOf(path: string): Step[] {
  return Array.from(path.matchAll(/\[#(\d+)\]|\[([^\]]*)\]|[^.[\]]+/g), ([name, at, id]) => (at !== undefined ? { at: Number(at) } : id !== undefined ? { id } : name));
}

// ---- What a write names. Beside the paths above there are `items[*].count` for any element of a list, and `tags[#]` for any that has no `_id`. '': the whole document.

export type AnyStep = Step | { any: true };

export function patternOf(steps: AnyStep[]): string {
  return steps.map((step, i) => (typeof step === 'string' ? `${i ? '.' : ''}${step}` : 'any' in step ? '[*]' : 'id' in step ? `[${step.id}]` : `[#${step.at}]`)).join('');
}

function fits(a: Step, b: Step): boolean {
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  for (const [one, other] of [[a, b], [b, a]] as const) if ('id' in one && (one.id === '*' || (one.id === '#' && 'at' in other))) return true;
  return 'id' in a ? 'id' in b && a.id === b.id : 'at' in b && a.at === b.at;
}

/** Whether `path` is this place of a document or one inside of it. */
export function covers(pattern: string, path: string): boolean {
  if (pattern === path) return true;
  const all = stepsOf(pattern), steps = stepsOf(path);
  return all.length <= steps.length && all.every((step, i) => fits(step, steps[i]!));
}

/** The field is in an element of a list that has no `_id`. Another one may stand at its place by now, so nothing that happened to it is known. */
export const isPlaced = (path: string): boolean => /\[#\d*\]/.test(path);
/** The path of the outermost list whose element is only known by its place. */
export const listOf = (path: string): string => path.slice(0, path.search(/\[#\d*\]/));

/** The names on a path, without the elements of lists. */
export const namesOn = (path: string): string[] => stepsOf(path).filter((step) => typeof step === 'string');
/** The path of the document or the element that the field is in. */
export const placeOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('.')));
/** What the code calls the field: the last name on its path. */
export const lastName = (path: string): string => namesOn(path).at(-1) ?? path;
