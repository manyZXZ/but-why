// Which document a write has touched, when neither its filter nor the answer names the `_id`. It is asked for by a unique key, and only
// where nothing can have come between the write and the question.
import type { DocWrite } from '../shared/docs.js';
import { equalitiesIn, type Told, type Wanted } from './mongo-events.js';
import type { Raw } from './bson.js';

type Touched = string[] | null;                              // fields. null: any
/** What else was going on around a write. */
export interface Moment {
  /** Null: outside of a transaction. Else what the writes before it in the same transaction have touched. */
  earlier: Set<string> | 'any' | null;
  /** Whether nothing of this process can have touched these fields since the write was sent. */
  isQuiet(fields: string[]): boolean;
}
/** A write that is on its way. */
export interface Flight { since: number; touches: () => Told[] }
export interface Index { fields: string[]; key: string; isUnique: boolean }      // key: as JSON, for `hint`
/** `whole`: the filter of the write itself, else only the values of `fields`. `at`: in the clock of the server, null: now. `isBefore`: the moment before that. */
export interface Question { index: Index; whole: Raw | null; fields: [name: string, value: Raw][]; at: Raw | null; isBefore: boolean; mustBeQuiet: boolean }

const MOST = 500;                                            // names of fields of one collection: some apps make them from ids
let count = 0;
const flights = new Set<Flight>();
const lasts = new Map<string, { any: number; fields: Map<string, number> }>();                   // by collection: which write was the last one that touched it
const inside = new WeakMap<object, Map<string, Set<string> | 'any'>>();                          // by transaction and collection

const placeOf = (db: string, { collection }: Pick<Told, 'collection'>): string => `${db} ${collection}`;
const namesOf = (path: string): string[] => path.split('.').filter((name) => !/^(?:\d+|\$.*)$/.test(name));

function meets(a: string, b: string): boolean {
  const [one, other] = [namesOf(a), namesOf(b)];
  return one.every((name, i) => other[i] === undefined || other[i] === name);
}

const touches = (touched: Iterable<string> | 'any' | null, fields: string[]): boolean =>
  touched === null || touched === 'any' || Array.from(touched).some((name) => fields.some((field) => meets(name, field)));

export function writeBegins(parts: () => Told[]): Flight {
  let known: Told[] | undefined;
  const flight = { since: count, touches: () => known ??= parts() };
  flights.add(flight);
  return flight;
}

export const writeEnds = (flight: Flight | null): void => { if (flight) flights.delete(flight); };

/** Notes what a write has touched. `transaction`: null outside of one. */
export function noteWrite(db: string, part: Told, transaction: object | null, flight: Flight | null): Moment {
  const place = placeOf(db, part), last = lasts.get(place) ?? { any: 0, fields: new Map<string, number>() }, since = flight?.since ?? 0;
  const { touched } = part, no = ++count;
  lasts.set(place, last);
  if (!touched || last.fields.size > MOST) [last.any, last.fields] = [no, new Map()];
  else for (const name of touched) last.fields.set(name, no);
  let earlier: Moment['earlier'] = null;
  if (transaction) {
    const mine = inside.get(transaction) ?? new Map<string, Set<string> | 'any'>(), before = mine.get(place) ?? new Set<string>();
    inside.set(transaction, mine);
    earlier = before === 'any' ? before : new Set(before);
    mine.set(place, before === 'any' || !touched ? 'any' : new Set([...before, ...touched]));
  }
  const isQuiet = (fields: string[]): boolean => last.any <= since && !Array.from(last.fields).some(([name, no]) => no > since && touches([name], fields))
    && !Array.from(flights).some((other) => other.touches().some((told) => told.collection === part.collection && touches(told.touched, fields)));
  return { earlier, isQuiet };
}

/** Whether a question could help at all. Cheap: it is the answer for most writes. */
export const canAsk = ({ writes, wanted }: Told): boolean => wanted.some((each, i) => each && mayExist(writes[i]!) && equalitiesIn(each.filter).size > 0);
const mayExist = ({ matched, removed }: DocWrite): boolean => matched !== 0 && removed !== 0;

/** `canLookBack`: the server tells what a collection held at an earlier moment. Null: no question would have a sure answer. */
export function questionFor(part: Told, i: number, { earlier }: Moment, indexes: Index[], canLookBack: boolean): Question | null {
  const write = part.writes[i]!, wanted = part.wanted[i], { own, answered } = part.times, isDelete = write.does === 'delete';
  if (!wanted || !mayExist(write)) return null;
  const equal = equalitiesIn(wanted.filter), isOne = write.matched === 1 || write.removed === 1;
  const find = (fits: (index: Index) => boolean): Index | undefined =>
    indexes.filter((index) => index.fields.every((field) => equal.has(field)) && fits(index)).sort((a, b) => Number(b.isUnique) - Number(a.isUnique))[0];
  const question = (index: Index | undefined, more: Partial<Question>): Question | null =>
    index ? { index, whole: null, fields: index.fields.map((field) => [field, equal.get(field)!]), at: null, isBefore: false, mustBeQuiet: false, ...more } : null;

  if (earlier) {
    // Nobody else sees what a transaction has done, so its documents are still there as they were, and it keeps others from changing them.
    if (!answered || !canLookBack) return null;
    return question(find(({ fields, isUnique }) => (isUnique || isOne) && !touches(earlier, fields)), { at: answered });
  }
  // The server says when this write happened. The moment before, its own filter finds what it was about to change.
  if (own && canLookBack && part.isAlone && isOne && (write.changed !== null || isDelete)) {
    const index = indexes.find(({ fields: [first] }) => equal.has(first!));
    return question(index, { whole: wanted.filter, fields: [], at: own, isBefore: isDelete || write.changed! > 0 });
  }
  if (isDelete) return null;
  const isLeft = ({ fields }: Index): boolean => part.wanted.every((each, no) => each ? !isTouched(each, fields) : !changes(part.writes[no]!));
  if (answered && canLookBack) return question(find((index) => (index.isUnique || isOne) && isLeft(index)), { at: own ?? answered });
  return question(find((index) => index.isUnique && isLeft(index)), { mustBeQuiet: true });
}

const changes = ({ matched, rowIsNew }: DocWrite): boolean => matched !== 0 || rowIsNew !== false;
const isTouched = ({ touched, keeps }: Wanted, fields: string[]): boolean => !fields.every((field) => keeps.includes(field)) && touches(touched as Touched, fields);
