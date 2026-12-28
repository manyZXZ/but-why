import type { AppEvent } from '../shared/protocol.js';

type Step = () => void;                                      // called once everything before it has arrived
type Text = string | Buffer;                                 // JSON. Long ones lie outside of the heap, whose limit may be small

/** An event as JSON in two parts. `short`: what a read gets in place of its rows, which are the second part. `kind`: what goes first when there is too much, in this order. */
interface Kept { kind: 'read' | 'query' | 'request' | 'dropped' | 'never'; requestId: string | null; start: Text; end: Text; short: string | null }
/** What a new collector needs first. Somebody else keeps it too, so it becomes JSON only when it goes out. */
interface Lasting { event: AppEvent }
export type Item = Step | Kept | Lasting;

const MOST = 32 * 2 ** 20;                                   // bytes, estimated
const READS: Kept['kind'][] = ['read', 'read'];              // first they lose their rows, then they go
const BATCH = 500, BATCH_BYTES = 2 ** 17;
const AROUND = 300;                                          // bytes of an event besides its texts
const LONG = 4_096;                                          // characters. A Buffer of a shorter text would hold on to 8 KB that Node shares out, to the app too

// The words of a query that may write. A read that has one of them in a name or a text only stays longer.
const WRITES = /\b(?:insert|update|delete|replace|load|merge|truncate|copy|call|do|execute|create|alter|drop)\b/i;

const long = (text: string): Text => (text.length < LONG ? text : Buffer.from(text));
const sizeOf = (text: Text): number => (typeof text === 'string' ? text.length * 2 : text.length);
const weightOf = (item: Item): number => ('start' in item ? sizeOf(item.start) + sizeOf(item.end) + AROUND : AROUND);

function keep(event: AppEvent): Kept {
  const whole = (kind: Kept['kind'], requestId: string | null = null): Kept => ({ kind, requestId, start: long(JSON.stringify(event)), end: '', short: null });
  switch (event.t) {
    case 'request': case 'response': case 'child': case 'initiator': return whole('request');
    case 'dropped': return whole(event.requestId === null ? 'never' : 'dropped', event.requestId);
    case 'sql': case 'objects': {
      const { requestId, error } = event, isSql = event.t === 'sql';
      if (error || !(isSql ? !WRITES.test(event.text) : /^(?:find|aggregate|count|groupBy)/.test(event.action))) return whole('query', requestId);
      const [name, rows, none] = isSql ? ['rows', event.rows, '[]'] : ['result', event.result ?? null, 'null'];
      return { kind: 'read', requestId, start: long(JSON.stringify({ ...event, [name]: undefined }).slice(0, -1)), end: long(`,"${name}":${JSON.stringify(rows)}}`),
        short: `,"${name}":${none},"truncated":true}` };
    }
    default: return whole('query');
  }
}

/** What waits for the collector, in order. An app may read faster than the collector takes in, so there is a limit. */
export class Queue {
  private items: Item[] = [];
  private size = 0;

  constructor(private readonly most = MOST) {}

  get length(): number {
    return this.items.length;
  }

  /** `lasting`: a new collector needs it, so it is never dropped. */
  push(item: AppEvent | Step, lasting = false): void {
    this.items.push(this.count(typeof item === 'function' ? item : lasting ? { event: item } : keep(item)));
    this.fit();
  }

  /** The oldest, as many as go out in one request. `body`: null when there are only functions. */
  take(): { items: Item[]; body: Buffer | null } {
    const parts: Buffer[] = [];
    let text = '', bytes = 0, events = 0, end = 0;
    const add = (part: Text): void => {
      bytes += part.length;
      if (typeof part === 'string') text += part;
      else {
        parts.push(Buffer.from(text), part);
        text = '';
      }
    };
    for (; end < this.items.length; end++) {
      const item = this.items[end]!;
      if (typeof item === 'function') continue;
      if (events === BATCH || bytes >= BATCH_BYTES) break;
      add(events++ ? ',' : '[');
      for (const part of 'event' in item ? [JSON.stringify(item.event)] : [item.start, item.end]) add(part);
    }
    const items = this.items.splice(0, end);
    for (const item of items) this.size -= weightOf(item);
    return { items, body: events ? Buffer.concat([...parts, Buffer.from(`${text}]`)]) : null };
  }

  /** For another collector: the one that had them is gone. */
  putBack(items: Item[]): void {
    this.items = [...items.map((item) => this.count(item)), ...this.items];
    this.fit();
  }

  /** Puts these events before all others. Those of their kind that still wait are older. */
  greet(events: Iterable<AppEvent>): void {
    const others = this.items.filter((item) => {
      if ('event' in item) this.size -= weightOf(item);
      return !('event' in item);
    });
    this.items = [...Array.from(events, (event) => this.count({ event })), ...others];
  }

  /** Nobody will come for it. Only that a write is missing is still told. */
  clear(): void {
    const wrote = this.items.some((item) => 'kind' in item && (item.kind === 'query' || item.kind === 'never'));
    [this.items, this.size] = [[], 0];
    if (wrote) this.push({ t: 'dropped', requestId: null });
  }

  /** The oldest reads lose their rows, and those that have none left go, until no more than so many bytes wait. */
  dropReads(most: number): void {
    this.drop(most, READS);
  }

  private fit(): void {
    this.drop(this.most, [...READS, 'query', 'request', 'dropped']);
  }

  /** What is dropped is told in its place, once. */
  private drop(most: number, kinds: Kept['kind'][]): void {
    if (this.size <= most) return;
    const goal = most * 0.9;                                 // room for more than one event: looking at all takes time
    const told = new Set(this.items.flatMap((item) => ('kind' in item && (item.kind === 'dropped' || item.kind === 'never') ? item.requestId : [])));
    for (const kind of kinds) {
      if (this.size <= goal) return;
      const left: Item[] = [];
      const tell = (requestId: string | null): void => {
        if (told.has(requestId)) return;
        told.add(requestId);
        left.push(this.count(keep({ t: 'dropped', requestId })));
      };
      for (const item of this.items) {
        if (this.size <= goal || !('kind' in item) || item.kind !== kind) {
          left.push(item);
          continue;
        }
        const { requestId, short, start, end } = item;
        this.size -= weightOf(item);
        if (kind === 'request' || kind === 'dropped') continue;
        // Without its rows a read still tells that this line ran again.
        if (short !== null && requestId !== null && sizeOf(end) > sizeOf(start)) left.push(this.count({ ...item, end: short, short: null }));
        if (requestId !== null) tell(requestId);
        if (kind === 'query') tell(null);
      }
      this.items = left;
    }
  }

  private count(item: Item): Item {
    this.size += weightOf(item);
    return item;
  }
}
