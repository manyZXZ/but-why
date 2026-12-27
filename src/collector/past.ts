import type { Cell, CellRead, CellWrite, Scalar, TableWrite } from '../shared/protocol.js';
import { holds, isSameMoment } from './diagnose.js';
import type { History, Now } from './store.js';

/**
 * A read of a cell that held this value at some moment between `since` and `read.at`, and after `from` unless its query took very long.
 * `isSure` false: or its own transaction had changed it, and nobody knows whether that stayed.
 */
export interface Look { read: CellRead; since: number; from: number; isSure: boolean }
interface Value { stored: string | null; value?: Scalar | undefined }
/** What somebody saw in the cell. `isGone`: no row. */
interface Held extends Value { requestId: string | null; since: number; from: number; at: number; isGone: boolean }
type Change = CellWrite | TableWrite;

/** How a value came into its cell. */
export interface Past { writer: CellWrite | null;            // null: nobody can tell who wrote it
  writes: CellWrite[]; later: CellWrite[];                   // newest first. writes: the writer and older ones, or only older ones
  before: CellWrite | CellRead | null;                       // what the cell held last before this value. A read: who wrote that is not known. Null: neither is the value
  unseen: 'no' | 'maybe' | 'yes'; suspect: TableWrite | null }                    // whether a change is missing in the history. Maybe: the suspect may be the one

/** ms: so long a query may take whose start nobody knows. */
export const SLOW = 1_000;
const LAG = 250;                                             // ms: so much later than the change its answer may come

const heldBy = ({ read, since, from }: Look): Held => ({ requestId: read.requestId, since, from, at: read.at, stored: read.stored, value: read.value, isGone: false });
const valueOf = ({ stored, value, how }: CellWrite): Value | undefined => (stored === undefined || how === 'deleted' ? undefined : { stored, value });

/** Also if one of them took a date without a zone for UTC. */
function isSame(a: Value, b: Value): boolean {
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
  private readonly results = new Map<CellWrite, CellWrite>();
  private readonly known = new Map<CellWrite, Value | undefined>();
  private readonly starts = new Map<string, number>();

  constructor(private readonly store: History, cell: Cell) {
    this.writes = store.writes(cell);
    this.changes = store.tableWrites(cell).filter(({ key, columns }) => (columns === null || columns.includes(cell.column))
      && (key === null || Object.entries(cell.key!).every(([column, value]) => key[column] === value)));
    this.looks = store.looks(cell);
    this.first = store.firstSeen(cell);
  }

  /** `most`: how many older and newer writes are wanted. What each of them left takes time to find out. */
  ofRead(read: CellRead, most: { writes: number; later: number }): Past {
    const look = this.lookOf(read), past = this.past(heldBy(look), this.looks.filter(({ isSure, read: { at } }) => isSure && at <= look.from));
    const told = (write: CellWrite): CellWrite => (write === past.writer && write.stored === undefined ? { ...write, value: read.value, stored: read.stored } : this.withResult(write));
    return { ...past, writes: past.writes.slice(0, most.writes).map(told), later: past.later.slice(0, most.later).map(told) };
  }

  /** The current value. The database was asked between `from` and `at`, after `read`. */
  ofNow(now: Exclude<Now, { error: string }>, read: CellRead, from: number, at: number): Past {
    const held: Held = { requestId: null, since: from, from, at, stored: 'gone' in now ? null : now.stored, isGone: 'gone' in now };
    return this.past(held, [...this.looks.filter((look) => look.isSure && look.read !== read), this.lookOf(read)].sort((a, b) => a.read.at - b.read.at));
  }

  /** An atomic write does not tell what it left. The first read after it does, if nothing else can have changed the cell in between. */
  private withResult(write: CellWrite): CellWrite {
    let result = this.results.get(write);
    if (!result) this.results.set(write, result = this.resultOf(write));
    return result;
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
      const left = valueOf(this.withResult(write));
      return write.how === 'deleted' ? shown.isGone : shown.isGone ? false : left ? isSame(left, shown) : null;
    };
    let writer: CellWrite | null = null, isOpen = false, mayBeLater = false;
    const skip = (): void => {
      const write = writes.shift()!;
      later.push(write);
      others = others.filter((look) => !this.saw(heldBy(look), write));             // who has seen it looked later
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
      const write = writes[0]!, seen = this.saw(shown, write), fit = fits(write), was = this.valueBefore(write);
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
      break;
    }
    const suspect = writer ? null : this.suspectOf(shown, writes[0], others.at(-1));
    return { writer, writes, later, before: isOpen ? null : this.before(shown, writer, writes.slice(writer ? 1 : 0), others), suspect,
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
    const left = valueOf(write), was = left && (isOwn || isSame(left, held)) ? undefined : this.knownBefore(write);
    return (left && isOwn ? isSame(left, held) : !was || !isSame(was, held)) || null;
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
    const others = this.writes.filter((other) => other !== write && this.follows(other, write) !== true), last = others[0];
    if (others.some((other) => this.follows(other, write) === null)) return undefined;
    const isBefore = ({ read }: Look): boolean => (read.requestId !== null && read.requestId === write.requestId ? read.at < write.ranAt : read.at <= this.startOf(write));
    const look = lastOf(this.looks, (one) => one.isSure && isBefore(one) && (!last || !!this.saw(heldBy(one), last)));
    if (this.changes.some((change) => mayChange(change) && this.follows(change, write) !== true && (look ? !this.sawChange(heldBy(look), change) : !last || this.follows(change, last) !== false))) return undefined;
    return look ? look.read : last && valueOf(last);
  }

  private resultOf(write: CellWrite): CellWrite {
    if (write.stored !== undefined || write.how === 'deleted') return write;
    const isOwn = ({ read }: Look): boolean => read.requestId !== null && read.requestId === write.requestId;
    const look = this.looks.find((one) => (one.isSure || isOwn(one)) && this.saw(heldBy(one), write)), held = look && heldBy(look);
    if (!held || this.mayBeOver(write, held) || this.isDoubtful(write, held)) return write;
    // One that began before may have seen the result already.
    const was = this.valueBefore(write), early = this.looks.filter((one) => one.isSure && one.read.at <= held.from && this.saw(heldBy(one), write) === null);
    return early.some(({ read }) => !isSame(read, held) && !(was && isSame(was, read))) ? write : { ...write, value: look.read.value, stored: look.read.stored };
  }

  /** `older`: the writes from before the value. `others`: the looks at another value before it. */
  private before(shown: Held, writer: CellWrite | null, older: CellWrite[], others: Look[]): Past['before'] {
    const [last] = older, left = writer && valueOf(this.withResult(writer)), known = last && this.withResult(last), value = known && valueOf(known);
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
    if (known && (!look || (value && isSame(value, look.read)))) return known;
    return !look || this.store.forgotWrites || isSame(look.read, shown) ? null : look.read;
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
