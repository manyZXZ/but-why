import type { Cell, CellRead, RowKey, Scalar, Site, TableName } from '../shared/protocol.js';
import { isShortened, type Evidence, type Shown } from '../shared/value.js';
import type { History, KnownRow } from './store.js';

export type Source =
  /** confirmed: the text shows this cell, says a React object that counts and is not `loose`. A JSON answer says only that the page once received the value. */
  | { kind: 'strong' | 'weak' | 'cache'; read: CellRead; confirmed: boolean }
  | { kind: 'candidates'; reads: CellRead[] }                                   // at most 8
  | { kind: 'computed'; requestId: string; key: string }
  | { kind: 'missing' };
/** Pass the whole history: without `reads` a value that was fetched again looks current, and child requests are told apart less exactly. */
export type Known = Pick<History, 'request' | 'rowsWithKey'> & Partial<Pick<History, 'reads'>>;

const MOST_CANDIDATES = 8;

/** An object on the page that carries the value. Names are kept in their `plain` form. */
interface Holder extends Evidence { name: string; fields: Map<string, Scalar>; id: string | null;
  counts: boolean }                                          // false: it only repeats what a component was handed
/** What one query calls the column and the parts of its key, the name in the code first. */
interface Names { read: CellRead; column: string[]; key: KeyPart[] | null }
interface KeyPart { names: string[]; value: string; onScreen: boolean }          // onScreen: the cell is this part of the key itself
/** A cell whose value fits the text. */
interface Fit { cell: Cell; reads: CellRead[]; names: Names[]; proofs: Holder[] }   // proofs: the objects that confirm it

/** The cell this text most likely came from. `fed` and `older`: the result of `History.find`. `incomplete`: the history lacks something that the page read. */
export function findSource(shown: Shown, fed: CellRead[], older: CellRead[], pageRequests: string[], known: Known, incomplete = false): Source {
  return new Match(shown, pageRequests, known).source(fed, older, incomplete);
}

class Match {
  private readonly holders: Holder[];
  private readonly rows = once((keyValue: string): KnownRow[] => this.known.rowsWithKey(keyValue));
  private readonly byKey = once((names: string) => this.indexByKey(names.split('\0')));
  private readonly owner = once((holder: Holder) => this.tableOf(holder));
  private readonly family = once((requestId: string) => new Set(this.known.reads?.([requestId]).map((read) => read.requestId)));

  constructor(private readonly shown: Shown, private readonly pageRequests: string[], private readonly known: Known) {
    this.holders = shown.evidence.map((evidence) => {
      const name = plain(evidence.key);
      const fields = new Map(Object.entries(evidence.siblings).map(([field, value]) => [plain(field), value]));
      fields.delete(name);
      const id = name === 'id' ? shown.text.trim() : fields.get('id') ?? null;
      return { ...evidence, name, fields, id: id === null ? null : String(id), counts: !evidence.passed };
    });
  }

  source(fed: CellRead[], older: CellRead[], incomplete: boolean): Source {
    const cells = this.fits(fed, true);
    let before: Fit[] | undefined;
    const earlier = () => before ??= this.fits(older, false);
    // Props like { id: order.id, coins } may carry the key of something else. An object further up that confirms a cell knows better.
    const props = this.holders.filter((h) => h.asProp);
    if (props.length && [...cells, ...earlier()].some(({ proofs }) => proofs.some((h) => isShown(h) && !h.asProp))) for (const holder of props) holder.counts = false;

    const confirmed = this.confirmed(cells);
    if (confirmed) return confirmed;
    const { picked } = this.choose(earlier());
    if (picked) return { kind: 'cache', read: this.best(picked), confirmed: picked.proofs.some(isShown) };
    const found = this.unconfirmed(cells) ?? this.notRead(earlier());
    // What is not here may hold the value too.
    const truncated = found.kind !== 'missing' && (incomplete || this.pageRequests.some((id) => this.known.request(id)?.truncated));
    return truncated ? { kind: 'missing' } : found;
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
      if (!fit.names.some((names) => sameNames(names.read, read))) fit.names.push(namesOf(read));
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
      for (const holder of part ? this.byKey(part.names.join('\0')).get(part.value) ?? [] : key ? this.holders : []) found.add(holder);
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
    return names.some((name) => isAbout(holder, name)
      && !(name.key!.length === 1 && carried(holder, name.key![0]!)!.name === 'id' && this.isForeign(holder, cell)));
  }

  /** Counted evidence whose row is known. */
  private certain(): Holder[] {
    return this.holders.filter((holder) => holder.counts && holder.row !== 'loose');
  }

  /** One of these objects has the same names but the key of another row: the value is not from this cell. */
  private ruledOut({ cell, names }: Fit, certain: Holder[]): boolean {
    return certain.some((holder) => !names.some((name) => isAbout(holder, name))
      && names.some(({ column, key }) => column.includes(holder.name) && key?.some((part) => {
        const own = carried(holder, part);
        if (!own || own.value === part.value) return false;
        if (isDate(own.value) && isDate(part.value)) return false;                // the database and the page write the same day differently
        if (own.name === 'id' && this.isForeign(holder, cell)) return false;
        const rows = this.rows(own.value);
        return !rows.length || rows.some(({ table }) => sameTable(table, cell));  // else it is the key of something the object was merged with
      })));
  }

  /** The `id` of the object is known to be the key of a row in another table. */
  private isForeign(holder: Holder, cell: Cell): boolean {
    const table = this.owner(holder);
    return table !== null && !sameTable(table, cell);
  }

  /** Several tables have a row with this `id`: the object is from the one whose row agrees with most of its other fields. */
  private tableOf({ id, name, fields }: Holder): TableName | null {
    const rows = id === null ? [] : this.rows(id).filter(({ key }) => Object.keys(key).length === 1);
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
    return { near, confirmed, picked, bound: bound.length === 1 };
  }

  private confirmed(cells: Fit[]): Source | null {
    const { near, confirmed, picked, bound } = this.choose(cells);
    if (!confirmed.length) return null;
    if (!picked) {
      const hinted = this.hinted(confirmed);
      return hinted ? { kind: 'weak', read: this.best(hinted), confirmed: hinted.proofs.some(isShown) } : this.candidates(confirmed);
    }
    const others = cells.filter((fit) => fit !== picked);
    const nearest = this.holders.filter((h) => h.counts && h.distance === near), names = namesIn(nearest);
    const rivals = others.filter((fit) => (!bound && fit.proofs.some((h) => h.passed))
      || (fit.cell.key === null && !sameTable(fit.cell, picked.cell) && isNamed(fit, names)));
    if (rivals.length) return this.candidates([picked, ...rivals]);
    // Another object in the same component, or any nearer to the text, holds the value too.
    const second = this.isOfAnother(picked, near)
      || this.holders.some((h) => h.counts && h.from === 'react' && !picked.proofs.includes(h) && (h.distance < near || (h.distance === near && h.row !== 'loose')));
    if (second && others.length && !this.hinted([picked])) return this.candidates([picked, ...others]);

    const read = this.best(picked), sure = picked.proofs.some(isShown), { rival, cut, literal, origin } = this.shown;
    const loose = !picked.proofs.some((h) => h.counts && h.distance === near && h.row !== 'loose');
    // 57.3K fits a hundred numbers: an object around the text has to have the full one.
    const doubt = second || loose || rival || cut || (origin === null && !sure) || (literal && typeof read.value === 'number') || (!sure && isShortened(this.shown.text, this.shown.locales));
    return { kind: doubt ? 'weak' : 'strong', read, confirmed: sure };
  }

  /**
   * The component of the text got the value alone, and the `id` beside it or the key of the component is no known row:
   * <Pack key="small" title="Small pack" price={20} /> on a page that also holds a user with 20 coins. Under the name of the column only the `id` counts,
   * and one with the name of the column says which field it is: <Input id="coins" value={user.coins} />.
   */
  private isOfAnother(picked: Fit, near: number): boolean {
    const isColumn = (name: string): boolean => isNamed(picked, new Set([name]));
    const props = this.holders.filter((h) => h.asProp && h.distance < near);
    const ids = props.flatMap(({ name, id, itemKey }) => (isColumn(name) ? [name === 'id' ? null : id] : [id, itemKey]));
    return ids.some((id) => id && !this.rows(id).length && !isColumn(plain(id)));
  }

  /** No evidence confirms a cell the page read: what is left after everything that speaks against one. */
  private unconfirmed(cells: Fit[]): Source | null {
    const certain = this.certain(), names = namesIn(certain);
    let left = this.current(cells.filter((fit) => !this.ruledOut(fit, certain)));
    const named = left.filter((fit) => isNamed(fit, names));
    if (named.length) left = named;
    const only = left.length === 1 ? left[0]! : this.hinted(left);
    if (only) return { kind: 'weak', read: this.best(only), confirmed: false };
    return left.length ? this.candidates(left) : null;
  }

  /** Without the reads that no longer explain the text: the same line of code read the cell again later and got another value. Unless an object still holds theirs. */
  private current(fits: Fit[]): Fit[] {
    const fitting = new Map<string, Set<string | null>>();                        // the values that fit the text, by column
    for (const { cell, reads } of fits) for (const { stored } of reads) fitting.set(cell.column, (fitting.get(cell.column) ?? new Set()).add(stored));
    const others = new Map<string, CellRead[]>();
    for (const read of fits.length ? this.known.reads?.(this.pageRequests) ?? [] : []) {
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
    if (named.length === 1) return { kind: 'cache', read: this.best(named[0]!), confirmed: false };
    const onScreen = namesIn(counted.filter((h) => h.from === 'react'));
    const queried = once((requestId: string) => !!this.known.request(requestId)?.queries.length);
    const answers = this.holders.filter((h) => h.from === 'json' && h.requestId !== null && queried(h.requestId));
    const answer = answers.find((h) => onScreen.has(h.name)) ?? answers[0];
    if (answer) return { kind: 'computed', requestId: answer.requestId!, key: answer.key };
    if (left.length === 1) return { kind: 'cache', read: this.best(left[0]!), confirmed: false };
    return left.length ? this.candidates(left) : { kind: 'missing' };
  }

  /** The one cell a React key above the text points to. The key has to be a row of a single table: order 2 is not user 2. */
  private hinted(fits: Fit[]): Fit | null {
    const hits = fits.filter(({ cell }) => {
      const [value, ...more] = Object.values(cell.key ?? {});
      if (value === undefined || more.length || !this.shown.rowHints.includes(value)) return false;
      const rows = this.rows(value);
      return rows.length > 0 && rows.every(({ table }) => sameTable(table, cell));
    });
    return hits.length === 1 ? hits[0]! : null;
  }

  /** The read that brought the value to the screen: by a request that answered with it, else the newest GET, else the newest. */
  private best({ reads }: Fit): CellRead {
    const newest = [...reads].sort((a, b) => b.at - a.at);
    const answers = [...new Set(this.holders.filter((h) => h.from === 'json').map((h) => h.requestId))];
    return newest.find((read) => answers.some((requestId) => this.madeFor(requestId, read)))
      ?? newest.find((read) => !read.fromWrite && read.requestId !== null && this.known.request(read.requestId)?.method === 'GET') ?? newest[0]!;
  }

  private candidates(fits: Fit[]): Source {
    return { kind: 'candidates', reads: fits.slice(0, MOST_CANDIDATES).map((fit) => this.best(fit)) };
  }

  /** This request of the page, or a child of it, made the read. */
  private madeFor(requestId: string | null, read: CellRead): boolean {
    if (requestId === null || read.requestId === null) return false;
    if (read.requestId === requestId) return true;
    return this.known.reads ? this.family(requestId).has(read.requestId) : !this.pageRequests.includes(read.requestId);
  }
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
  return column.includes(holder.name) && key !== null && key.every((part) => carried(holder, part)?.value === part.value);
}

/** What the object has for this part of the key, under the name the code gave it, else under the column's own. */
function carried({ name: shown, fields }: Holder, { names, value, onScreen }: KeyPart): { name: string; value: string } | undefined {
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
