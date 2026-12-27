import type { Scalar } from '../shared/protocol.js';
import { ValueIndex } from '../shared/value.js';
import type { Evidence, Shown } from '../shared/value.js';
import type { PageRequest } from './net.js';

const COMPONENTS = 12;                                       // searched per text, from the one that made it outwards
const DEPTH = 6;                                             // objects in objects
const OBJECTS = 100_000;                                     // per press of Alt
const MOST = 40;                                             // objects per text: more of them would be candidates anyway
const CHECKS = 5_000;                                        // comparisons of rows per text
const LONG = 2_000;                                          // the history keeps no longer text either
const FROM_JSON = 99;

/** React's own data, as far as it is read here. */
interface Fiber { tag: number; key: string | null; index: number;
  return: Fiber | null; child: Fiber | null; sibling: Fiber | null; alternate: Fiber | null;
  stateNode: { current?: Fiber } | null; memoizedProps: any; memoizedState: any;
  dependencies?: { firstContext: any } | null; _debugOwner?: Maker | null }
/** A component that ran on the server. It has no tag. */
interface ServerComponent { tag?: undefined; props?: Record<string, unknown> | null; owner?: Maker | null }
type Maker = Fiber | ServerComponent;                        // what makes elements
const MAKERS = new Set([0, 1, 2, 9, 11, 14, 15]);            // functions, classes, context consumers, forwardRef, memo
const CLASS = 1, TEXT = 6, FRAGMENT = 7;

/** An array element on the way to an object. */
interface Step { index: number; object: object; ids: string[] }
interface Held { object: Record<string, unknown>; path: Step[];
  ids: string[];                                             // the values of its fields that look like an identity
  siblings?: Record<string, Scalar> }
interface Place { held: Held; key: string; root: boolean; deep: boolean }        // root: a prop itself; deep: too deep to count
/** Everything below one props object, one state, one context value or one JSON answer. */
interface Walk { places: ValueIndex<Place>; children: ValueIndex<true>;
  rows: Map<string, Held[]>;                                 // the objects in arrays, by the values of their `ids`
  lacking: Map<string, Held[]>;                              // those of them without a certain field
  lengths: Set<string>; cut: boolean; found: Map<string, Found> }
/** The places of one value in a walk, sorted once for all texts: a column of zeros has as many as the table has rows. */
interface Found { direct: Place[]; inRows: Place[];          // direct: reached without an array
  byId: Map<string, Place[]>;                                // those in rows, by the `ids` of the innermost one
  positions: Set<number>;                                    // of these rows in their arrays
  named: boolean; deep: boolean }                            // named: an object with an identity is among them; deep: one was too deep to count
/** What a component holds. */
interface Holding { walks: Walk[]; bare: ValueIndex<true> }  // bare: single values that are a state or a context of their own
interface Answer { requestId: string; walk: Walk }

const looksLikeId = (field: string): boolean => /^(id|key|slug|uuid)$|Id$|_id$/.test(field);
const plainName = (field: string): string => field.replaceAll('_', '').toLowerCase();

/** Only these are entered: touching the `params` of a Next.js page writes errors to the app's console. */
function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === Array.prototype || prototype === null) && !Object.hasOwn(value, '$$typeof');
}

/** The object's own data fields. A getter is never run: React warns when `key` is read from props. */
function fields(object: object): [string, unknown][] {
  const own: [string, unknown][] = [];
  for (const [field, { value }] of Object.entries(Object.getOwnPropertyDescriptors(object))) if (value !== undefined) own.push([field, value]);
  return own;
}

function scalar(value: unknown): Scalar | undefined {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (typeof value === 'bigint') return String(value);
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : undefined;
}

function addTo<T>(lists: Map<string, T[]>, name: string, item: T): void {
  const list = lists.get(name);
  if (list) list.push(item);
  else lists.set(name, [item]);
}

/** One press of Alt: every component, object and answer is read once, however many texts ask. */
class Search {
  private left = OBJECTS;
  private readonly fibers = new Map<Fiber, Fiber | null>();
  private readonly holdings = new Map<Maker, Holding>();
  private readonly walks = { props: new Map<object, Walk>(), values: new Map<object, Walk>() };
  private newest: Answer[] | null = null;

  /**
   * The copy of this fiber that is on screen. React keeps two, and the one a DOM node points to is often one update old:
   * go up to the root, then down the same way from its current tree. Null: it has just left the page.
   */
  current(fiber: Fiber): Fiber | null {
    let found = this.fibers.get(fiber);
    if (found !== undefined) return found;
    if (!fiber.return) found = fiber.stateNode?.current ?? null;
    else {
      found = this.current(fiber.return)?.child ?? null;
      while (found && found !== fiber && found !== fiber.alternate) found = found.sibling;
    }
    this.fibers.set(fiber, found);
    return found;
  }

  parent(fiber: Fiber): Fiber | null {
    return fiber.return && this.current(fiber.return);
  }

  /** The component that made the text, then the one that made that component, and so on. */
  makers(fiber: Fiber): Maker[] {
    let maker: Maker | null = null;
    for (let at: Fiber | null = fiber; at && !maker; at = this.parent(at)) {
      if (MAKERS.has(at.tag)) maker = at;                    // before any element: it returned the text itself
      else if (at.tag !== TEXT && at._debugOwner && (at._debugOwner.tag === undefined || MAKERS.has(at._debugOwner.tag))) maker = at._debugOwner;
    }
    const chain: Maker[] = [];
    while (maker && chain.length < COMPONENTS) {
      if (maker.tag === undefined) {
        chain.push(maker);
        maker = maker.owner ?? null;
      } else {
        chain.push(this.current(maker) ?? maker);
        maker = maker._debugOwner ?? null;
      }
    }
    return chain;
  }

  holding(maker: Maker): Holding {
    let holding = this.holdings.get(maker);
    if (holding) return holding;
    holding = { walks: [], bare: new ValueIndex() };
    this.holdings.set(maker, holding);
    const { walks, bare } = holding;
    const add = (value: unknown): void => {
      const single = scalar(value);
      if (single !== undefined) bare.add(single, true);
      else if (isPlain(value)) walks.push(this.walk(value));
    };
    if (maker.tag === undefined) {
      if (isPlain(maker.props)) walks.push(this.walk(maker.props, true));
      return holding;
    }
    if (isPlain(maker.memoizedProps)) walks.push(this.walk(maker.memoizedProps, true));
    if (maker.tag === CLASS) add(maker.memoizedState);
    else for (let hook = maker.memoizedState; hook && typeof hook === 'object' && 'memoizedState' in hook; hook = hook.next) {
      if (!hook.memoizedState?.create) add(hook.memoizedState);          // `create`: an effect
    }
    for (let context = maker.dependencies?.firstContext; context; context = context.next) add(context.memoizedValue);
    return holding;
  }

  answers(requests: PageRequest[]): Answer[] {
    if (this.newest) return this.newest;
    const newest = new Map<string, [requestId: string, json: object]>();
    for (const { id, method, path, json } of requests) if (id !== null && isPlain(json)) newest.set(`${method} ${path}`, [id, json]);
    return this.newest = Array.from(newest.values(), ([requestId, json]) => ({ requestId, walk: this.walk(json) }));
  }

  private walk(start: object, isProps = false): Walk {
    const known = isProps ? this.walks.props : this.walks.values;
    let walk = known.get(start);
    if (walk) return walk;
    walk = { places: new ValueIndex(), children: new ValueIndex(), rows: new Map(), lacking: new Map(), lengths: new Set(), cut: false, found: new Map() };
    known.set(start, walk);
    const seen = new Set<object>();
    let level: [object, Step[]][] = [[start, []]];
    for (let depth = isProps ? 0 : 1; level.length; depth++) {
      const next: [object, Step[]][] = [];
      for (const [object, path] of level) {
        if (seen.has(object)) continue;
        if (this.left === 0) {
          walk.cut = true;
          return walk;
        }
        this.left--;
        seen.add(object);
        const own = fields(object);
        if (Array.isArray(object)) {
          for (const [field, value] of own) {
            if (field === 'length') walk.lengths.add(String(value));
            else if (isPlain(value)) next.push([value, [...path, { index: Number(field), object: value, ids: [] }]]);
          }
          continue;
        }
        const root = isProps && object === start, step = path.at(-1), inArray = step?.object === object;
        const held: Held = { object: object as Record<string, unknown>, path, ids: inArray ? step.ids : [] };
        for (const [field, value] of own) {
          if (field === 'children') {
            if (root) for (const child of [value].flat(9)) {
              const single = scalar(child);
              if (single !== undefined) walk.children.add(single, true);
            }
            continue;
          }
          const single = scalar(value);
          if (single === undefined) {
            if (isPlain(value)) next.push([value, path]);
          } else if (single !== null) {
            walk.places.add(single, { held, key: field, root, deep: depth > DEPTH });
            if (looksLikeId(field)) held.ids.push(String(single));
          }
        }
        if (inArray) for (const id of new Set(held.ids)) addTo(walk.rows, id, held);
      }
      level = next;
    }
    return walk;
  }
}

function find(walk: Walk, text: string, locales: string[]): Found {
  let found = walk.found.get(text);
  if (found) return found;
  found = { direct: [], inRows: [], byId: new Map(), positions: new Set(), named: false, deep: false };
  walk.found.set(text, found);
  for (const place of walk.places.find(text, locales)) {
    const { held: { path, ids }, deep } = place, row = path.at(-1);
    if (deep) {
      found.deep = true;
      continue;
    }
    found.named ||= ids.length > 0;
    if (!row) {
      found.direct.push(place);
      continue;
    }
    found.inRows.push(place);
    found.positions.add(row.index);
    for (const id of new Set(row.ids)) addTo(found.byId, id, place);
  }
  return found;
}

function rowsLacking(field: string, id: string, walk: Walk): Held[] {
  const name = `${id} ${field}`;
  let rows = walk.lacking.get(name);
  if (!rows) walk.lacking.set(name, rows = (walk.rows.get(id) ?? []).filter(({ object }) => !(field in object)));
  return rows;
}

/** Which keys above the text the array elements on a path are tied to, from the inside out. Null: one of them to none. */
function tied(path: Step[], keys: string[]): number[] | null {
  const used: number[] = [];
  let at = 0;
  for (let i = path.length - 1; i >= 0; i--) {
    const { ids } = path[i]!;
    while (at < keys.length && !ids.includes(keys[at]!)) at++;
    if (at === keys.length) return null;
    used.push(at++);
  }
  return used;
}

function siblingsOf(held: Held): Record<string, Scalar> {
  if (held.siblings) return held.siblings;
  held.siblings = {};
  for (const [field, value] of fields(held.object)) {
    const single = field === 'children' ? undefined : scalar(value);
    if (single !== undefined && !(typeof single === 'string' && single.length > LONG)) held.siblings[field] = single;
  }
  return held.siblings;
}

function fiberOf(node: Node): Fiber | null {
  for (let at: Node | null = node; at; at = at.parentNode) {
    const name = Object.keys(at).find((key) => key.startsWith('__reactFiber$'));
    if (name) return (at as unknown as Record<string, Fiber>)[name]!;
  }
  return null;
}

/** Whether React got this text as a string and not as a number. A component that returned the text does not tell. */
function gotString(node: Text, fiber: Fiber, search: Search): boolean {
  const around = fiber.tag === TEXT ? search.parent(fiber) : fiber;
  if (!around || MAKERS.has(around.tag)) return false;
  const props = around.memoizedProps;
  const children = around.tag === FRAGMENT && (Array.isArray(props) || typeof props !== 'object') ? props : props?.children;
  return [children].flat(9).includes(node.data);
}

let searching: Search | null = null;

/** Call it when Alt is pressed or a text is clicked: from here on, everything is read again. */
export function beginSearch(): void {
  const search = searching = new Search();
  // React can change the page as soon as this task is over, so what was read must not outlive it.
  setTimeout(() => { if (searching === search) searching = null; });
}

/**
 * Where the value in this text came from, as far as React and the answers of the page's requests tell.
 * All texts of one press must be asked in one go: they share what `beginSearch` starts. `text` may be a part of the node's text.
 */
export function evidenceFor(node: Text, text: string, locales: string[], requests: PageRequest[]): Omit<Shown, 'text' | 'locales'> {
  if (!searching) beginSearch();
  const search = searching!, shown = text.trim();
  const start = fiberOf(node), fiber = start && search.current(start);
  const keys: string[] = [];                                 // without those that only count the rows
  for (let at = fiber; at; at = search.parent(at)) if (at.key !== null && at.key !== String(at.index)) keys.push(at.key);

  const evidence: Evidence[] = [], loose: Evidence[] = [];
  let cut = false, checks = CHECKS;
  const isBound = ({ held, key }: Place, walks: Walk[]): boolean => {
    const used = tied(held.path, keys);
    if (!used) return false;
    // Orders and users may carry the same numbers. Then nobody knows which of the two a key means.
    for (const id of keys.slice(0, used[0]! + 1)) for (const walk of walks) for (const other of rowsLacking(key, id, walk)) {
      if (--checks < 0) return false;
      const its = held.path.some((step) => step.object === other.object) ? null : tied(other.path, keys);
      if (its && used.every((at) => its.includes(at))) return false;
    }
    return true;
  };
  /** Returns the names under which the value stands in objects that count. */
  const collect = (found: Found[], walks: Walk[], from: Evidence['from'], requestId: string | null, distance: number, handed: boolean): Set<string> => {
    const names = new Set<string>();
    const add = (place: Place, row: Evidence['row']): boolean => {
      const list = row === 'loose' ? loose : evidence, passed = handed && !place.root;
      if (list.length === MOST) {
        cut ||= row !== 'loose';
        return false;
      }
      if (!passed && row !== 'loose') names.add(plainName(place.key));
      list.push({ from, requestId, key: place.key, siblings: siblingsOf(place.held), distance, row, passed, asProp: handed && place.root });
      return true;
    };
    for (const { direct, inRows, byId } of found) {
      direct.every((place) => add(place, 'none'));
      const tried = new Set<Place>();
      // From the inside out: the row of this text comes first.
      keys.every((key) => (byId.get(key) ?? []).every((place) => {
        if (tried.has(place)) return true;
        if (--checks < 0) return false;
        tried.add(place);
        return isBound(place, walks) ? add(place, 'bound') : add(place, 'loose') || true;
      }));
      inRows.every((place) => tried.has(place) || add(place, 'loose'));
    }
    return names;
  };

  let rival = keys.includes(shown), nearest = false;
  const count = String(Number(shown)) === shown ? Number(shown) : null;
  for (const [i, maker] of (fiber ? search.makers(fiber) : []).entries()) {
    const { walks, bare } = search.holding(maker);
    const found = walks.map((walk) => find(walk, shown, locales)), roots = found.flatMap(({ direct }) => direct.filter(({ root }) => root));
    const handed = roots.length > 0 || walks.some(({ children }) => children.find(shown, locales).length > 0);
    const isState = bare.find(shown, locales).length > 0;
    cut ||= walks.some((walk) => walk.cut) || found.some(({ deep }) => deep);
    if (!handed && !isState && !found.some(({ direct, inRows }) => direct.length || inRows.length)) break;
    const names = collect(found, walks, 'react', null, i + 1, handed);
    if (!nearest && (handed ? roots.some(({ held }) => held.ids.length) : found.some(({ named }) => named))) {
      nearest = true;
      rival ||= isState || names.size > 1 || walks.some(({ lengths }) => lengths.has(shown))
        || (count !== null && found.some(({ positions }) => positions.has(count) || positions.has(count - 1)));
    }
  }
  const answers = search.answers(requests), all = answers.map(({ walk }) => walk);
  for (const { requestId, walk } of answers) {
    const found = find(walk, shown, locales);
    cut ||= walk.cut || found.deep;
    collect([found], all, 'json', requestId, FROM_JSON, false);
  }
  cut ||= checks < 0;
  const literal = fiber !== null && /^\d[\d\s]*$/.test(shown) && gotString(node, fiber, search);
  return { evidence: [...evidence, ...loose], rowHints: keys, rival, literal, cut };
}

const LABEL = 40;

/** What a person would read out as a name: no lone numbers, no colon at the end. */
function words(text: string | null | undefined): string | null {
  const clean = (text ?? '').replace(/\s+/g, ' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N})?!.%]+$/gu, '');
  return /\p{L}/u.test(clean) ? Array.from(clean).slice(0, LABEL).join('').trim() : null;
}

/** The nearest words before or after this text in a container. */
function wordsNear(node: Text, container: Element, step: 'previousNode' | 'nextNode'): string | null {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  walker.currentNode = node;
  for (let at = walker[step](); at; at = walker[step]()) {
    const found = at.parentElement?.closest('script, style') ? null : words(at.textContent);
    if (found) return found;
  }
  return null;
}

/** The heading of this cell's column, or else of its row. */
function tableHeading(cell: HTMLTableCellElement): string | null {
  const row = cell.parentElement as HTMLTableRowElement, table = cell.closest('table'), first = table?.rows[0];
  const cellAt = (cells: HTMLTableCellElement[], column: number): HTMLTableCellElement | undefined => cells.find((one) => (column -= one.colSpan) < 0);
  let column = 0;
  for (let before = cell.previousElementSibling; before; before = before.previousElementSibling) column += (before as HTMLTableCellElement).colSpan;
  const noHead = first && first !== row && Array.from(first.cells).every(({ tagName }) => tagName === 'TH') ? [first] : [];
  for (const { cells } of table?.tHead ? Array.from(table.tHead.rows).reverse() : noHead) {
    const found = words(cellAt(Array.from(cells), column)?.textContent);
    if (found) return found;
  }
  return words(row.querySelector('th')?.textContent);
}

/** What stands next to this text on the page: its label. */
export function labelFor(node: Text): string | null {
  let box = node.parentElement;
  if (!box) return null;
  for (;;) {                                                 // the elements around this text that hold nothing else
    const given = words(box.getAttribute('aria-label')), beside = (box as HTMLOutputElement).labels?.[0];
    if (given) return given;
    if (beside && !beside.contains(node)) return words(beside.textContent);
    if (box.parentElement?.textContent?.trim() !== node.data.trim()) break;
    box = box.parentElement;
  }
  const label = box.closest('label'), cell = box.closest('td');
  const named = label ? wordsNear(node, label, 'previousNode') ?? wordsNear(node, label, 'nextNode') : cell && tableHeading(cell);
  if (named) return named;
  const parts = node.data.split(/[:：=]/);                   // "Coins: 20" is one text
  const own = parts.length === 2 && !/\d/.test(parts[0]!) ? words(parts[0]) : null;
  if (own) return own;
  for (let around: Element | null = box, up = 0; around && up < 4; around = around.parentElement, up++) {
    const before = wordsNear(node, around, 'previousNode');
    if (before || wordsNear(node, around, 'nextNode')) return before;
  }
  return null;
}
