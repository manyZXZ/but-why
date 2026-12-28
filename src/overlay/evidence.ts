import type { Scalar } from '../shared/protocol.js';
import { isShortened, ValueIndex } from '../shared/value.js';
import type { Evidence, Shown } from '../shared/value.js';
import { askedOf, hasForgotten, isDropped, type PageRequest } from './net.js';
import { Rows } from './row.js';
import { CHOICE, Written } from './written.js';

const COMPONENTS = 12;                                       // searched per text, from the one that made it outwards
const DEPTH = 6;                                             // objects in objects
const OBJECTS = 100_000;                                     // per press of Alt
const BIG = 50;                                              // elements or fields: such a list is often handed to every row
const MOST = 40;                                             // objects per text: more of them would be candidates anyway
const CHECKS = 5_000;                                        // comparisons of rows per text
const ANSWERS = 20;                                          // per method and path, or as many as have together
const SMALL = 2_000;                                         // objects
const LONG = 2_000;                                          // the history keeps no longer text either
const BESIDE = 200;                                          // the same for a text beside the value: it is sent with every text on the screen
const HELD = 20;                                             // values that stand in place of the shown one
const ITEMS = 1_000;                                         // single values in one array: a longer one is the data of a chart
const FROM_JSON = 99;

/** React's own data, as far as it is read here. */
interface Fiber { tag: number; key: string | null; index: number;
  return: Fiber | null; child: Fiber | null; sibling: Fiber | null; alternate: Fiber | null;
  stateNode: { current?: Fiber } | null; memoizedProps: any; memoizedState: any;
  dependencies?: { firstContext: any } | null; _debugOwner?: Maker | null }
/** A component that ran on the server. It has no tag. */
interface ServerComponent { tag?: undefined; key?: string | null; props?: Record<string, unknown> | null; owner?: Maker | null }
type Maker = Fiber | ServerComponent;                        // what makes elements
const MAKERS = new Set([0, 1, 2, 9, 11, 14, 15]);            // functions, classes, context consumers, forwardRef, memo
const CLASS = 1, ELEMENT = 5, TEXT = 6, FRAGMENT = 7;

/** An element of the array `list` on the way to an object. `ids`: the values of its fields that look like an identity; `own`: without those that name something else, like `orderId`. */
interface Step { list: object; index: number; object: object; ids: string[]; own: string[] }
interface Held { object: Record<string, unknown>; path: Step[];
  outer: { held: Held; key: string } | null;                 // the object around it, and which of its fields leads here
  root: boolean; deep: boolean;                              // root: the props themselves; deep: too deep to count
  ids: string[];                                             // the values of its fields that look like an identity
  siblings?: Record<string, Scalar> }
interface Place { held: Held; key: string }
/** Everything below one props object, one state, one context value, one JSON answer, or one big list in them. */
interface Walk { start: object; places: Map<Scalar, Place[]>; children: Set<Scalar>;
  items: Set<Scalar>;                                        // single values that stand in arrays
  rows: Map<string, Held[]>;                                 // the objects in arrays, by the values of their `ids`
  lacking: Map<string, Held[]>;                              // those of them without a certain field
  fields: Map<string, Map<object, Set<string>>>;             // by a text, then by the array: the fields of its objects that hold this text
  records: Map<string, object[]>;                            // by the name of an id and its value
  lengths: Set<string>; omitted?: true; cut: boolean; found: Map<string, Found> }
/** The places of one value in a walk, sorted once for all texts: a column of zeros has as many as the table has rows. */
interface Found { direct: Place[]; inRows: Place[];          // direct: reached without an array
  byId: Map<string, Map<string, Place[]>>;                   // those in rows, by the `ids` of the innermost one, then by the name of the field
  positions: Set<number>;                                    // of these rows in their arrays
  named: boolean; deep: boolean }                            // named: an object with an identity is among them; deep: one was too deep to count
interface Part { walks: Walk[]; bare: Set<Scalar> }          // bare: single values that are a state or a context of their own
/** What a component holds. Beside `props` and `kept` there is what it worked out: refs and memos. */
interface Holding extends Part { props: Part; kept: Part;    // kept: in a state or a context
  lone: Set<Scalar> }                                        // single values that are a state of their own
interface Answer { requestId: string; walks: Walk[];
  like: string }                                             // the question without its long numbers: every poll with the time in it asks alike
/** A React key above a text. `place`: it may only be the number of this place in the list. Then it stands for nothing but the row with this id at the same place. */
interface Key { id: string; place: number | null; element: Element | null }   // element: what it is the key of, as far as it is around the text
/** What one component or one answer has to say about a text. */
interface Group { from: Evidence['from']; answer: Answer | null; distance: number; walks: Walk[]; found: Found[];
  handed: boolean; isState: boolean; named: boolean }        // handed: the component got the value alone

const NOTHING: Found = { direct: [], inRows: [], byId: new Map(), positions: new Set(), named: false, deep: false };

const isOwnId = (field: string): boolean => /^(_?id|key|slug|uuid)$/.test(field);
const looksLikeId = (field: string): boolean => isOwnId(field) || /Id$|_id$/.test(field);
const plainName = (field: string): string => field.replaceAll('_', '').toLowerCase();
const isNumber = (key: string | null): boolean => key !== null && String(Number(key)) === key;
/** "/shop" or "q=shoe&page=2", but not "gid://shop/Pack/1" or the end of a text in base64. */
const isAddress = (key: string): boolean => /^(?:[/?]|https?:)|=[^=]/.test(key);
/** What React.Children makes of keys: ".$small" was "small", ".1:0" had none, and in "0/.$small" a kit gave its copy a key too. */
const RENAMED = /^(?:(?:[^/]|\/\/)*\/)?\.(?:[\da-z]+:)*(?:[\da-z]+|\$([^]*))$/;
/** The key as the app wrote it, also after several kits. */
function writtenKey(key: string | null): string | null {
  const renamed = key === null ? null : RENAMED.exec(key);
  return renamed ? writtenKey(renamed[1]?.replaceAll('=2', ':').replaceAll('=0', '=') ?? null) : key;
}
/** React keeps two copies of a component, and an owner can be either of them. */
const isSame = (one: Maker | null | undefined, other: Maker): boolean => one === other || (one?.tag !== undefined && one.alternate === other);

/** Only these are entered: touching the `params` of a Next.js page writes errors to the app's console. */
function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    const prototype: unknown = Object.getPrototypeOf(value);
    return (prototype === Object.prototype || prototype === Array.prototype || prototype === null) && !Object.hasOwn(value, '$$typeof');
  } catch {
    return false;                                            // a window of another origin, or a proxy that was revoked, like an old draft of Immer
  }
}

/** Reads one field, but never runs a getter: React warns when `key` is read from props. */
function read(object: object, field: string): unknown {
  return Object.getOwnPropertyDescriptor(object, field)?.value;
}

const isEffect = (state: unknown): boolean => isPlain(state) && typeof read(state, 'create') === 'function';

function scalar(value: unknown): Scalar | undefined {
  if (typeof value === 'string') return value.length > LONG ? undefined : value;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (typeof value === 'bigint') return String(value);
  try {
    return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : undefined;
  } catch {
    return undefined;                                        // a revoked proxy
  }
}

/** True: it is the first one of that name. */
function addTo<K, T>(lists: Map<K, T[]>, name: K, item: T): boolean {
  const list = lists.get(name);
  if (list) list.push(item);
  else lists.set(name, [item]);
  return !list;
}

/** Adds the walks of what is not in the list yet: the first one is the closest. */
function join(walks: Walk[], more: Walk[]): void {
  for (const walk of more) if (!walks.some(({ start }) => start === walk.start)) walks.push(walk);
}

/** One press of Alt: every component, object and answer is read once, however many texts ask. */
class Search {
  private left = OBJECTS;
  private readonly fibers = new Map<Fiber, Fiber | null>();
  private readonly holdings = new Map<Maker, Holding>();
  private readonly given = new Map<unknown, Set<object>>();  // the props in what `root.render` got
  private readonly counting = new Map<Fiber | null, number | null>();           // by the parent of the list
  private readonly lists = new Map<Fiber | null, { size: number; counted: boolean }>();        // by the parent too
  private readonly itemKeys = new Map<Maker, string | null>();
  private readonly ids = new Map<unknown[], Map<string, Set<unknown>>>();      // by the list and the name of the id
  private readonly shown = new Map<Element, { all: string; names: Set<string> | null; others: Map<Step, boolean> }>();
  private readonly walks: Map<object, Walk[]>[] = [];          // by the depth they start at
  private readonly values = new ValueIndex<Scalar>();        // every value once: what a text can mean is worked out here
  private meant: { text: string; reads: number; values: Scalar[] } | null = null;
  private reads = 0;
  private newest: Answer[] | null = null;
  readonly rows = new Rows();
  leftOut = false;                                           // not all answers are read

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

  /**
   * What the keys in a list count from, if they may only count its places. Null: they are ids.
   * A row for the total with a word as its key says nothing about the others, and one number alone does not count from below 0.
   */
  private countsFrom(list: Fiber | null): number | null {
    const known = this.counting.get(list);
    if (known !== undefined) return known;
    const steps: number[] = [];
    for (let at = list?.child ?? null; at; at = at.sibling) if (isNumber(at.key)) steps.push(Number(at.key) - at.index);
    const [first = null] = steps, from = first !== null && steps.every((step) => step === first) && (first >= 0 || steps.length > 1) ? first : null;
    this.counting.set(list, from);
    return from;
  }

  /** The keys above, from the inside out, without those that count the places from 0. */
  keysAbove(fiber: Fiber | null): Key[] {
    const keys: Key[] = [];
    let element: Element | null = null;
    for (let at = fiber; at; at = this.parent(at)) {
      if (at.tag === ELEMENT) element = at.stateNode as unknown as Element;
      if (at.key === null) continue;
      const from = isNumber(at.key) ? this.countsFrom(this.parent(at)) : null;
      if (from === null || from > 0) keys.push({ id: at.key, place: from === 1 ? at.index : null, element });
    }
    return keys;
  }

  /** `size`: how many children this parent has, 0 if one of them has no key. `counted`: numbers as keys only say which one it is, also with holes or dividers. */
  private listIn(parent: Fiber | null): { size: number; counted: boolean } {
    const known = this.lists.get(parent);
    if (known) return known;
    const numbers: number[] = [];
    let size = 0, isKeyed = true;
    for (let at = parent?.child ?? null; at; at = at.sibling, size++) {
      const key = writtenKey(at.key);
      if (isNumber(key)) numbers.push(Number(key));
      isKeyed &&= at.key !== null;
    }
    const list = { size: isKeyed ? size : 0, counted: numbers.includes(0) || numbers.every((number, i) => number === i + 1) || (this.countsFrom(parent) ?? 2) <= 1 };
    this.lists.set(parent, list);
    return list;
  }

  /** The item itself, or the box that a kit put around each of its children: only there are its neighbours to be seen. */
  private boxOf(item: Fiber, owner: Maker): Fiber {
    let box = item;
    for (let up = this.parent(item); up && !up.child?.sibling && !isSame(up, owner) && !isSame(up._debugOwner, owner); up = this.parent(up)) box = up;
    return box;
  }

  /**
   * Who wrote this element. For a Fragment that is an only child React notes nobody (18) or what is around it (19), but the element itself knows it. It is
   * among the children that what is around it was given, unless that made it itself.
   */
  private writerOf(item: Fiber): Maker | null {
    const writer = item._debugOwner ?? null, around = item.tag === FRAGMENT ? this.parent(item) : null;
    if (!around || (writer && !isSame(writer, around))) return writer;
    const { memoizedProps: props } = around, children = around.tag === FRAGMENT ? props : props?.children, element = Array.isArray(children) ? children[item.index] : children;
    if (element?._owner && element.key === item.key) return element._owner;
    return MAKERS.has(around.tag) ? around : this.writerOf(around);
  }

  /** Whether a kit inside of what the owner wrote took this key from its props, as in `<Tabs items={[{ key: pack.id, children: <Price /> }]} />`. One like "cell-0" it made up. */
  private isFromKit(item: Fiber, owner: Maker): boolean {
    const kit = item._debugOwner, key = writtenKey(item.key);
    if (!kit || key === null) return false;
    const values = isNumber(key) ? [key, Number(key)] : [key], { walks } = this.holding(kit.tag === undefined ? kit : this.current(kit) ?? kit).props;
    if (!values.some((value) => walks.some(({ places, items }) => places.has(value) || items.has(value)))) return false;
    let around = this.parent(item);
    while (around && !isSame(around._debugOwner, owner)) around = this.parent(around);
    return around !== null;
  }

  /** See `Evidence.itemKey`. `fiber`: a text in this component. */
  itemKey(maker: Maker, fiber: Fiber | null): string | null {
    const known = this.itemKeys.get(maker);
    if (known !== undefined) return known;
    const isServer = maker.tag === undefined, owner = isServer ? maker.owner : maker._debugOwner, own = isServer ? writtenKey(maker.key ?? null) : null;
    let found = isNumber(own) ? null : own, itself = isServer ? null : maker;
    // A number may be a place. What a server component returned has its key, and there its neighbours are to be seen.
    if (isNumber(own)) for (let at = fiber; owner && at && !isSame(at, owner) && !isSame(at._debugOwner, owner); at = this.parent(at)) if (writtenKey(at.key) === own) itself = at;
    for (let at = isServer ? fiber : maker; owner && at && found === null && !isSame(at, owner); at = this.parent(at)) {
      const key = at === itself || isSame(this.writerOf(at), owner) || this.isFromKit(at, owner) ? writtenKey(at.key) : null;
      if (key === null) continue;
      const box = this.boxOf(at, owner), parent = this.parent(box), { size, counted } = this.listIn(parent), props = parent?.memoizedProps, children = Array.isArray(props) ? props : props?.children;
      // An address on one element alone only starts a page transition or a question anew. React freezes the children that stand side by side in the JSX, a list of one it does not.
      const isItem = at === itself || size > 1 || !isAddress(key) || (size === 1 && box === at && Array.isArray(children) && !Object.isFrozen(children));
      const isPlace = isNumber(key) && (writtenKey(box.key) === key ? counted : [0, 1].includes(Number(key) - box.index));
      if (isItem && !isPlace) found = key;
    }
    this.itemKeys.set(maker, found);
    return found;
  }

  /** The fields that hold this text in the objects of a list. Worked out once: a word like "active" stands in every row. */
  private fieldsWith(text: string, list: object, walk: Walk): string[] {
    const places = walk.places.get(text);
    if (!places) return [];
    let lists = walk.fields.get(text);
    if (!lists) {
      walk.fields.set(text, lists = new Map());
      for (const { held, key } of places) {
        const row = held.path.at(-1);
        if (row?.object !== held.object) continue;
        const fields = lists.get(row.list);
        if (fields) fields.add(key);
        else lists.set(row.list, new Set([key]));
      }
    }
    return Array.from(lists.get(list) ?? []);
  }

  /**
   * Whether the element of a key shows the name of another row in the list, and not that of the row with this id. Then the key is no id:
   * a ranking sorted in the browser and a virtual list count their places too, and row 3 of the list can stand at place 2.
   */
  showsAnother({ element }: Key, row: Step, walks: Walk[]): boolean {
    if (!element) return false;
    let shown = this.shown.get(element);
    if (!shown) this.shown.set(element, shown = { all: element.textContent ?? '', names: null, others: new Map() });
    let another = shown.others.get(row);
    if (another !== undefined) return another;
    const { all } = shown, missing = new Set(Object.keys(row.object).filter((field) => {
      const own = read(row.object, field);
      return typeof own === 'string' && !all.includes(own);
    }));
    another = missing.size > 0 && Array.from(shown.names ??= namesIn(element)).some((name) => walks.some((walk) => this.fieldsWith(name, row.list, walk).some((field) => missing.has(field))));
    shown.others.set(row, another);
    return another;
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

  /** Whether `root.render` got this component, alone or inside others. Then no component made its props. */
  isGiven(maker: Fiber): boolean {
    let root = maker;
    while (root.return) root = root.return;
    const element: any = (root.stateNode?.current ?? root).memoizedState?.element;
    let given = this.given.get(element);
    if (!given) {
      this.given.set(element, given = new Set());
      const inside = [element];
      for (const one of inside) {                            // it grows on the way
        if (Array.isArray(one)) for (const item of one) inside.push(item);
        else if (one?.props) {
          given.add(one.props);
          inside.push(one.props.children);
        }
      }
    }
    return given.has(maker.memoizedProps);
  }

  holding(maker: Maker): Holding {
    let holding = this.holdings.get(maker);
    if (holding) return holding;
    holding = { walks: [], bare: new Set(), props: { walks: [], bare: new Set() }, kept: { walks: [], bare: new Set() }, lone: new Set() };
    this.holdings.set(maker, holding);
    this.reads++;
    const { props, kept } = holding;
    const add = (value: unknown, part: Part | null, depth = 1): void => {
      const single = scalar(value), walks = single === undefined && isPlain(value) ? this.walk(value, depth) : [];
      for (const each of part ? [holding!, part] : [holding!]) {
        if (single !== undefined) this.keep(single, each.bare);
        join(each.walks, walks);
      }
    };
    if (maker.tag === undefined) {
      add(maker.props ?? undefined, props, 0);
      return holding;
    }
    add(maker.memoizedProps ?? undefined, props, 0);
    if (maker.tag === CLASS) add(maker.memoizedState, kept);
    else for (let hook = maker.memoizedState; hook && typeof hook === 'object' && 'memoizedState' in hook; hook = hook.next) {
      // `queue`: a state, a reducer or a store outside of React; refs and memos have none.
      // A memo is kept in a pair with what it depends on, and what Jotai reads from an atom in a reducer that starts with [value, store, atom].
      const { memoizedState: state, queue } = hook, parts = isPlain(state) && Array.isArray(state) ? state : [];
      const isPart = queue ? parts.length > 2 && isPlain(parts[2]) && typeof read(parts[2], 'read') === 'function' : parts.length === 2 && (parts[1] === null || Array.isArray(parts[1]));
      const value = isPart ? parts[0] : state;
      if (!isEffect(state)) add(value, queue ? kept : null);
      const single = queue ? scalar(value) ?? null : null;
      if (single !== null) holding.lone.add(single);
    }
    for (let context = maker.dependencies?.firstContext; context; context = context.next) add(context.memoizedValue, kept);
    return holding;
  }

  private recordsIn(walk: Walk, name: string, id: Scalar): object[] {
    const places = walk.places.get(id), known = `${name} ${id}`;
    let records = places ? walk.records.get(known) : [];
    if (!records) walk.records.set(known, records = places!.filter(({ key }) => key === name).map(({ held }) => held.object));
    return records;
  }

  /** What this field holds in the record with this id. The nearest component that has the record in a state or a context tells: it may be a copy that the others do not reach. */
  nowIn(makers: Maker[], name: string, id: Scalar, field: string): Scalar[] {
    for (const maker of makers) {
      const values = this.holding(maker).kept.walks.flatMap((walk) => this.recordsIn(walk, name, id)).map((record) => scalar(read(record, field))).filter((value) => value !== undefined);
      if (values.length) return values;
    }
    return [];
  }

  /** The ids of the rows in this list, which can be long and nearly empty. */
  idsIn(list: unknown[], name: string): Set<unknown> {
    const known = this.ids.get(list) ?? new Map<string, Set<unknown>>();
    this.ids.set(list, known);
    let ids = known.get(name);
    if (!ids) known.set(name, ids = new Set(Object.keys(list).map((index) => read(list, index)).filter((row): row is object => isPlain(row) && name in row).map((row) => read(row, name))));
    return ids;
  }

  /**
   * The newest answer to each question of the page, the newest first. An address with the time in it is a new question every time, so there is a limit.
   * A list in which every row asks for its own value has many small answers: they are all read.
   */
  answers(requests: PageRequest[]): Answer[] {
    if (this.newest) return this.newest;
    const asked = new Set<string>(), perPath = new Map<string, { count: number; objects: number }>(), answers: Answer[] = this.newest = [];
    for (let i = requests.length - 1; i >= 0; i--) {
      const request = requests[i]!, { id, json } = request, path = `${request.method} ${request.path}`, question = askedOf(request);
      if (id === null || asked.has(question)) continue;
      if (isDropped(request)) this.leftOut = true;
      if (!isPlain(json)) continue;
      asked.add(question);
      const { count, objects } = perPath.get(path) ?? { count: 0, objects: 0 }, left = this.left;
      if (count >= ANSWERS && objects >= SMALL) {
        this.leftOut = true;
        continue;
      }
      answers.push({ requestId: id, walks: this.walk(json, 1), like: question.length > LONG ? question : question.replace(/\d{8,}/g, '') });
      perPath.set(path, { count: count + 1, objects: objects + left - this.left });
    }
    if (hasForgotten(asked)) this.leftOut = true;
    return answers;
  }

  /** The values among all that were read so far that this text can stand for. */
  meaning(text: string, locales: string[]): Scalar[] {
    if (this.meant?.text !== text || this.meant.reads !== this.reads) this.meant = { text, reads: this.reads, values: this.values.find(text, locales) };
    return this.meant.values;
  }

  /** Whether the value is anywhere in here, also where it says nothing about a row. */
  has({ walks, bare }: Part, text: string, locales: string[]): boolean {
    return this.meaning(text, locales).some((value) => bare.has(value) || walks.some(({ places, children, items }) => places.has(value) || children.has(value) || items.has(value)));
  }

  find(walk: Walk, text: string, locales: string[]): Found {
    let found = walk.found.get(text);
    if (found) return found;
    const values = this.meaning(text, locales).filter((value) => walk.places.has(value));
    walk.found.set(text, found = values.length ? { direct: [], inRows: [], byId: new Map(), positions: new Set(), named: false, deep: false } : NOTHING);
    for (const value of values) for (const place of walk.places.get(value)!) {
      const { path, ids, deep } = place.held, row = path.at(-1);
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
      for (const id of new Set(row.ids)) {
        let fields = found.byId.get(id);
        if (!fields) found.byId.set(id, fields = new Map());
        addTo(fields, plainName(place.key), place);
      }
    }
    return found;
  }

  private keep(value: Scalar, list: Set<Scalar>): void {
    this.values.add(value, value);
    list.add(value);
  }

  /** Props start at depth 0. The first walk is that of the object itself, the others are those of the big lists in it. */
  private walk(start: object, depth: number, around: Held['outer'] = null): Walk[] {
    const known = this.walks[depth] ??= new Map<object, Walk[]>(), ready = known.get(start);
    if (ready) return ready;
    const walk: Walk = { start, places: new Map(), children: new Set(), items: new Set(), rows: new Map(), lacking: new Map(), fields: new Map(), records: new Map(), lengths: new Set(), cut: false, found: new Map() };
    const walks = [walk], isProps = depth === 0;
    // Twice at most: a row often gets its own object and the whole list, and both say something about it.
    const seen = { direct: new Set<object>(), inRows: new Set<object>() };
    known.set(start, walks);
    this.reads++;
    let level: [object, Step[], Held['outer']][] = [[start, [], around]];
    for (; level.length; depth++) {
      const next: [object, Step[], Held['outer']][] = [];
      for (const [object, path, outer] of level) {
        const before = path.length ? seen.inRows : seen.direct;
        if (before.has(object)) continue;
        if (this.left === 0) {
          walk.cut = true;
          return walks;
        }
        this.left--;
        before.add(object);
        if (Array.isArray(object)) {
          walk.lengths.add(String(object.length));
          for (const index of Object.keys(object)) {         // by its keys: an array can be long and nearly empty
            const item = Object.getOwnPropertyDescriptor(object, index);
            if (item?.get) walk.omitted = true;              // React puts getters in place of rows it left out of server props
            const value: unknown = item?.value, single = object.length > ITEMS ? undefined : scalar(value);
            if (single !== undefined) this.keep(single, walk.items);
            else if (isPlain(value)) next.push([value, [...path, { list: object, index: Number(index), object: value, ids: [], own: [] }], outer]);
          }
          continue;
        }
        const root = isProps && object === start, step = path.at(-1), inArray = step?.object === object;
        const held: Held = { object: object as Record<string, unknown>, path, outer, root, deep: depth > DEPTH, ids: inArray ? step.ids : [] };
        for (const field of Object.keys(object)) {
          const value = read(object, field), single = scalar(value);
          // What React shows in a component, or an element of it in an object of the app. A single value in a record is a field: there may be a column of this name.
          if (field === 'children' && (root || single === undefined)) {
            if (root) for (const child of [value].flat(9)) {
              const one = scalar(child);
              if (one !== undefined) this.keep(one, walk.children);
            }
            continue;
          }
          if (single === undefined) {
            if (!isPlain(value)) continue;
            const inside = root ? null : { held, key: field };
            if (!path.length && depth < DEPTH && (Array.isArray(value) ? value : Object.keys(value)).length >= BIG) join(walks, this.walk(value, depth + 1, inside));
            else next.push([value, path, inside]);
          } else if (single !== null) {
            if (addTo(walk.places, single, { held, key: field })) this.values.add(single, single);
            if (looksLikeId(field)) held.ids.push(String(single));
            if (inArray && isOwnId(field)) step.own.push(String(single));
          }
        }
        if (inArray) for (const id of new Set(held.ids)) addTo(walk.rows, id, held);
      }
      level = next;
    }
    return walks;
  }
}

function rowsLacking(field: string, id: string, walk: Walk): Held[] {
  const name = `${id} ${field}`;
  let rows = walk.lacking.get(name);
  if (!rows) walk.lacking.set(name, rows = walk.rows.get(id)!.filter(({ object }) => !(field in object)));
  return rows;
}

/** Which keys above the text the array elements on a path are tied to, from the inside out. Null: one of them to none. `anywhere`: the place does not matter. */
function tied(path: Step[], keys: Key[], anywhere = false): number[] | null {
  const used: number[] = [];
  let at = 0;
  for (let i = path.length - 1; i >= 0; i--) {
    const { ids, own, index } = path[i]!, fits = ({ id, place }: Key): boolean => ids.includes(id) && (anywhere || place === null || (place === index && own.includes(id)));
    while (at < keys.length && !fits(keys[at]!)) at++;
    if (at === keys.length) return null;
    used.push(at++);
  }
  return used;
}

/** Whether the element that is tied to this key is what the key stands for. Else it only refers to that. */
function isItself(path: Step[], used: number[], at: number, keys: Key[]): boolean {
  return path[path.length - 1 - used.indexOf(at)]!.own.includes(keys[at]!.id);
}

/** What a record calls itself. */
function idOf(object: Record<string, unknown>): string | null {
  for (const field of ['_id', 'id', 'key', 'slug', 'uuid']) {
    const id = scalar(read(object, field));
    if (id !== undefined && id !== null) return `${field} ${id}`;
  }
  return null;
}

function siblingsOf(held: Held): Record<string, Scalar> {
  if (held.siblings) return held.siblings;
  held.siblings = {};
  for (const field of Object.keys(held.object)) {
    const single = field === 'children' && held.root ? undefined : scalar(read(held.object, field));
    if (single !== undefined && !(typeof single === 'string' && single.length > BESIDE)) held.siblings[field] = single;
  }
  return held.siblings;
}

/** See `Evidence.outer`. */
function outerOf(held: Held): NonNullable<Evidence['outer']> {
  const outer: NonNullable<Evidence['outer']> = [];
  for (let at = held.outer; at; at = at.held.outer) outer.push({ key: at.key, id: scalar(read(at.held.object, '_id')) ?? scalar(read(at.held.object, 'id')) ?? null });
  return outer;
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

/**
 * Whether the text can stand in the code as it is. A sign beside the digits says nothing about that, as in `{\`#${order.id}\`}`, but the 5 in "/5" is what
 * something is counted against. A shortened number is always a string: only words or signs around it say so, as in "10K+ users".
 */
function isWritten(node: Text, shown: string, locales: string[], fiber: Fiber, search: Search): boolean {
  const beside = node.data.trim().replace(shown, ''), isPlainNumber = /^\d[\d\s]*$/.test(shown);
  return (isPlainNumber ? !beside || /[\p{L}\p{N}/]/u.test(beside) : !!beside && isShortened(shown, locales)) && gotString(node, fiber, search);
}

/** Whether words stand on both sides of this number, and more than its name and its unit: not in "30 coins", "Level 30 reached" or "Price per seat 30". */
function isInSentence(text: string, shown: string): boolean {
  const at = text.lastIndexOf(shown), [before, after] = [text.slice(0, Math.max(at, 0)), text.slice(at + shown.length)].map((part) => part.match(/[\p{L}'’]+/gu)?.length ?? 0);
  return at >= 0 && before! > 0 && after! > 0 && before! + after! >= 3;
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
  const keys = search.keysAbove(fiber), proven = new Set<Key>(), denied = new Set<Key>();   // proven: a row with this value is tied to it; denied: it is no id

  const groups: Group[] = [];
  let cut = false, omitted = false, checks = CHECKS;
  const look = (walks: Walk[]): Found[] => {
    const found = walks.map((walk) => search.find(walk, shown, locales));
    cut ||= walks.some((walk) => walk.cut) || found.some(({ deep }) => deep);
    return found;
  };
  const isIn = (values: Set<Scalar>): boolean => search.meaning(shown, locales).some((value) => values.has(value));
  const makers = fiber ? search.makers(fiber) : [];
  for (const [i, maker] of makers.entries()) {
    const { walks, bare } = search.holding(maker), found = look(walks), roots = found.flatMap(({ direct }) => direct.filter(({ held }) => held.root));
    if (maker.tag === undefined) omitted ||= walks.some((walk) => walk.omitted);
    const handed = roots.length > 0 || walks.some(({ children }) => isIn(children)), isState = isIn(bare);
    if (!handed && !isState && !found.some(({ direct, inRows }) => direct.length || inRows.length)) break;
    groups.push({ from: 'react', answer: null, distance: i + 1, walks, found, handed, isState,
      named: handed ? roots.some(({ held }) => held.ids.length) : found.some(({ named }) => named) });
  }
  const answers = search.answers(requests), theirs = answers.flatMap(({ walks }) => walks);
  for (const answer of answers) {
    const found = look(answer.walks);
    if (found.some((one) => one !== NOTHING)) groups.push({ from: 'json', answer, distance: FROM_JSON, walks: theirs, found, handed: false, isState: false, named: false });
  }

  const isBound = ({ held, key }: Place, walks: Walk[]): boolean => {
    if (--checks < 0) return false;
    const used = tied(held.path, keys);
    if (!used) return false;
    // Orders and users may carry the same numbers. Then nobody knows which of the two a key means.
    // The lines of an order carry its number too, but as `orderId`: they do not make the order doubtful.
    const near = used[0]!, itself = isItself(held.path, used, near, keys);
    for (const { id } of keys.slice(0, near + 1)) for (const walk of walks) if (walk.rows.has(id)) for (const other of rowsLacking(key, id, walk)) {
      if (--checks < 0) return false;
      const its = held.path.some((step) => step.object === other.object) ? null : tied(other.path, keys, true);
      if (its && used.every((at) => its.includes(at)) && (!itself || isItself(other.path, its, near, keys))) return false;
    }
    const wrong = used.filter((at, i) => {
      const { id } = keys[at]!, row = held.path[held.path.length - 1 - i]!;
      return /^\d+$/.test(id) && row.own.includes(id) && search.showsAnother(keys[at]!, row, walks);
    });
    for (const at of used) (wrong.includes(at) ? denied : proven).add(keys[at]!);
    return !wrong.length;
  };
  // All lines of an order carry its id, so each of them is tied to the key of the order. The one that is tied to a nearer key stands in this row.
  const nearest = new Map<string, number>();                 // by the name of the field
  for (const { walks, found } of groups) for (const { byId } of found) keys.forEach(({ id }, at) => byId.get(id)?.forEach((places, name) => {
    if ((nearest.get(name) ?? keys.length) > at && places.some((place) => isBound(place, walks))) nearest.set(name, at);
  }));

  const evidence: Evidence[] = [], loose: Evidence[] = [], main = groups.findIndex(({ named }) => named);
  const count = String(Number(shown)) === shown ? Number(shown) : null;
  // A lone state or context nearer than the object: a counter that starts at 1 is not the `id` of product 1 around it.
  let rival = keys.some(({ id }) => id === shown) || groups.slice(0, main + 1).some(({ isState }) => isState);
  const newest = new Map<string, Answer>();                  // by what was asked, the field and the id
  for (const group of groups) {
    const { from, answer, distance, walks, found, handed } = group, requestId = answer?.requestId ?? null, names = new Set<string>();
    const add = (place: Place, row: Evidence['row']): boolean => {
      const list = row === 'loose' ? loose : evidence, passed = handed && !place.held.root;
      if (answer) {
        // An answer that was not read could name another row, unless React has the record itself.
        if (row !== 'loose' && main < 0 && search.leftOut) cut = true;
        const id = idOf(place.held.object), name = `${answer.like} ${place.key} ${id}`;
        if (id !== null && !newest.has(name)) newest.set(name, answer);
        if (id !== null && newest.get(name) !== answer) return true;     // a page that polls gets the same record again and again
      }
      if (list.length === MOST) {
        cut ||= row !== 'loose';
        return false;
      }
      if (!passed && row !== 'loose') names.add(plainName(place.key));
      const asProp = handed && place.held.root;
      list.push({ from, requestId, key: place.key, siblings: siblingsOf(place.held), distance, row, passed, asProp, ...(place.held.outer && { outer: outerOf(place.held) }), itemKey: asProp ? search.itemKey(makers[distance - 1]!, fiber) : null });
      return true;
    };
    for (const { direct, inRows, byId } of found) {
      direct.every((place) => add(place, 'none'));
      const tried = new Set<Place>();
      // From the inside out: the row of this text comes first.
      keys.forEach(({ id }, at) => byId.get(id)?.forEach((places, name) => {
        const isNearest = nearest.get(name) === at;
        places.every((place) => {
          if (tried.has(place)) return true;
          if (checks < 0) return false;
          tried.add(place);
          return isNearest && isBound(place, walks) ? add(place, 'bound') : add(place, 'loose') || isNearest;
        });
      }));
      inRows.every((place) => tried.has(place) || add(place, 'loose'));
    }
    if (group === groups[main]) rival ||= names.size > 1 || walks.some(({ lengths }) => lengths.has(shown))
      || (count !== null && found.some(({ positions }) => positions.has(count) || positions.has(count - 1)));
  }
  // 2 things in the cart are not product 2, and not the 2 it has in stock: a state has the value, no object of React has it, and in the answers it is an id or a single digit.
  if (main < 0 && evidence.length && groups.some(({ isState }) => isState) && evidence.every(({ from, key }) => from === 'json' && (isOwnId(key) || /^\d$/.test(shown)))) rival = true;
  cut ||= checks < 0;
  const originOf = (): Shown['origin'] => {
    if (!start) return 'server';                             // no React around the text
    let at = 0;
    for (; at < makers.length; at++) {
      const { props, kept } = search.holding(makers[at]!);
      if (search.has(kept, shown, locales)) return 'state';
      if (!search.has(props, shown, locales)) break;
    }
    // The first one without the value made the props of the last one with it, or the text itself.
    if (makers.slice(0, at + 1).some(({ tag }) => tag === undefined)) return 'server';
    // The Pages Router of Next.js renders the whole app with the data of the page. An element in a table of routes has no maker either, but its props are written in the code.
    const last = makers[at - 1];
    return last?.tag !== undefined && search.isGiven(last) ? 'server' : null;
  };
  const literal = fiber !== null && isWritten(node, shown, locales, fiber, search), origin = originOf();
  // Only the first few rows survived. Loose matches there say nothing about a row React left out.
  const partial = omitted && origin === 'server' && !evidence.length;
  const all = partial ? [] : [...evidence, ...loose];
  const identity = (siblings: Record<string, Scalar>): [string, Scalar] | undefined => Object.entries(siblings).find(([field]) => isOwnId(field));
  /** What stands on the page by now in place of this value. */
  const instead = (): Scalar[] => {
    const isCopied = evidence.some(({ from }) => from === 'react'), isOwnState = groups.some(({ from, isState }) => from === 'react' && isState);
    // Written in the code, and no object of the page says otherwise: nobody expects it to change.
    if (origin === null && !isCopied) return [];
    const held = new Set<Scalar>(), isChoice = !!node.parentElement?.closest(CHOICE);
    /**
     * `isOld`: a component still has the shown value. Then the text most likely shows just that, and an input, a draft or another copy with a newer value does not
     * refresh it. It is old on purpose if it is a choice, or if the page shows the newer value too.
     */
    const add = (values: Scalar[], isOld: boolean, id: Scalar | undefined): void => {
      if (isIn(new Set(values))) return;                     // where the shown value stands too, nothing has taken its place
      const row = isOld && !isChoice ? rowOf(keys.find((key) => key.id === String(id) && !denied.has(key) && (key.place === null || proven.has(key)))) : [];
      for (const value of values) if (!(typeof value === 'string' && value.length > BESIDE) && (!isOld || isChoice || writtenIn(search, locales).shows(value, row))) held.add(value);
    };
    for (const { from, distance } of groups) if (from === 'react') {
      const { props, lone } = search.holding(makers[distance - 1]!), [given] = look(props.walks).flatMap(({ direct }) => direct);
      if (given) for (const value of lone) add([value], true, identity(siblingsOf(given.held))?.[1]);
    }
    // The best objects that the page still has tell: tied before loose, React before an answer. In a list only the row of the text counts.
    let best: Evidence | null = null;
    const asked = new Set<string>();                         // many answers can have the same record
    for (const one of all) {
      if (best && (best.from !== one.from || (best.row === 'loose') !== (one.row === 'loose'))) break;
      const [name, id] = identity(one.siblings) ?? [], question = `${one.from} ${one.row === 'loose'} ${name} ${id} ${one.key}`;
      if (name !== undefined && asked.has(question)) continue;
      asked.add(question);
      const values = name === undefined ? alike(one) : search.nowIn(makers, name, id!, one.key);
      if (values.length) best ??= one;
      add(values, one.row !== 'loose' && (isCopied || isOwnState), id);
      if (!values.length && name !== undefined && one.from === 'json' && one.row !== 'loose') add(answered(name, id!, one.key), true, id);
    }
    return Array.from(held).slice(0, HELD);
  };
  /** What the key stands for, all of it: a row of the list can be two rows of a table. */
  const rowOf = (key: Key | undefined): Element[] => {
    let at = key ? fiber : null;
    while (at && at.key !== key!.id) at = search.parent(at);
    const elements: Element[] = [], collect = (one: Fiber): void => {
      if (one.tag === ELEMENT) elements.push(one.stateNode as unknown as Element);
      else for (let child = one.child; child; child = child.sibling) collect(child);
    };
    if (at) collect(at);
    return elements;
  };
  const isListed = ({ from, row, itemKey, siblings }: Evidence): boolean => (from === 'react' && row !== 'none') || itemKey !== null
    || keys.some(({ id }) => Object.values(siblings).some((value) => String(value) === id));
  /** A list around the text has lost this record and kept others. Then another list names it on purpose, like one of messages. An empty list says nothing. */
  const hasLeft = ({ siblings }: Evidence): boolean => {
    const [name, id] = identity(siblings) ?? [];
    if (name === undefined) return false;
    const isWithout = (list: unknown): boolean => {
      const ids = Array.isArray(list) ? search.idsIn(list, name) : null;
      return ids !== null && ids.size > 0 && !ids.has(id);
    };
    return makers.some((maker) => search.holding(maker).kept.walks.some(({ start }) => isWithout(start) || (!Array.isArray(start) && Object.keys(start).some((field) => isWithout(read(start, field))))));
  };
  const valuesOf = (objects: object[], field: string): Scalar[] => objects.map((object) => scalar(read(object, field))).filter((value) => value !== undefined);
  /** The same for an object without an id: a state around it with the same fields is about the same thing. It may be the object itself, and that says nothing. */
  const alike = ({ siblings, key, distance, row, asProp }: Evidence): Scalar[] => {
    for (const maker of row === 'loose' || asProp ? [] : distance === FROM_JSON ? makers : makers.slice(distance - 1, distance)) {
      const states = search.holding(maker).kept.walks.map(({ start }) => start).filter((state) => !Array.isArray(state) && Object.keys(siblings).every((field) => field in state));
      const values = valuesOf(states, key);
      if (values.length) return isIn(new Set(values)) ? [] : values;
    }
    return [];
  };
  /** The same from the newest answer with this record: a component that is not around the text may show it. */
  const answered = (name: string, id: Scalar, field: string): Scalar[] => {
    for (const { walks } of answers) {
      const values = valuesOf(walks.flatMap(({ places }) => (places.get(id) ?? []).filter(({ key }) => key === name).map(({ held }) => held.object)), field);
      if (values.length) return values;
    }
    return [];
  };
  const lists = start && !partial ? [] : search.rows.around(node);
  const called = start || !/^\d$/.test(shown) ? [] : namesOf(node, shown);
  return { ...(called.length && { called }), ...(lists.length && { beside: lists.map(({ beside }) => beside), row: lists.map(({ row }) => row) }), evidence: all, rowHints: partial ? [] : keys.filter((key) => !denied.has(key) && (key.place === null || proven.has(key))).map(({ id }) => id), rival, literal, sentence: literal && isInSentence(node.data, shown), cut: cut || partial, origin, held: instead(), single: fiber !== null && all.length > 0 && (!all.some(isListed) || all.some(hasLeft)) };
}

const writtenOf = new WeakMap<Search, Written>();
/** What the page writes, for all texts of one press. */
function writtenIn(search: Search, locales: string[]): Written {
  let written = writtenOf.get(search);
  if (!written) writtenOf.set(search, written = new Written(locales));
  return written;
}

const LABEL = 40;

/** What the page and its code call this value. */
function namesOf(node: Text, shown: string): string[] {
  const { id, classList } = node.parentElement!;
  return [labelFor(node, shown), id, ...Array.from(classList)].filter((name): name is string => !!name && name.length <= LABEL).slice(0, HELD);
}

/** What a person would read out as a name: no lone numbers, no colon at the end. */
function words(text: string | null | undefined, most = LABEL): string | null {
  const clean = (text ?? '').replace(/\s+/g, ' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N})?!.%]+$/gu, '');
  if (!/\p{L}/u.test(clean)) return null;
  return clean.length > most ? Array.from(clean).slice(0, most).join('').trim() : clean;
}

/** Everything in this element that can be a name in the data, also with the signs around it. */
function namesIn(element: Element): Set<string> {
  const names = new Set<string>(), walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.textContent!, name = words(text, LONG);
    if (name !== null) names.add(name).add(text.trim());
  }
  return names;
}

const ROW = 'li, tr, [role="listitem"], [role="row"]';

/** The outermost React key between this node and an element around it. */
function keyBelow(node: Node, around: Element): string | null {
  const end = fiberOf(around);
  let key: string | null = null;
  for (let at = fiberOf(node); at && at !== end && at !== end?.alternate; at = at.return) key = at.key ?? key;
  return key;
}

/** Whether the other text stands in another row of a list that this one is in too. */
function isInOtherRow(node: Text, other: Node): boolean {
  let row = other, own: Node = node;
  while (!row.parentNode!.contains(node)) row = row.parentNode!;
  const around = row.parentNode as Element;
  while (own.parentNode !== around) own = own.parentNode!;
  if (row.nodeName === 'DT' && own.nodeName === 'DD') return false;
  if (own.nodeName === row.nodeName && own instanceof Element && own.matches(ROW)) return true;
  const mine = keyBelow(node, around), its = keyBelow(other, around);
  return mine !== null && its !== null && mine !== its;
}

/** The nearest words before or after this text in a container. */
function wordsNear(node: Text, container: Element, step: 'previousNode' | 'nextNode'): string | null {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  walker.currentNode = node;
  for (let at = walker[step](); at; at = walker[step]()) {
    const found = at.parentElement?.closest('script, style') ? null : words(at.textContent);
    if (found && !isInOtherRow(node, at)) return found;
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

/** What stands next to this text on the page: its label. `shown`: the part of it that is asked for. */
export function labelFor(node: Text, shown = node.data): string | null {
  let box = node.parentElement;
  if (!box) return null;
  for (;;) {                                                 // the elements around this text that hold nothing else
    const beside = (box as HTMLOutputElement).labels?.[0];
    const given = words(box.getAttribute('aria-label')) ?? (beside?.contains(node) ? null : words(beside?.textContent));
    if (given) return given;
    if (box.parentElement?.textContent?.trim() !== node.data.trim()) break;
    box = box.parentElement;
  }
  const label = box.closest('label'), cell = box.closest('td');
  const named = label ? wordsNear(node, label, 'previousNode') ?? wordsNear(node, label, 'nextNode') : cell && tableHeading(cell);
  if (named) return named;
  const parts = node.data.split(/[:：=]/);                   // "Coins: 20" is one text
  const own = parts.length === 2 && !/\d/.test(parts[0]!) ? words(parts[0]) : null;
  if (own) return own;
  const most = isInSentence(node.data, shown.trim()) ? 1 : 4;  // what stands before a sentence names something else
  for (let around: Element | null = box, up = 0; around && up < most; around = around.parentElement, up++) {
    const before = wordsNear(node, around, 'previousNode');
    if (before || wordsNear(node, around, 'nextNode')) return before;
  }
  return null;
}
