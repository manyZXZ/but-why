import { lastName, stepsOf } from '../shared/docs.js';
import type { Cell, CellRead, RowKey, Scalar, Site, TableName } from '../shared/protocol.js';
import { isShortened, type Evidence, type Shown } from '../shared/value.js';
import { rowId, RowNames, tableId } from './row-names.js';
import type { History, KnownRow } from './store.js';

export type Source =
  /** confirmed: the text shows this cell, says a React object that counts and is not `loose`. A JSON answer says only that the page once received the value. */
  | { kind: 'strong' | 'weak' | 'cache'; read: CellRead; confirmed: boolean;
      inRow?: true }                                                            // the words beside the text name the row of this cell and no other
  | { kind: 'candidates'; reads: CellRead[] }                                   // at most 8
  /** place: a key or a position that has this number. It may be computed, but nobody can say that it is no value of the database. Not if the answer calls it a count. */
  | { kind: 'computed'; requestId: string; key: string; place?: CellRead }
  | { kind: 'missing'; place?: CellRead };
/** Pass the whole history: without `reads` a value that was fetched again looks current, and child requests are told apart less exactly. */
export type Known = Pick<History, 'request' | 'rowsWithKey'> & Partial<Pick<History, 'reads'>>;

const MOST_CANDIDATES = 8, OUTER = 'outer';
const OWN_ID = /^_?id$/;
const LONG_ID = 12;                                          // from here on the same text is hardly the id of two things
/** Columns that tell the row, or its place among the others. */
const KEY = /^(?:id|uuid)$|(?:_id|Id|ID)$/, PLACE = /^(?:order|position|index|sort_?order)$/i;

/** An object on the page that carries the value. Names are kept in their `plain` form. */
interface Holder extends Evidence { name: string; fields: Map<string, Scalar>; id: string | null;
  counts: boolean }                                          // false: it only repeats what a component was handed
/** What one query calls the column and the parts of its key, the name in the code first. */
interface Names { read: CellRead; column: string[]; key: KeyPart[] | null }
interface KeyPart { names: string[]; value: string; onScreen: boolean;           // onScreen: the cell is this part of the key itself
  within?: Level[] }                                         // of a document or an element in it: what lies between it and the field, from the inside out
/** An object on the way from a field out to its document. key: the field of the next one that leads to it. */
interface Level { key: string; id: string | null }
/** A cell whose value fits the text. */
interface Fit { cell: Cell; reads: CellRead[]; names: Names[]; proofs: Holder[] }   // proofs: the objects that confirm it

/** The cell this text most likely came from. `fed` and `older`: the result of `History.find`. `incomplete`: the history lacks something that the page read. */
export function findSource(shown: Shown, fed: CellRead[], older: CellRead[], pageRequests: string[], known: Known, incomplete = false): Source {
  return new Match(shown, pageRequests, known).source(fed, older, incomplete);
}

class Match {
  private readonly holders: Holder[];
  private around: Set<string> | null = null;                     // the names of the value in the objects around the text
  private ownReads: CellRead[] | null = null;
  private ownNamed: Map<string, Set<string>> | null = null;
  private readonly rows = once((keyValue: string): KnownRow[] => this.known.rowsWithKey(keyValue));
  private readonly byKey = once((names: string) => this.indexByKey(names.split('\0')));
  private readonly byId = once((id: string) => this.holders.filter((holder) => holder.id === id || holder.outer?.some((one) => String(one.id) === id)));
  private readonly owner = once((holder: Holder) => this.tableOf(holder));
  private readonly queried = once((requestId: string) => !!this.known.request(requestId)?.queries.length);
  private readonly family = once((requestId: string) => new Set(this.known.reads?.([requestId]).map((read) => read.requestId)));

  constructor(private readonly shown: Shown, private readonly pageRequests: string[], private readonly known: Known) {
    this.holders = shown.evidence.map((evidence) => {
      const name = plain(evidence.key);
      const fields = new Map(Object.entries(evidence.siblings).map(([field, value]) => [plain(field), value]));
      fields.delete(name);
      const own = evidence.key === '_id' ? undefined : evidence.siblings._id;      // MongoDB: beside it there can be an `id` of another kind
      if (own !== undefined) fields.set('_id', own);
      const id = own ?? (name === 'id' ? shown.text.trim() : fields.get('id') ?? null);
      return { ...evidence, name, fields, id: id === null ? null : String(id), counts: !evidence.passed };
    });
  }

  /** All that the page read. Empty also if the caller cannot tell. */
  private get reads(): CellRead[] {
    return this.ownReads ??= this.known.reads?.(this.pageRequests) ?? [];
  }

  /** The rows that the text stands in, by table, if the words beside it name them. */
  private get named(): Map<string, Set<string>> {
    return this.ownNamed ??= this.shown.beside?.length ? namesOfPage(this.pageRequests, () => this.reads).rowsIn(this.shown.beside, this.shown.row) : new Map();
  }

  /** Without the cells of the other rows in such a table. */
  private inRow(fits: Fit[]): Fit[] {
    return fits.filter(({ cell }) => !cell.key || this.named.get(tableId(cell))?.has(rowId(cell)) !== false);
  }

  source(fed: CellRead[], older: CellRead[], incomplete: boolean): Source {
    const cells = this.inRow(this.fits(fed, true));
    let before: Fit[] | undefined;
    // "Payment due within 30 days": if nothing on this page has the number, an earlier page that had one like it says nothing.
    const isPlainText = this.shown.sentence && !this.holders.length;
    const earlier = () => before ??= isPlainText ? [] : this.inRow(this.fits(older, false));
    // Props like { id: order.id, coins } may carry the key of something else. An object further up that confirms a cell knows better.
    const props = this.holders.filter((h) => h.asProp);
    if (props.length && [...cells, ...earlier()].some(({ proofs }) => proofs.some((h) => isShown(h) && !h.asProp))) for (const holder of props) holder.counts = false;

    const counts = this.withoutColumn(), counted = counts.length > 0 && this.isCounted(counts, [...cells, ...earlier()]);
    if (!counted) {
      const confirmed = this.confirmed(cells);
      if (confirmed) return 'read' in confirmed && this.isNamedRow(confirmed.read.cell) ? { ...confirmed, inRow: true } : confirmed;
      const { picked } = this.choose(earlier());
      if (picked && this.isOffered(picked)) return { kind: 'cache', read: this.best(picked), confirmed: picked.proofs.some(isShown) };
    }
    const found = counted ? this.computed(namesIn(counts)) ?? { kind: 'missing' } : this.unconfirmed(cells) ?? this.notRead(earlier());
    const place = found.kind === 'missing' || (found.kind === 'computed' && !tellsCount(found.key)) ? this.place([...cells, ...earlier()]) : undefined;
    // What is not here may hold the value too.
    const truncated = found.kind !== 'missing' && (incomplete || this.pageRequests.some((id) => this.known.request(id)?.truncated));
    const source: Source = truncated ? { kind: 'missing' } : found;
    if ('read' in source && this.isNamedRow(source.read.cell)) return { ...source, inRow: true };
    return place ? { ...source, place } as Source : source;
  }

  /** The words beside the text name this row and no other. */
  private isNamedRow(cell: Cell): boolean {
    const rows = this.named.get(tableId(cell));
    return cell.key !== null && rows?.size === 1 && rows.has(rowId(cell));
  }

  /** Every cell once, with all its reads. `fed`: the page's own requests made them. */
  private fits(reads: CellRead[], fed: boolean): Fit[] {
    const fits: Fit[] = [], byKeyValues = new Map<string, Fit[]>();
    const keyed = reads.some(({ cell }) => !cell.key) ? new Set(reads.filter(({ cell }) => cell.key).map(callOf)) : null;
    for (const read of reads) {
      const { cell } = read, values = keyValues(cell);
      if (!cell.key && read.site && keyed!.has(callOf(read))) continue;
      let fit = byKeyValues.get(values)?.find((other) => isSameCell(other.cell, cell));
      if (!fit) {
        fits.push(fit = { cell, reads: [], names: [], proofs: [] });
        push(byKeyValues, values, fit);
      }
      fit.reads.push(read);
      if (!fit.names.some((names) => sameNames(names.read, read))) fit.names.push(...(cell.dialect ? namesInDocument(read) : [namesOf(read)]));
    }
    for (const fit of fits) {
      fit.proofs = this.carrying(fit).filter((holder) => this.confirms(holder, fit)
        && (holder.from === 'react' || (fed && fit.reads.some((read) => this.madeFor(holder.requestId, read)))));
    }
    return fits;
  }

  /** The objects with the key of this cell. Looked up: a long list has the same value in every row, and an X-ray asks for hundreds of texts. */
  private carrying({ names }: Fit): Holder[] {
    const found = new Set<Holder>();
    for (const { key } of names) {
      const part = key?.find(({ onScreen }) => !onScreen);
      for (const holder of part?.within ? this.byId(part.value) : part ? this.byKey(part.names.join('\0')).get(part.value) ?? [] : key ? this.holders : []) found.add(holder);
    }
    return [...found];
  }

  private indexByKey(names: string[]): Map<string, Holder[]> {
    const index = new Map<string, Holder[]>();
    for (const holder of this.holders) {
      const own = carried(holder, { names, value: '', onScreen: false });
      if (own) push(index, own.value, holder);
    }
    return index;
  }

  /** The object has the value under the name of the column and the whole key of the row under its own names. */
  private confirms(holder: Holder, { cell, names }: Fit): boolean {
    return names.some((name) => isAbout(holder, name) && this.isRow(holder, cell, name));
  }

  private isRow(holder: Holder, cell: Cell, { key }: Names): boolean {
    return hasKey(holder, key) && !(key!.length === 1 && OWN_ID.test(carried(holder, key![0]!)!.name) && this.isForeign(holder, cell));
  }

  /** The objects around the text that have the value under a name of no column: `_count.comments`, `total`. */
  private withoutColumn(): Holder[] {
    const holders = this.holders.filter((h) => isShown(h) && !h.asProp
      && !(h.id !== null && this.rows(h.id).some(({ values }) => Object.keys(values).some((field) => plain(field) === h.name))));
    const names = namesIn(this.reads.length ? holders : []);
    for (const { codeName, cell } of names.size ? this.reads : []) {
      names.delete(plain(codeName));
      names.delete(plain(cell.column));
      if (!names.size) break;
    }
    return holders.filter(({ name }) => names.has(name));
  }

  /**
   * The number is what these objects say, and all the cells only have the same one. Not if another object proves a cell, or if one of these is the very row
   * of a cell: then its field has another name than the column. A text is no count.
   */
  private isCounted(counts: Holder[], fits: Fit[]): boolean {
    return fits.length > 0 && !fits.some((fit) => {
      const { cell, names, proofs, reads } = fit;
      if (!isNumber(reads[0]!)) return true;
      if (!isPlace(fit)) return proofs.some((h) => h.counts && h.row !== 'loose') || counts.some((h) => names.some((name) => this.isRow(h, cell, name)));
      return proofs.some((h) => isShown(h) && counts.every((other) => h.distance < other.distance || (h.distance === other.distance && h.row === 'bound' && other.row !== 'bound')));
    });
  }

  /** A young database has a row for every small number, and so a key or a position for every count. They are offered only if an object around the text names them. */
  private isOffered(fit: Fit): boolean {
    if (!isPlace(fit)) return true;
    this.around ??= namesIn(this.shown.origin === 'server' ? this.certain() : this.holders.filter(isShown));
    return isNamed(fit, this.around);
  }

  /** How far from the text the nearest object is that has the number as this key or position: { id: 40 }, and for a row of `orders` { orderId: 40 } and { order: 40 } too. */
  private provenAt(fit: Fit): number {
    const called = isOwnKey(fit.cell) ? namesOfRow(fit.cell.table) : null;
    const proofs = called ? [...fit.proofs, ...this.holders.filter((h) => called.has(h.name) && (h.from === 'react' || fit.reads.some((read) => this.madeFor(h.requestId, read))))] : fit.proofs;
    return proofs.reduce((nearest, { distance }) => Math.min(nearest, distance), Infinity);
  }

  /** The key or position with this number that is proven nearest to the text, first by its own row. Else the key of a row before one that points to another row. */
  private place(fits: Fit[]): CellRead | undefined {
    if (/[\p{L}\p{Sc}%٪]|[.,]\d{1,2}$/u.test(this.shown.text.trim())) return undefined;         // nobody writes an id as $20, 20.00, 57.3K or "2 h ago"
    const certain = this.certain(), places = this.current(fits.filter(isPlace))
      .map((fit) => {
        const at = this.provenAt(fit), isExact = fit.proofs.some(({ distance }) => distance === at);
        return { fit, at, rank: (isExact ? 0 : 3) + (isOwnKey(fit.cell) ? 0 : PLACE.test(lastName(fit.cell.column)) ? 2 : 1) };
      }).sort((a, b) => (a.at === b.at ? a.rank - b.rank : a.at - b.at));
    const first = places.find(({ fit }) => !this.ruledOut(fit, certain));
    return first && this.best(first.fit);
  }

  /** Counted evidence whose row is known. */
  private certain(): Holder[] {
    return this.holders.filter((holder) => holder.counts && holder.row !== 'loose');
  }

  /** One of these objects has the same names but the key of another row: the value is not from this cell. */
  private ruledOut(fit: Fit, certain: Holder[]): boolean {
    const { cell, names } = fit;
    return (cell.dialect !== undefined && certain.some((holder) => this.isOfAnotherDocument(fit, holder))) || certain.some((holder) => !names.some((name) => isAbout(holder, name))
      && names.some(({ column, key }) => column.includes(holder.name) && key?.some((part) => {
        const own = carried(holder, part);
        if (!own || own.value === part.value) return false;
        if (isDate(own.value) && isDate(part.value)) return false;                // the database and the page write the same day differently
        if (OWN_ID.test(own.name) && this.isForeign(holder, cell)) return false;
        const rows = this.rows(own.value);
        // The `_id` of `settings` in a guild is not that of another guild.
        if (part.within?.length && own.name !== OUTER) return rows.some(({ table }) => sameTable(table, cell));
        return !rows.length || rows.some(({ table }) => sameTable(table, cell));  // else it is the key of something the object was merged with
      })));
  }

  /** `{ guildId, coins }`, and the document that was read has no such `guildId`. A document may lack a field, and the page then has its default from the code. */
  private isOfAnotherDocument({ cell, names }: Fit, { name, siblings }: Holder): boolean {
    if (!names.some(({ column }) => column.includes(name))) return false;
    const ids = Object.entries(siblings).filter(([field, value]) => KEY.test(field) && !/^(?:id|uuid)$/.test(field) && !OWN_ID.test(field) && value !== null);
    return ids.some(([field, value]) => {
      const known = this.reads.filter((read) => plain(read.codeName) === plain(field) && read.value !== null && sameTable(read.cell, cell) && sameKey(read.cell.key, cell.key));
      return known.length > 0 && !known.some((read) => String(read.value) === String(value));
    });
  }

  /** The `id` of the object is known to be the key of a row in another table. */
  private isForeign(holder: Holder, cell: Cell): boolean {
    const table = this.owner(holder);
    return table !== null && !sameTable(table, cell);
  }

  /** Several tables have a row with this `id`: the object is from the one whose row agrees with most of its other fields. */
  private tableOf({ id, name, fields }: Holder): TableName | null {
    let rows = id === null ? [] : this.rows(id).filter(({ key }) => Object.keys(key).length === 1);
    // { id: 2, product_id: 2 }: where the code calls the id of a product `product_id`, the `id` is that of something else.
    const same = new Set([...fields].filter(([field, value]) => field !== 'id' && field !== '_id' && String(value) === id).map(([field]) => field));
    if (rows.length > 1 && same.size) {
      const others = this.reads.filter(({ cell: { key }, keyNames }) => Object.entries(key ?? {}).some(([part, value]) => value === id && same.has(plain(keyNames[part] ?? part))));
      rows = rows.filter(({ table }) => !others.some(({ cell }) => sameTable(cell, table)));
    }
    if (rows.length < 2) return null;
    const agreeing = rows.map(({ values }) => Object.entries(values).filter(([field, value]) => {
      const own = plain(field);
      return own !== 'id' && own !== name && fields.has(own) && isSame(fields.get(own)!, value);
    }).length);
    const most = Math.max(...agreeing);
    return agreeing.indexOf(most) === agreeing.lastIndexOf(most) ? rows[agreeing.indexOf(most)]!.table : null;
  }

  /** The cells that the nearest evidence confirms. Picked: the only one tied to a React key above the text, else the only one. */
  private choose(fits: Fit[]): { near: number; confirmed: Fit[]; picked: Fit | null; bound: boolean } {
    let near = Infinity;
    for (const { proofs } of fits) for (const holder of proofs) if (holder.counts) near = Math.min(near, holder.distance);
    const confirmed = fits.filter(({ proofs }) => proofs.some((h) => h.counts && h.distance === near));
    const bound = confirmed.filter(({ proofs }) => proofs.some((h) => h.counts && h.distance === near && h.row === 'bound'));
    const picked = bound.length === 1 ? bound[0]! : confirmed.length === 1 ? confirmed[0]! : null;
    return { near, confirmed: bound.length > 1 ? bound : confirmed, picked, bound: bound.length === 1 };
  }

  private confirmed(cells: Fit[]): Source | null {
    const { near, confirmed, picked, bound } = this.choose(cells);
    if (!confirmed.length || (picked && !this.isOffered(picked))) return null;
    if (!picked) {
      const hinted = this.hinted(confirmed);
      return hinted ? { kind: 'weak', read: this.best(hinted), confirmed: hinted.proofs.some(isShown) } : this.candidates(confirmed, cells);
    }
    const others = cells.filter((fit) => fit !== picked);
    const nearest = this.holders.filter((h) => h.counts && h.distance === near), names = namesIn(nearest);
    // Another answer has the value too, and the page may hold no more than the number: { balance: 777 } beside a product for 777.
    const answers = new Set(bound ? [] : nearest.filter((h) => h.from === 'json' && !picked.proofs.includes(h)).map(({ requestId }) => requestId));
    const rivals = others.filter((fit) => (!bound && fit.proofs.some((h) => h.passed))
      || (fit.cell.key === null && !sameTable(fit.cell, picked.cell) && isNamed(fit, names))
      || (answers.size > 0 && this.isOffered(fit) && fit.reads.some((read) => [...answers].some((requestId) => this.madeFor(requestId, read)))));
    if (rivals.length) return this.candidates([picked, ...rivals], cells);
    // Another object in the same component, or any nearer to the text, holds the value too.
    const second = this.isOfAnother(picked, near)
      || this.holders.some((h) => h.counts && h.from === 'react' && !picked.proofs.includes(h) && (h.distance < near || (h.distance === near && h.row !== 'loose')));
    if (second && others.length && !this.hinted([picked])) return this.candidates([picked, ...others], cells);

    const read = this.best(picked), sure = picked.proofs.some(isShown), { rival, cut, literal, origin } = this.shown;
    const loose = !picked.proofs.some((h) => h.counts && h.distance === near && h.row !== 'loose');
    // 57.3K fits a hundred numbers: an object around the text has to have the full one.
    const elsewhere = this.named.size > 0 && !this.named.has(tableId(picked.cell));              // the text stands in a row of another table
    // Without React nobody can tell a level of 2 from the 2 things in a cart that only the page counts, unless the page says that it is the level.
    const digit = !sure && origin === 'server' && this.shown.text.match(/\p{Nd}/gu)?.length === 1 && typeof read.value === 'number'
      && !isNamed(picked, new Set(this.shown.called?.map((name) => plain(name.replace(/[\s-]+/g, '_')))));
    const doubt = second || answers.size > 0 || elsewhere || digit || loose || rival || cut || (origin === null && !sure) || (literal && typeof read.value === 'number') || (!sure && isShortened(this.shown.text, this.shown.locales));
    return { kind: doubt ? 'weak' : 'strong', read, confirmed: sure };
  }

  /**
   * The component of the text got the value alone, and the `id` beside it or the key of the component is no known row:
   * <Pack key="small" title="Small pack" price={20} /> on a page that also holds a user with 20 coins. Under the name of the column only the `id` counts,
   * and one with the name of the column says which field it is: <Input id="coins" value={user.coins} />. But <Reward id="coins" amount={20} /> is a thing of its own.
   */
  private isOfAnother(picked: Fit, near: number): boolean {
    const isColumn = (name: string): boolean => isNamed(picked, new Set([name]));
    const elements = picked.cell.dialect ? stepsOf(picked.cell.column).map((step) => (typeof step === 'object' && 'id' in step ? step.id : null)) : [];
    const isOther = (id: string | null, mayBeField = true): boolean => !!id && !elements.includes(id) && !this.rows(id).length && !(mayBeField && isColumn(plain(id)));
    return this.holders.some(({ asProp, distance, name, id, itemKey }) => asProp && distance < near
      && (isColumn(name) ? name !== 'id' && isOther(id) : isOther(id, name === 'value') || isOther(itemKey)));
  }

  /** No evidence confirms a cell the page read: what is left after everything that speaks against one. */
  private unconfirmed(cells: Fit[]): Source | null {
    const certain = this.certain(), names = namesIn(certain);
    let left = this.current(cells.filter((fit) => !this.ruledOut(fit, certain)));
    const named = left.filter((fit) => isNamed(fit, names));
    if (named.length) left = named;
    // If an object did confirm something here, it was a key that is not offered. That does not make another cell the right one.
    const only = this.choose(cells).confirmed.length ? null : left.length === 1 ? left[0]! : this.hinted(left);
    return only && this.isOffered(only) ? { kind: 'weak', read: this.best(only), confirmed: false } : this.candidates(left, cells);
  }

  /** Without the reads that no longer explain the text: the same line of code read the cell again later and got another value. Unless an object still holds theirs. */
  private current(fits: Fit[]): Fit[] {
    const fitting = new Map<string, Set<string | null>>();                        // the values that fit the text, by column
    for (const { cell, reads } of fits) for (const { stored } of reads) fitting.set(cell.column, (fitting.get(cell.column) ?? new Set()).add(stored));
    const others = new Map<string, CellRead[]>();
    for (const read of fits.length ? this.reads : []) {
      if (fitting.get(read.cell.column)?.has(read.stored) === false) push(others, keyValues(read.cell), read);
    }
    return fits.map((fit) => {
      if (!fit.cell.key || fit.proofs.some((h) => h.from === 'react')) return fit;
      const again = (others.get(keyValues(fit.cell)) ?? []).filter(({ cell }) => isSameCell(cell, fit.cell));
      return { ...fit, reads: fit.reads.filter((read) => !again.some((later) => later.at > read.at && isSameLine(later.site, read.site))) };
    }).filter(({ reads }) => reads.length);
  }

  /** The page read no such cell: an earlier request did, or the server computed the value. */
  private notRead(before: Fit[]): Source {
    const certain = this.certain(), counted = this.holders.filter((h) => h.counts), names = namesIn(counted);
    const left = before.filter((fit) => !this.ruledOut(fit, certain));
    const named = left.filter((fit) => isNamed(fit, names));
    if (named.length === 1 && this.isOffered(named[0]!)) return { kind: 'cache', read: this.best(named[0]!), confirmed: false };
    const computed = this.computed(namesIn(counted.filter((h) => h.from === 'react')));
    if (computed) return computed;
    if (left.length === 1 && this.isOffered(left[0]!)) return { kind: 'cache', read: this.best(left[0]!), confirmed: false };
    return this.candidates(left, before) ?? { kind: 'missing' };
  }

  /** An answer that came with a query has the value, best under one of these names. */
  private computed(names: Set<string>): Source | null {
    const answers = this.holders.filter((h) => h.from === 'json' && h.requestId !== null && this.queried(h.requestId));
    const answer = answers.find((h) => names.has(h.name)) ?? answers[0];
    return answer ? { kind: 'computed', requestId: answer.requestId!, key: answer.key } : null;
  }

  /** The one cell a React key above the text points to. The key has to be a row of a single table: order 2 is not user 2. */
  private hinted(fits: Fit[]): Fit | null {
    const hits = fits.filter(({ cell }) => {
      const [value, ...more] = Object.values(cell.key ?? {});
      if (value === undefined || more.length) return false;
      const element = cell.dialect ? levelsOf(cell).find(({ id }) => id !== null)!.id! : value;
      if (element !== value) return element.length >= LONG_ID && this.shown.rowHints.includes(element);
      if (!this.shown.rowHints.includes(value)) return false;
      const rows = this.rows(value);
      return rows.length > 0 && rows.every(({ table }) => sameTable(table, cell));
    });
    return hits.length === 1 && this.isOffered(hits[0]!) ? hits[0]! : null;
  }

  /** The read that brought the value to the screen: by a request that answered with it, else the newest GET, else the newest. */
  private best({ reads }: Fit): CellRead {
    const newest = [...reads].sort((a, b) => b.at - a.at);
    const answers = [...new Set(this.holders.filter((h) => h.from === 'json').map((h) => h.requestId))];
    return newest.find((read) => answers.some((requestId) => this.madeFor(requestId, read)))
      ?? newest.find((read) => !read.fromWrite && read.requestId !== null && this.known.request(read.requestId)?.method === 'GET') ?? newest[0]!;
  }

  /**
   * What is offered of these, and beside it the key of a row in `cells` if something on the page proves it: a list with only the wrong cell is worse than none.
   * It may be a single one, and is no claim then either.
   */
  private candidates(fits: Fit[], cells: Fit[]): Source | null {
    const offered = fits.filter((fit) => this.isOffered(fit));
    if (!offered.length) return null;
    // After React left rows out, another partial list can hide the right choice again.
    if (this.shown.cut && this.shown.origin === 'server' && !this.holders.length && offered.length > MOST_CANDIDATES) return { kind: 'missing' };
    const proven = cells.filter((fit) => isOwnKey(fit.cell) && !this.isOffered(fit) && this.provenAt(fit) < Infinity).slice(0, MOST_CANDIDATES / 2);
    return { kind: 'candidates', reads: [...offered.slice(0, MOST_CANDIDATES - proven.length), ...proven].map((fit) => this.best(fit)) };
  }

  /** This request of the page, or a child of it, made the read. */
  private madeFor(requestId: string | null, read: CellRead): boolean {
    if (requestId === null || read.requestId === null) return false;
    if (read.requestId === requestId) return true;
    return this.known.reads ? this.family(requestId).has(read.requestId) : !this.pageRequests.includes(read.requestId);
  }
}

const pages = new WeakMap<string[], RowNames>();
/** Kept for the questions about one page: an X-ray asks hundreds. */
function namesOfPage(requests: string[], reads: () => CellRead[]): RowNames {
  let names = pages.get(requests);
  if (!names) pages.set(requests, names = new RowNames(reads()));
  return names;
}

const plainNames = new Map<string, string>();
/** created_at and createdAt are the same name. Kept, because every object of a list has the same few names. */
function plain(name: string): string {
  let known = plainNames.get(name);
  if (known === undefined) {
    if (plainNames.size >= 10_000) plainNames.clear();
    plainNames.set(name, known = name.replaceAll('_', '').toLowerCase());
  }
  return known;
}

/** An object in a component around the text, and it is the one that belongs to the text. */
function isShown({ from, counts, row }: Holder): boolean {
  return from === 'react' && counts && row !== 'loose';
}

function namesOf(read: CellRead): Names {
  const { cell: { key, column }, codeName, keyNames } = read;
  return { read, column: [plain(codeName), plain(column)],
    key: key && Object.entries(key).map(([part, value]) => ({ names: [plain(keyNames[part] ?? part), plain(part)], value, onScreen: part === column })) };
}

/** The objects around a field of a document, from the inside out. The last one is the document. */
function levelsOf({ key, column }: Cell): Level[] {
  const steps = stepsOf(column), levels: Level[] = [];
  while (typeof steps.pop() === 'object');
  let id: string | null = null;
  for (const step of steps.reverse()) {
    if (typeof step === 'string') {
      levels.push({ key: plain(step), id });
      id = null;
    } else if ('id' in step) id ??= step.id;
  }
  return [...levels, { key: '', id: key?._id ?? null }];
}

/** A field can be told by the element of a list that it is in, or, where the page does not know the `_id` of that, by its document. */
function namesInDocument(read: CellRead): Names[] {
  const { cell, codeName } = read, levels = levelsOf(cell), column = [plain(codeName)];
  if (!cell.key) return [{ read, column, key: null }];
  return levels.flatMap(({ id }, at) => (id === null ? [] : [{ read, column, key: [{ names: ['_id', 'id'], value: id, onScreen: at === 0 && codeName === '_id', within: levels.slice(0, at) }] }]));
}

function sameNames(a: CellRead, b: CellRead): boolean {
  return a.codeName === b.codeName && Object.keys(a.cell.key ?? {}).every((part) => a.keyNames[part] === b.keyNames[part]);
}

function namesIn(holders: Holder[]): Set<string> {
  return new Set(holders.map(({ name }) => name));
}

/** One of these is the name of the column. */
function isNamed(fit: Fit, names: Set<string>): boolean {
  return fit.names.some(({ column }) => column.some((name) => names.has(name)));
}

function isAbout(holder: Holder, { column, key }: Names): boolean {
  return column.includes(holder.name) && hasKey(holder, key);
}

function hasKey(holder: Holder, key: KeyPart[] | null): boolean {
  return key !== null && key.every((part) => carried(holder, part)?.value === part.value);
}

function isNumber({ stored }: CellRead): boolean {
  return stored !== null && /^-?\d+(?:\.\d+)?$/.test(stored);
}

/** A key, a foreign key or a position, and a whole number: no count looks like `cm3x9`. */
function isPlace({ cell: { key, column }, names, reads }: Fit): boolean {
  return /^\d+$/.test(reads[0]!.stored ?? '')
    && ((key !== null && column in key) || [column, ...names.map(({ read }) => read.codeName)].some(tellsPlace));
}

/** The cell is the key of its row. */
function isOwnKey({ key, column }: Cell): boolean {
  return key !== null && column in key && Object.keys(key).length === 1;
}

/** What code calls the id of a row in this table: orderId, order_id or order for `orders`. */
function namesOfRow(table: string): Set<string> {
  const name = plain(table), single = [name, name.replace(/s$/, ''), name.replace(/es$/, ''), name.replace(/ies$/, 'y')];
  return new Set(single.flatMap((one) => [one, `${one}id`]));
}

/** count, orderCount and total_sum, but not discount. */
function tellsCount(name: string): boolean {
  return /(?:^|_)(?:count|total|sum|length|avg)$/i.test(name) || /[a-z\d](?:Count|Total|Sum|Length|Avg)$/.test(name);
}

function tellsPlace(name: string): boolean {
  return KEY.test(name) || PLACE.test(name);
}

/** What the object has for this part of the key, under the name the code gave it, else under the column's own. */
function carried({ name: shown, fields, id, outer = [] }: Holder, { names, value, onScreen, within }: KeyPart): { name: string; value: string } | undefined {
  if (within?.length) {
    const isInside = within.every(({ key }, at) => outer[at] !== undefined && plain(outer[at].key) === key), around = outer[within.length - 1];
    // An element with an `_id` of its own is told by that alone.
    const isToldInside = within.some((level, at) => level.id !== null && (at === 0 ? id : outer[at - 1]?.id ?? null) !== null);
    if (isToldInside) return undefined;
    if (isInside && around!.id !== null) return { name: OUTER, value: String(around!.id) };
    // { id, prefix } made from a guild and its settings. An element of a list is no part of such an object.
    return within.some((level) => level.id !== null) || id === null ? undefined : { name: 'id', value: id };
  }
  const name = names.find((own) => fields.has(own) || (onScreen && own === shown));
  return name === undefined ? undefined : { name, value: fields.has(name) ? String(fields.get(name)) : value };
}

/** One value of one call. A query that names a table twice cannot tell its rows, but Drizzle's result of the same call can. */
function callOf({ requestId, site, stored, cell: { db, schema, table, column } }: CellRead): string {
  return JSON.stringify([requestId, site?.file, site?.line, db, schema, table, column, stored]);
}

function isSameLine(a: Site | null, b: Site | null): boolean {
  return a !== null && b !== null && a.line === b.line && a.file === b.file;
}

function keyValues({ key }: Cell): string {
  return Object.values(key ?? {}).sort().join('\0');
}

function isSameCell(a: Cell, b: Cell): boolean {
  return a.column === b.column && sameTable(a, b) && sameKey(a.key, b.key);
}

function sameTable(a: TableName, b: TableName): boolean {
  return a.table === b.table && a.schema === b.schema && a.db === b.db;
}

function sameKey(a: RowKey | null, b: RowKey | null): boolean {
  if (!a || !b) return a === b;
  const parts = Object.keys(a);
  return parts.length === Object.keys(b).length && parts.every((part) => a[part] === b[part]);
}

function isDate(value: Scalar): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\d/.test(value);
}

/** Dates: the same moment, whatever the offset they are written with. */
function isSame(a: Scalar, b: Scalar): boolean {
  return String(a) === String(b) || (isDate(a) && isDate(b) && Date.parse(a) === Date.parse(b));
}

function push<K, V>(lists: Map<K, V[]>, key: K, value: V): void {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
}

function once<K, V>(make: (key: K) => V): (key: K) => V {
  const made = new Map<K, V>();
  return (key) => {
    if (!made.has(key)) made.set(key, make(key));
    return made.get(key)!;
  };
}
