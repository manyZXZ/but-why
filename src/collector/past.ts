import { covers } from '../shared/docs.js';
import type { Cell, CellRead, CellWrite, Scalar, Seen, TableWrite } from '../shared/protocol.js';
import { holds, isSameMoment, wasNeverSaved } from './diagnose.js';
import type { History, Now } from './store.js';

/**
 * A read of a cell that held this value at some moment between `since` and `read.at`, and after `from` unless its query took very long.
 * `isSure` false: or its own transaction had changed it, and nobody knows whether that stayed. `mayBeOwn`: a write of that transaction that was not saved
 * may have been about this row, or about others.
 */
export interface Look { read: CellRead; since: number; from: number; isSure: boolean; mayBeOwn?: boolean }
/** `plus`: what was added to it since then, by writes that did not tell what came out. */
interface Value { stored: string | null; value?: Scalar | undefined; plus?: number }
/** What somebody saw in the cell. `isGone`: no row. */
interface Held extends Value { requestId: string | null; since: number; from: number; at: number; isGone: boolean }
type Change = CellWrite | TableWrite;

/** How a value came into its cell. */
export interface Past { writer: CellWrite | null;            // null: nobody can tell who wrote it
  writes: CellWrite[]; later: CellWrite[];                   // newest first. writes: the writer and older ones, or only older ones
  before: CellWrite | CellRead | null;                       // what the cell held last before this value. A read: who wrote that is not known. Null: neither is the value
  unseen: 'no' | 'maybe' | 'yes'; suspect: TableWrite | null;                     // whether a change is missing in the history. Maybe: the suspect may be the one
  neverSaved?: boolean }                                     // only of the current value: the one on the screen was never saved, and the cell holds another one

/** ms: so long a query may take whose start nobody knows. */
export const SLOW = 1_000;
const LAG = 250;                                             // ms: so much later than the change its answer may come
const MOST_SUMS = 100;                                       // writes in a row that only add something

const heldBy = ({ read, since, from }: Look): Held => ({ requestId: read.requestId, since, from, at: read.at, stored: read.stored, value: read.value, isGone: false });
const valueOf = ({ stored, value, how }: CellWrite): Value | undefined => (stored === undefined || how === 'deleted' ? undefined : { stored, value });

/** Undefined: it is no number. `isDocument`: a field that is not there counts from 0. */
const add = ({ stored: was, plus = 0 }: Value, added: number, isDocument: boolean): Value | undefined => {
  const stored = was ?? (isDocument ? '0' : null);
  return stored !== null && Number.isNaN(Number(stored)) ? undefined : { stored, plus: Number((plus + added).toPrecision(15)) };
};

/** Whether this comes out, but for what JavaScript itself rounds. */
function isSum({ stored, plus = 0 }: Value, { stored: sum }: Value): boolean {
  if (stored === null || sum === null) return stored === sum;
  return Math.abs(Number(stored) + plus - Number(sum)) <= 4 * Number.EPSILON * Math.max(...[stored, plus, sum].map((one) => Math.abs(Number(one))));
}

/** Also if one of them took a date without a zone for UTC. */
export function isSame(a: Value, b: Value): boolean {
  if (a.plus !== undefined || b.plus !== undefined) return a.plus === undefined ? isSum(b, a) : isSum(a, b);
  const isMoment = (one: Value, other: Value): boolean => other.value !== undefined && isSameMoment(one.stored, other as CellRead);
  return holds(a.stored, b.stored) || holds(b.stored, a.stored) || isMoment(a, b) || isMoment(b, a);
}

function lastOf<T>(list: T[], fits: (one: T) => boolean): T | undefined {
  for (let i = list.length - 1; i >= 0; i--) if (fits(list[i]!)) return list[i];
  return undefined;
}

/** A new row leaves the others as they are, and an update does not find a row that is gone. */
const mayChange = ({ how }: TableWrite): boolean => how !== 'insert' && how !== 'delete';
const isSameLine = ({ site: a }: Change, { site: b }: Change): boolean => a !== null && b !== null && a.line === b.line && a.file === b.file;

/**
 * What is known of one cell. A line that did not write a value is worse than no line, so whatever nobody can tell stays open.
 * A change took effect shortly before its answer came: with requests that overlap nobody knows which one was first, and a read may see a change before that answer.
 */
export class Timeline {
  private readonly writes: CellWrite[];                      // newest first
  private readonly changes: TableWrite[];                    // that may have touched the cell: their row, or what they wrote, is not known. Newest first
  private readonly looks: Look[];                            // oldest first
  private readonly first: ReturnType<History['firstSeen']>;
  private readonly befores = new Map<CellWrite, Value | undefined>();
  private readonly known = new Map<CellWrite, Value | undefined>();
  private readonly starts = new Map<string, number>();

  private readonly isDocument: boolean;

  constructor(private readonly store: History, cell: Cell) {
    this.isDocument = cell.dialect !== undefined;
    this.writes = store.writes(cell);
    this.changes = store.tableWrites(cell).filter(({ key, columns }) => (columns === null || columns.some((column) => column === cell.column || (cell.dialect && covers(column, cell.column))))
      && (key === null || Object.entries(cell.key!).every(([column, value]) => key[column] === value)));
    this.looks = store.looks(cell);
    this.first = store.firstSeen(cell);
  }

  /** `most`: how many older and newer writes are wanted. What each of them left takes time to work out. */
  ofRead(read: CellRead, most: { writes: number; later: number }): Past {
    const look = this.lookOf(read), past = this.past(heldBy(look), this.looks.filter(({ isSure, read: { at } }) => isSure && at <= look.from));
    const told = (writes: CellWrite[], most: number): CellWrite[] => writes.slice(0, most).map((write) => this.withResult(write));
    return { ...past, writes: told(past.writes, most.writes), later: told(past.later, most.later) };
  }

  /** The current value. The database was asked between `from` and `at`, after `read`. */
  ofNow(now: Exclude<Now, { error: string }>, read: CellRead, from: number, at: number): Past {
    const held: Held = { requestId: null, since: from, from, at, stored: 'gone' in now ? null : now.stored, isGone: 'gone' in now };
    const others = this.looks.filter((look) => look.read !== read);
    if (!wasNeverSaved(this.store, read, this.writes, now)) return this.past(held, [...others.filter(({ isSure }) => isSure), this.lookOf(read)].sort((a, b) => a.read.at - b.read.at));
    // The record never held the shown value, so that it holds another one is no change. If nobody has seen what it did hold, nobody knows of one.
    // What its own transaction had read before it wrote counts too: `isSure` takes every look of a request for unsure that has taken something back.
    const known = others.filter(({ mayBeOwn }) => !mayBeOwn), past = this.past(held, known);
    return { ...past, unseen: past.unseen === 'yes' && !known.length && !this.writes.length ? 'no' : past.unseen, neverSaved: !isSame(read, held) };
  }

  /** `stock = stock - 1` does not tell what it left. If that can be worked out, and somebody has seen it, it stands in the write. */
  private withResult(write: CellWrite): CellWrite {
    const left = write.stored === undefined ? this.leftOf(write) : undefined;
    const look = left && this.looks.find((one) => isSame(left, one.read) && this.saw(heldBy(one), write) !== false);
    return look ? { ...write, value: look.read.value, stored: look.read.stored } : write;
  }

  /** What a write gave back is no look of its own. */
  private lookOf(read: CellRead): Look {
    return this.looks.find((look) => look.read === read) ?? { read, since: read.at, from: read.at, isSure: true };
  }

  /** `earlier`: the looks from before. */
  private past(shown: Held, earlier: Look[]): Past {
    const first = this.writes.findIndex((write) => this.saw(shown, write) !== false);
    const later = first < 0 ? [...this.writes] : this.writes.slice(0, first), writes = first < 0 ? [] : this.writes.slice(first);
    let others = earlier.filter(({ read }) => shown.isGone || !isSame(read, shown));
    const fits = (write: CellWrite): boolean | null => {
      const left = this.leftOf(write);
      return write.how === 'deleted' ? shown.isGone : shown.isGone ? false : left ? isSame(left, shown) : null;
    };
    // What another request saw while a slow query was on its way may be newer than what that shows.
    const isEarlier = ({ read }: Look): boolean => read.at <= shown.since || (read.requestId !== null && read.requestId === shown.requestId);
    let writer: CellWrite | null = null, isOpen = false, mayBeLater = false, isOneOfTwo = false;
    const skip = (): void => {
      const write = writes.shift()!;
      later.push(write);
      others = others.filter((look) => this.saw(heldBy(look), write) === false);    // who may have seen it may have looked later
    };
    for (; writes.length; skip()) {
      // Of two that came at the same time the last one left its value.
      const top = writes[0]!;
      if (this.saw(shown, top) === false) continue;
      const rivals = writes.filter((write) => write !== top && this.follows(write, top) === null && this.saw(shown, write) !== false), last = rivals.find(fits);
      if (last && !fits(top)) {
        if (!this.saw(shown, top)) continue;
        writes.unshift(...writes.splice(writes.indexOf(last), 1));
      }
      const write = writes[0]!, fit = fits(write), was = this.valueBefore(write);
      const seen = fit === false && !this.mustShow(shown, write) ? this.saw(shown, write) && null : this.saw(shown, write);
      // The read had begun before it.
      if (seen === false || (seen === null && (fit === false || (was ? !shown.isGone && isSame(was, shown) : fit && shown.at < write.at)))) {
        mayBeLater ||= seen === null && fit === true && !was;
        continue;
      }
      const since = others.map((look) => this.saw(heldBy(look), write) ?? (fit || (was && isSame(was, look.read)) ? false : was && look.read.at >= write.at ? true : null));
      if (since.includes(true)) break;                       // the cell has held something else since then
      const isRival = rivals.some((other) => other !== write && fits(other) === null && !isSameLine(other, write));
      // If the read came too early for this write, it shows what the one before has left. It is the same line then.
      const previous = writes[1], isEither = !!previous && isSameLine(previous, write) && this.saw(shown, previous) === true && !this.mayFollow(previous, shown);
      isOpen = fit === null ? mayBeLater || isRival || since.includes(null) || this.mayFollow(write, shown) || (seen === null && (!was || shown.at < write.at) && !isEither) || this.isDoubtful(write, shown) : !fit && isRival;
      if (fit !== false && !isOpen) writer = write;
      isOneOfTwo = isEither && seen === null && fit === null;
      break;
    }
    const suspect = writer ? null : this.suspectOf(shown, writes[0], others.at(-1));
    const before = isOpen ? null : this.before(shown, writer, writes.slice(writer ? 1 : 0), others.filter(isEarlier));
    return { writer, writes, later, before: before && 'how' in before && isOneOfTwo ? null : before, suspect,
      unseen: suspect ? 'maybe' : writer || isOpen || (!this.writes.length && earlier.at(-1) !== others.at(-1)) ? 'no' : 'yes' };
  }

  /** The earliest moment when it can have taken effect: a query that waits for another transaction does that at its end too. */
  private startOf({ requestId, at, ranAt = at }: Change): number {
    if (ranAt < at) return Math.max(ranAt, at - LAG);        // the COMMIT came after it
    if (requestId === null) return at - LAG;
    let start = this.starts.get(requestId);
    if (start === undefined) this.starts.set(requestId, start = this.store.request(requestId)?.at ?? -Infinity);
    return Math.max(start, at - LAG);
  }

  /** Whether `change` took effect after `other`. Null: nobody can tell. */
  private follows(change: Change, other: Change): boolean | null {
    if (change.requestId === other.requestId) return (change.at - other.at || (change.ranAt ?? change.at) - (other.ranAt ?? other.at)) > 0;
    return this.startOf(change) >= other.at ? true : this.startOf(other) >= change.at ? false : null;
  }

  /** Whether the write was there when somebody looked. Null: nobody can tell. */
  private saw(held: Held, write: CellWrite): boolean | null {
    const isOwn = write.requestId !== null && write.requestId === held.requestId;
    if (!isOwn && write.at <= held.since) return true;
    // A request sees at once what it has written itself, unless it sent both queries at the same time.
    if (isOwn ? write.ranAt > held.at : this.startOf(write) >= held.at) return false;
    if (!isOwn && write.at > held.from) return null;
    // Any other query began after it too, unless it took very long. Then it shows a value from before.
    const left = valueOf(write), was = left ? undefined : this.knownBefore(write);
    return (left ? isSame(left, held) : was ? !isSame(was, held) : isOwn) || null;
  }

  /** False: a slow query was on its way when the write came, so it may show what was there before. */
  private mustShow(held: Held, write: CellWrite): boolean {
    if (write.at <= held.since) return true;
    const isOwn = ({ requestId }: Seen): boolean => requestId !== null && requestId === held.requestId, left = this.leftOf(write);
    // The request itself had seen it before.
    return isOwn(write) || (!!left && this.looks.some(({ read }) => isOwn(read) && read.at < held.at && isSame(left, read)));
  }

  private sawChange(held: Held, change: TableWrite): boolean | null {
    const { at, ranAt, requestId } = change;
    if (requestId !== null && requestId === held.requestId) return ranAt === undefined ? null : ranAt <= held.at;
    return at <= held.from ? true : this.startOf(change) >= held.at ? false : null;
  }

  /** Whether one of the changes may have come after this write, and before somebody looked. */
  private mayFollow(write: CellWrite, held: Held): boolean {
    return this.changes.some((change) => mayChange(change) && this.follows(change, write) !== false && this.sawChange(held, change) !== false);
  }

  /** Whether something that is known may have changed the cell after this write, and before somebody looked. */
  private mayBeOver(write: CellWrite, held: Held): boolean {
    return this.mayFollow(write, held) || this.writes.some((other) => other !== write && this.follows(other, write) !== false && this.saw(held, other) !== false);
  }

  /** Whether somebody else looked at about the same time and saw another value, and nothing that is known explains it: either of them may be what the write left. */
  private isDoubtful(write: CellWrite, held: Held): boolean {
    return this.looks.some((look) => look.isSure && look.from < held.at && look.read.at > held.from && !isSame(look.read, held) && this.saw(heldBy(look), write) && !this.mayBeOver(write, heldBy(look)));
  }

  /** The last value that anybody knew when this write came. */
  private knownBefore(write: CellWrite): Value | undefined {
    if (this.known.has(write)) return this.known.get(write);
    const last = this.writes[this.writes.indexOf(write) + 1], look = lastOf(this.looks, ({ read, isSure }) => isSure && read.at < write.ranAt)?.read;
    const value = !last || (look && look.at > last.at) ? look : valueOf(last);
    this.known.set(write, value);
    return value;
  }

  /** What the cell held when this write came, if that is certain. */
  private valueBefore(write: CellWrite): Value | undefined {
    if (this.befores.has(write)) return this.befores.get(write);
    const path = [write];                                    // newest first. All but the first one only added something
    let value: Value | undefined;
    while (path.length <= MOST_SUMS) {
      const last = this.previous(path.at(-1)!), isKnown = !!last && 'how' in last && this.befores.has(last);
      value = !last || !('how' in last) ? last : this.leftAfter(isKnown ? this.befores.get(last) : undefined, last);
      if (!last || !('how' in last) || value || isKnown || last.added === undefined) break;
      path.push(last);
    }
    for (const one of path.reverse()) {
      this.befores.set(one, value);
      value = this.leftAfter(value, one);
    }
    return this.befores.get(write);
  }

  /** What the write left, if that is certain. */
  private leftOf(write: CellWrite): Value | undefined {
    return this.leftAfter(write.added === undefined ? undefined : this.valueBefore(write), write);
  }

  /** `before`: what the cell held when this write came. */
  private leftAfter(before: Value | undefined, write: CellWrite): Value | undefined {
    const left = valueOf(write);
    if (left || write.how === 'deleted') return left;
    // The request itself may have looked at what it had done, but not after it had written something else that was not saved.
    const own = write.requestId === null ? undefined : this.looks.find((look) => look.read.requestId === write.requestId && !look.mayBeOwn && this.saw(heldBy(look), write));
    if (own && !this.mayBeOver(write, heldBy(own))) return own.read;
    return before && write.added !== undefined ? add(before, write.added, this.isDocument) : undefined;
  }

  /** The look or the write that tells what was there when this write came. Undefined: something else may have changed it since, or nothing is known. */
  private previous(write: CellWrite): CellRead | CellWrite | undefined {
    const { writes, looks } = this, place = writes.indexOf(write);
    // Only those that ended at about the same time have no order.
    for (let i = place - 1; i >= 0 && writes[i]!.at < write.at + LAG; i--) if (this.follows(writes[i]!, write) === null) return undefined;
    let last: CellWrite | undefined;
    for (let i = place + 1; i < writes.length && (!last || writes[i]!.at > write.at - LAG); i++) {
      const isLater = this.follows(writes[i]!, write);
      if (isLater === null) return undefined;
      if (!isLater) last ??= writes[i];
    }
    const own = (look: Look | undefined): boolean => !!look && look.read.requestId !== null && look.read.requestId === write.requestId;
    const sees = (look: Look): boolean => !last || !!this.saw(heldBy(look), last);
    const isBefore = (look: Look): boolean => (own(look) ? look.read.at < write.ranAt : look.read.at <= this.startOf(write));
    let look: Look | undefined;
    for (let i = looks.length - 1; i >= 0 && !look && !(last && looks[i]!.read.at < last.ranAt); i--) {
      const one = looks[i]!;
      if (one.isSure && one.read.at <= write.at && isBefore(one) && sees(one)) look = one;
    }
    if (this.changes.some((change) => mayChange(change) && this.follows(change, write) !== true && (look ? !this.sawChange(heldBy(look), change) : !last || this.follows(change, last) !== false))) return undefined;
    if (own(look)) return look!.read;
    // A server that hangs tells of its write late. So what others saw since the request began may already be what this write left. Any other value came from somebody else.
    const isNext = !!last && last.requestId === write.requestId, since = isNext || write.requestId === null ? this.startOf(write) : this.store.request(write.requestId)?.at ?? this.startOf(write);
    const base = lastOf(looks, (one) => one.isSure && one.read.at <= since && sees(one))?.read, was = base ?? (last && valueOf(last));
    const left = valueOf(write) ?? (was && write.added !== undefined ? add(was, write.added, this.isDocument) : undefined);
    const isOther = (one: Look): boolean => one.isSure && one.read.at > since && one.read.at <= write.at && !own(one) && sees(one)
      && !(was && (isSame(was, one.read) || (left && isSame(left, one.read))));
    return looks.some(isOther) ? undefined : base ?? last;
  }

  /** `older`: the writes from before the value. `others`: the looks at another value before it. */
  private before(shown: Held, writer: CellWrite | null, older: CellWrite[], others: Look[]): Past['before'] {
    const [last] = older, left = writer && this.leftOf(writer), known = last && this.withResult(last), value = last && this.leftOf(last);
    const early = writer ? this.looks.filter((look) => {
      const seen = look.isSure && this.saw(heldBy(look), writer);
      return look.isSure && (seen === false || (seen === null && look.read.at <= Math.min(writer.at, shown.at) && !!left && !isSame(left, look.read)));
    }) : others;
    const looks = early.filter((look) => !last || this.saw(heldBy(look), last)), look = looks.at(-1), was = !look && last ? this.valueBefore(last) : undefined;
    // This one saw what was there before the last write, or what somebody left after it.
    if (!look && last && early.some(({ read }) => read.at >= last.at && !(value && isSame(value, read)) && !(was && isSame(was, read)))) return null;
    if (last && writer && this.follows(last, writer) === null && !this.saw(shown, last)) return null;
    if (look && looks.some(({ read }) => read.at > look.from && !isSame(read, look.read))) return null;
    const isLike = (other: CellWrite): boolean => isSameLine(other, last!) && other.stored === last!.stored;
    if (!look && last && older.some((other) => other !== last && this.follows(other, last) === null && !isLike(other))) return null;
    const between = this.changes.filter((change) => mayChange(change) && (look ? !this.sawChange(heldBy(look), change) : !last || this.follows(change, last) !== false)
      && (writer ? this.follows(change, writer) !== true : this.sawChange(shown, change) !== false));
    if (between.length > (writer ? 0 : 1)) return null;      // without a writer it may have been the one
    // It left something else than this value. So something is missing, and nobody knows whether that came before it or after it.
    if (!look && !writer && known?.stored === undefined && known?.how === 'computed') return null;
    if (known && (!look || (value && isSame(value, look.read)))) return known;
    // One that may show what was never saved names no value, unless somebody else has seen the same. An older one is none either: this may have come after it.
    const sure = look?.mayBeOwn ? lastOf(looks, (one) => !one.mayBeOwn && isSame(one.read, look.read)) : look;
    return !sure || this.store.forgotWrites || this.store.unreadFor?.(sure.read.cell.db) || isSame(sure.read, shown) ? null : sure.read;
  }

  /** `last`: the newest write that is known from before the value. `other`: the last look at another value. */
  private suspectOf(shown: Held, last: CellWrite | undefined, other: Look | undefined): TableWrite | null {
    const { first } = this;
    // An INSERT changes no row, but it may have made this one if nobody had seen it before. A DELETE changes none either, and an UPDATE takes none away.
    // Its own request sees the new row at once, the others from the COMMIT on.
    const isNew = ({ at, ranAt = at, requestId }: TableWrite): boolean => !first || first.at >= (requestId !== null && requestId === first.requestId ? ranAt : at);
    const mayExplain = (change: TableWrite): boolean => (change.how === 'insert' ? !last && !other && !shown.isGone && isNew(change)
      : shown.isGone ? change.columns === null : change.how !== 'delete');
    // The value was there already.
    const same = shown.isGone ? [] : this.looks.filter((look) => look.read.at <= shown.at && look.read.at > (other?.read.at ?? -Infinity)
      && isSame(look.read, shown) && (!last || this.saw(heldBy(look), last)));
    return this.changes.find((change) => mayExplain(change) && (!last || this.follows(change, last) !== false) && this.sawChange(shown, change) !== false
      && !(other && this.sawChange(heldBy(other), change)) && !same.some((look) => this.sawChange(heldBy(look), change) === false)) ?? null;
  }
}
