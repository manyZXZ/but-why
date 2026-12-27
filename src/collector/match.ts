import type { Cell, CellRead, Scalar, Site, TableName } from '../shared/protocol.js';
import type { Evidence, Shown } from '../shared/value.js';
import type { History, KnownRow } from './store.js';

export type Source =
  | { kind: 'strong' | 'weak' | 'cache'; read: CellRead; confirmed: boolean }   // confirmed: a piece of evidence confirmed the cell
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

/** The cell this text most likely came from. `fed` and `older`: the result of `History.find`. */
export function findSource(shown: Shown, fed: CellRead[], older: CellRead[], pageRequests: string[], known: Known): Source {
  return new Match(shown, pageRequests, known).source(fed, older);
}

class Match {
  private readonly holders: Holder[];
  private readonly rows = once((keyValue: string): KnownRow[] => this.known.rowsWithKey(keyValue));
  private readonly owner = once((holder: Holder) => this.tableOf(holder));
  private readonly family = once((requestId: string) => new Set(this.known.reads?.([requestId]).map((read) => read.requestId)));
  private pageReads: CellRead[] | undefined;

  constructor(private readonly shown: Shown, private readonly pageRequests: string[], private readonly known: Known) {
    this.holders = shown.evidence.map((evidence) => {
      const name = plain(evidence.key);
      const fields = new Map(Object.entries(evidence.siblings).map(([field, value]) => [plain(field), value]));
      fields.delete(name);
      return { ...evidence, name, fields, id: name === 'id' ? shown.text.trim() : fields.has('id') ? String(fields.get('id')) : null, counts: !evidence.passed };
    });
  }

  source(fed: CellRead[], older: CellRead[]): Source {
    const cells = this.fits(fed, true), before = this.fits(older, false);
    // Props like { id: order.id, coins } may carry the key of something else. An object further up that confirms a cell knows better.
    const better = [...cells, ...before].some(({ proofs }) => proofs.some((h) => h.from === 'react' && h.counts && !h.asProp && h.row !== 'loose'));
    if (better) for (const holder of this.holders) if (holder.asProp) holder.counts = false;

    const confirmed = this.confirmed(cells);
    if (confirmed) return confirmed;
    const { picked } = this.choose(before);
    if (picked) return { kind: 'cache', read: this.best(picked), confirmed: true };
    const found = this.unconfirmed(cells) ?? this.notRead(before);
    // Rows that were not kept may hold the value too.
    const truncated = found.kind !== 'missing' && this.pageRequests.some((id) => this.known.request(id)?.truncated);
    return truncated ? { kind: 'missing' } : found;
  }

  /** Every cell once, with all its reads. `fed`: the page's own requests made them. */
  private fits(reads: CellRead[], fed: boolean): Fit[] {
    const fits = new Map<string, Fit>();
    for (const read of reads) {
      if (read.cell.key === null && reads.some((other) => isKeyedTwin(other, read))) continue;
      const id = cellId(read.cell);
      let fit = fits.get(id);
      if (!fit) fits.set(id, fit = { cell: read.cell, reads: [], names: [], proofs: [] });
      fit.reads.push(read);
      if (!fit.names.some((names) => sameNames(names.read, read))) fit.names.push(namesOf(read));
    }
    for (const fit of fits.values()) {
      fit.proofs = this.holders.filter((holder) => this.confirms(holder, fit)
        && (holder.from === 'react' || (fed && fit.reads.some((read) => this.madeFor(holder.requestId, read)))));
    }
    return [...fits.values()];
  }

  /** The object has the value under the name of the column and the whole key of the row under its own names. */
  private confirms(holder: Holder, { cell, names }: Fit): boolean {
    return names.some((name) => isAbout(holder, name) && !(this.isForeign(holder, cell) && name.key!.length === 1 && carried(holder, name.key![0]!)!.name === 'id'));
  }

  /** An object with the same names but the key of another row: the value is not from this cell. */
  private ruledOut({ cell, names }: Fit): boolean {
    return this.holders.some((holder) => holder.counts && holder.row !== 'loose' && !names.some((name) => isAbout(holder, name))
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
      return hinted ? { kind: 'weak', read: this.best(hinted), confirmed: true } : this.candidates(confirmed);
    }
    const others = cells.filter((fit) => fit !== picked);
    const nearest = this.holders.filter((h) => h.counts && h.distance === near);
    const rivals = others.filter((fit) => (!bound && fit.proofs.some((h) => h.passed))
      || (fit.cell.key === null && !sameTable(fit.cell, picked.cell) && nearest.some((h) => isNamed(fit, h))));
    if (rivals.length) return this.candidates([picked, ...rivals]);
    const second = nearest.some((h) => h.from === 'react' && h.row !== 'loose' && !picked.proofs.includes(h));
    if (second && others.length && !this.hinted([picked])) return this.candidates([picked, ...others]);

    const read = this.best(picked), { rival, cut, literal } = this.shown;
    const loose = !picked.proofs.some((h) => h.counts && h.distance === near && h.row !== 'loose');
    const doubt = second || loose || rival || cut || (literal && typeof read.value === 'number');
    return { kind: doubt ? 'weak' : 'strong', read, confirmed: true };
  }

  /** No evidence confirms a cell the page read: what is left after everything that speaks against one. */
  private unconfirmed(cells: Fit[]): Source | null {
    let left = cells.filter((fit) => !this.ruledOut(fit)).map((fit) => ({ ...fit, reads: fit.reads.filter((read) => !this.isReplaced(read, fit)) }))
      .filter(({ reads }) => reads.length);
    const named = left.filter((fit) => this.holders.some((h) => h.counts && h.row !== 'loose' && isNamed(fit, h)));
    if (named.length) left = named;
    const only = left.length === 1 ? left[0]! : this.hinted(left);
    if (only) return { kind: 'weak', read: this.best(only), confirmed: false };
    return left.length ? this.candidates(left) : null;
  }

  /** The page read no such cell: an earlier request did, or the server computed the value. */
  private notRead(before: Fit[]): Source {
    const left = before.filter((fit) => !this.ruledOut(fit));
    const named = left.filter((fit) => this.holders.some((h) => h.counts && isNamed(fit, h)));
    if (named.length === 1) return { kind: 'cache', read: this.best(named[0]!), confirmed: false };
    const onScreen = new Set(this.holders.filter((h) => h.from === 'react' && h.counts).map((h) => h.name));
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
      return value !== undefined && !more.length && this.shown.rowHints.includes(value) && this.rows(value).every(({ table }) => sameTable(table, cell));
    });
    return hits.length === 1 ? hits[0]! : null;
  }

  /** The same line of code read the cell again later and got another value, and no object on the page still holds this one. */
  private isReplaced(read: CellRead, { proofs }: Fit): boolean {
    const { cell: { key }, site } = read;
    if (key === null || site === null || proofs.some((h) => h.from === 'react')) return false;
    const row = this.rows(Object.values(key)[0]!).find((known) => sameTable(known.table, read.cell) && sameKey(known.key, key));
    if (row && row.values[read.codeName] === read.value) return false;            // nothing else was seen since, no need to look further
    this.pageReads ??= this.known.reads?.(this.pageRequests) ?? [];
    return this.pageReads.some((later) => later.at > read.at && later.stored !== read.stored && isSameLine(later.site, site) && cellId(later.cell) === cellId(read.cell));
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

/** created_at and createdAt are the same name. */
function plain(name: string): string {
  return name.replaceAll('_', '').toLowerCase();
}

function namesOf(read: CellRead): Names {
  const { cell: { key, column }, codeName, keyNames } = read;
  return { read, column: [plain(codeName), plain(column)],
    key: key && Object.entries(key).map(([part, value]) => ({ names: [plain(keyNames[part] ?? part), plain(part)], value, onScreen: part === column })) };
}

function sameNames(a: CellRead, b: CellRead): boolean {
  return a.codeName === b.codeName && Object.keys(a.cell.key ?? {}).every((part) => a.keyNames[part] === b.keyNames[part]);
}

function isNamed({ names }: Fit, holder: Holder): boolean {
  return names.some(({ column }) => column.includes(holder.name));
}

function isAbout(holder: Holder, { column, key }: Names): boolean {
  return column.includes(holder.name) && key !== null && key.every((part) => carried(holder, part)?.value === part.value);
}

/** What the object has for this part of the key, under the name the code gave it, else under the column's own. */
function carried({ name: shown, fields }: Holder, { names, value, onScreen }: KeyPart): { name: string; value: string } | undefined {
  const name = names.find((own) => fields.has(own) || (onScreen && own === shown));
  return name === undefined ? undefined : { name, value: fields.has(name) ? String(fields.get(name)) : value };
}

/** A query that names a table twice cannot tell its rows, but Drizzle's result of the same call can. */
function isKeyedTwin(read: CellRead, keyless: CellRead): boolean {
  return read.cell.key !== null && read.requestId === keyless.requestId && isSameLine(read.site, keyless.site)
    && read.cell.column === keyless.cell.column && read.stored === keyless.stored && sameTable(read.cell, keyless.cell);
}

function cellId({ db, schema, table, column, key }: Cell): string {
  return JSON.stringify([db, schema, table, column, key && Object.keys(key).sort().map((part) => [part, key[part]])]);
}

function sameTable(a: TableName, b: TableName): boolean {
  return a.table === b.table && a.schema === b.schema && a.db === b.db;
}

function sameKey(a: Record<string, string>, b: Record<string, string>): boolean {
  const parts = Object.keys(a);
  return parts.length === Object.keys(b).length && parts.every((part) => a[part] === b[part]);
}

function isSameLine(a: Site | null, b: Site | null): boolean {
  return a !== null && b !== null && a.line === b.line && a.file === b.file;
}

function isDate(value: Scalar): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\d/.test(value);
}

/** Dates: the same moment, whatever the offset they are written with. */
function isSame(a: Scalar, b: Scalar): boolean {
  return String(a) === String(b) || (isDate(a) && isDate(b) && Date.parse(a) === Date.parse(b));
}

function once<K, V>(make: (key: K) => V): (key: K) => V {
  const made = new Map<K, V>();
  return (key) => {
    if (!made.has(key)) made.set(key, make(key));
    return made.get(key)!;
  };
}
