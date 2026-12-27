import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { Cell, CellRead, CellWrite, Failure, RowKey, Scalar, Seen, TableWrite } from '../shared/protocol.js';
import { actionLine, actionPrompt, cardPrompt, fileOfRequest, HIDDEN, newestQuery, oneLine, rowsOf } from '../shared/sentences.js';
import type { Lang } from '../shared/text.js';
import { isSecret, sameValue, type Shown } from '../shared/value.js';
import { diagnoseAction, diagnoseValue, holds, isLater, onlyReads, type Diagnosis } from './diagnose.js';
import type { Source } from './match.js';
import type { Collector } from './server.js';
import type { History, Now, RequestInfo } from './store.js';

export interface Card { source: Source; page: string; label: string | null; read: CellRead | null; writes: CellWrite[]; later: CellWrite[];   // writes: the one that wrote the value on screen and older ones; later: newer ones
  requests: Record<string, RequestInfo>; readRows: CellRead[]; now: Now | null; unseen: 'no' | 'maybe' | 'yes'; suspect: Seen | null;
  diagnoses: Diagnosis[]; truncated: boolean; forgotWrites: boolean; changedFiles: string[]; prompt: string;   // readRows: rows that were read, when no source could be picked; at most 20; changedFiles: as `fileOfRequest` names them
  text: string; writerSeen: boolean }                                                                          // text: the value on screen; writerSeen false: nobody saw who wrote it, `writes` holds only older ones
export interface ActionCard { line: string; request: RequestInfo; diagnosis: Diagnosis | null; prompt: string; changedFiles: string[] }  // the last action, in the corner

export type Sources = Pick<Collector, 'store' | 'readNow' | 'root'>;
export interface Question { requestIds: string[]; shown: Shown; label: string | null; page: string; lang: Lang }

const MOST_WRITES = 10, MOST_LATER = 5, MOST_ROWS = 20;

export const cellId = ({ db, schema, table, key, column }: Cell): string => JSON.stringify([db, schema, table, key && Object.entries(key).sort(), column]);
const withoutQuery = (address: string): string => address.replace(/^https?:\/\/[^/?#]*/i, '').replace(/[?#].*$/s, '') || '/';

// ---- Values that must not be shown

const lastLine = (text: string): string => text.trimEnd().split('\n').at(-1)!;

/** Prisma prints the call with all its values and says what is wrong in the last line. */
function errorLine({ code, message }: Failure): string {
  const text = message.replace(/\x1b\[[\d;]*m/g, '');
  return oneLine(/^P\d{4}$/.test(code ?? '') || /^\s*Invalid `[^`]*` invocation/.test(text) ? lastLine(text) : text);
}

/** Takes the values of secret columns out of everything that goes to the page or into the text for the AI. */
class Mask {
  private readonly secrets = new Set<string>();

  private isHidden({ cell, codeName }: CellRead): boolean {
    return isSecret(cell.column) || isSecret(codeName);
  }

  private hide(value: Scalar): string {
    if (value !== null) this.secrets.add(String(value));
    return HIDDEN;
  }

  private key(key: RowKey | null, names: Record<string, string> = {}): RowKey | null {
    return key && Object.fromEntries(Object.entries(key).map(([column, value]) =>
      [column, isSecret(column) || isSecret(names[column] ?? '') ? this.hide(value) : value]));
  }

  read(read: CellRead): CellRead {
    const cell = { ...read.cell, key: this.key(read.cell.key, read.keyNames) };
    if (!this.isHidden(read)) return { ...read, cell };
    this.hide(read.stored);
    return { ...read, cell, value: this.hide(read.value), stored: HIDDEN };
  }

  /** `like`: a read of the same cell, which knows its name in the code too. */
  write(write: CellWrite, like: CellRead): CellWrite {
    const cell = { ...write.cell, key: this.key(write.cell.key, like.keyNames) };
    if (!this.isHidden(like) || write.value === undefined) return { ...write, cell };
    this.hide(write.stored ?? null);
    return { ...write, cell, value: this.hide(write.value), stored: write.stored === undefined ? undefined : HIDDEN };
  }

  now(now: Now | null, like: CellRead | null): Now | null {
    return now && 'stored' in now && like && this.isHidden(like) ? { stored: this.hide(now.stored) } : now;
  }

  tableWrite(write: TableWrite): TableWrite {
    return { ...write, key: this.key(write.key) };
  }

  request(request: RequestInfo): RequestInfo {
    return { ...request, path: withoutQuery(request.path), label: request.clickId === null ? null : request.label,
      tableWrites: request.tableWrites.map((write) => this.tableWrite(write)), errors: request.errors.map((error) => ({ ...error, message: errorLine(error) })) };
  }

  source(source: Source): Source {
    if ('read' in source) return { ...source, read: this.read(source.read) };
    return 'reads' in source ? { ...source, reads: source.reads.map((read) => this.read(read)) } : source;
  }

  diagnosis(diagnosis: Diagnosis, like: CellRead | null): Diagnosis {
    if (diagnosis.kind === 'not-saved') return { ...diagnosis, request: this.request(diagnosis.request) };
    if (diagnosis.kind === 'stale') return { ...diagnosis, now: this.now(diagnosis.now, like), writer: diagnosis.writer && this.write(diagnosis.writer, like!) };
    return { ...diagnosis, winner: this.write(diagnosis.winner, like!), readBefore: this.read(diagnosis.readBefore), overwritten: this.write(diagnosis.overwritten, like!) };
  }

  /** Only some of these reads go to the page, but the value on screen may be the secret of any of them. */
  learn(reads: CellRead[], { text, locales }: Shown): void {
    for (const read of reads) if (this.isHidden(read) && sameValue(text, read.value, locales)) this.hide(read.value);
  }

  /** The value on screen. Without a single source it is a secret if it has the name or the value of one. */
  text({ text, locales, evidence }: Shown, source: Source): string {
    if ('read' in source) return this.isHidden(source.read) ? HIDDEN : text;
    const names = [...evidence.map(({ key }) => key), ...('key' in source ? [source.key] : [])];
    return names.some(isSecret) || [...this.secrets].some((secret) => sameValue(text, secret, locales)) ? HIDDEN : text;
  }

  /** A secret may also stand inside a path or an error. Short ones are left: they are parts of ordinary words and numbers. */
  everywhere<T>(value: T): T {
    const long = [...this.secrets].filter((secret) => secret.length >= 8);
    const walk = (part: unknown): unknown => {
      if (typeof part === 'string') return long.reduce((text, secret) => text.replaceAll(secret, HIDDEN), part);
      if (Array.isArray(part)) return part.map(walk);
      return part && typeof part === 'object' ? Object.fromEntries(Object.entries(part).map(([key, inner]) => [key, walk(inner)])) : part;
    };
    return long.length ? walk(value) as T : value;
  }
}

/** The files that were saved again after a request ran them. A file that cannot be found says nothing. */
async function findChanged(seen: Pick<Seen, 'requestId' | 'site' | 'at'>[], sources: Sources): Promise<string[]> {
  const changed = new Set<string>();
  await Promise.all(seen.map(async ({ requestId, site, at }) => {
    const run = requestId === null ? undefined : sources.store.request(requestId)?.run;
    const folder = run === undefined ? null : sources.root(run);
    if (!site || folder === null) return;
    const file = await stat(path.resolve(folder, site.file)).catch(() => null);
    if (file && file.mtimeMs > at) changed.add(fileOfRequest(requestId, site.file));
  }));
  return [...changed];
}

// ---- The card of a value

/** Whether the history explains the current value. If not, the change came after the newest thing known that differs from it. */
function explain(now: Now | null, read: CellRead, last: CellWrite | undefined, tableWrites: TableWrite[]): Pick<Card, 'unseen' | 'suspect'> {
  if (now === null || 'error' in now) return { unseen: 'no', suspect: null };
  const gone = 'gone' in now, asRead = !gone && now.stored === read.stored;
  if (last && (last.how === 'deleted') === gone && (gone || last.stored === undefined || holds(last.stored, now.stored))) return { unseen: 'no', suspect: null };

  const readLast = !last || !isLater(last, read);
  const since = readLast && !asRead ? read.at : last?.at ?? -Infinity, until = readLast && asRead ? read.at : Infinity;
  const suspect = tableWrites.find(({ at, columns, requestId }) => at > since && (at < until || (requestId !== null && requestId === read.requestId))
    && (columns === null || columns.includes(read.cell.column)));
  if (suspect) return { unseen: 'maybe', suspect };
  return { unseen: !last && asRead ? 'no' : 'yes', suspect: null };
}

function requestsOf(card: Pick<Card, 'source' | 'read' | 'writes' | 'later' | 'readRows' | 'suspect' | 'diagnoses'>, store: History, mask: Mask): Record<string, RequestInfo> {
  const { source } = card;
  const seen: (Pick<Seen, 'requestId'> | null)[] = [card.read, card.suspect, ...card.writes, ...card.later, ...card.readRows,
    ...('read' in source ? [source.read] : 'reads' in source ? source.reads : 'requestId' in source ? [source] : []),
    ...card.diagnoses.flatMap((diagnosis) => (diagnosis.kind === 'lost-update' ? [diagnosis.readBefore, diagnosis.winner, diagnosis.overwritten] : []))];
  const requests: Record<string, RequestInfo> = {};
  for (const id of new Set(seen.map((one) => one?.requestId))) {
    const request = id ? store.request(id) : undefined;
    if (request) requests[request.id] = mask.request(request);
  }
  return requests;
}

/** The reads of one cell, for any number of cells. */
export function readsByCell(reads: CellRead[]): (cell: Cell) => CellRead[] {
  let byCell: Map<string, CellRead[]> | null = null;
  return (cell) => {
    if (!byCell) {
      byCell = new Map();
      for (const read of reads) {
        const id = cellId(read.cell), same = byCell.get(id);
        if (same) same.push(read);
        else byCell.set(id, [read]);
      }
    }
    return byCell.get(cellId(cell)) ?? [];
  };
}

export async function cardFor(sources: Sources, source: Source, { requestIds, shown, label, page, lang }: Question): Promise<Card> {
  const { store } = sources;
  const pageRequests = requestIds.flatMap((id) => store.request(id) ?? []);
  const mask = new Mask();
  const facts = { source, page: withoutQuery(page), label, read: null as CellRead | null, writes: [] as CellWrite[], later: [] as CellWrite[], readRows: [] as CellRead[],
    now: null as Now | null, unseen: 'no' as Card['unseen'], suspect: null as TableWrite | null, diagnoses: [] as Diagnosis[], writerSeen: false,
    truncated: !('read' in source) && pageRequests.some(({ truncated }) => truncated), forgotWrites: store.forgotWrites };

  if ('read' in source) {
    const { read } = source;
    if (!read.fromWrite) facts.read = read;
    if (read.cell.key) {
      facts.now = await sources.readNow(read.cell).catch((error: unknown) => ({ error: String(error) }));
      const writes = store.writes(read.cell);                    // only now: a write may have arrived while the database was asked
      const older = writes.filter((write) => !isLater(write, read));
      const writer = older[0], winner = writes[0]?.requestId;
      facts.writes = older.slice(0, MOST_WRITES);
      facts.later = writes.filter((write) => isLater(write, read)).slice(0, MOST_LATER);
      facts.writerSeen = writer !== undefined && writer.how !== 'deleted' && (writer.stored === undefined || holds(writer.stored, read.stored));
      facts.diagnoses = diagnoseValue({ shown, source, read, writes, pageRequests, now: facts.now, request: (id) => store.request(id),
        writerReads: winner ? readsByCell(store.reads([winner]))(read.cell) : [], pageReads: readsByCell(store.reads(requestIds))(read.cell) });
      Object.assign(facts, explain(facts.now, read, writes[0], store.tableWrites(read.cell)));
    }
  } else {
    const reads = store.reads(requestIds);
    mask.learn(reads, shown);
    const newest = [...(source.kind === 'computed' ? store.reads([source.requestId]) : reads)].sort((a, b) => b.at - a.at);
    facts.readRows = 'reads' in source ? source.reads : rowsOf(newest).slice(0, MOST_ROWS).flat();
  }

  const like = 'read' in source ? source.read : null;
  const { suspect } = facts;
  const requests = requestsOf(facts, store, mask);
  const counted = 'requestId' in source ? store.request(source.requestId) : undefined;
  const changedFiles = await findChanged([...facts.writes, ...facts.later, ...(suspect ? [suspect] : []),
    ...facts.diagnoses.flatMap((diagnosis) => (diagnosis.kind === 'lost-update' ? [diagnosis.readBefore] : [])),
    ...(counted ? [newestQuery(counted)] : [])], sources);

  const card: Card = { ...facts, source: mask.source(source), read: facts.read && mask.read(facts.read), now: mask.now(facts.now, like),
    writes: facts.writes.map((write) => mask.write(write, like!)), later: facts.later.map((write) => mask.write(write, like!)),
    readRows: facts.readRows.map((read) => mask.read(read)), suspect: suspect && mask.tableWrite(suspect),
    diagnoses: facts.diagnoses.map((diagnosis) => mask.diagnosis(diagnosis, like)), requests, changedFiles, text: '', prompt: '' };
  card.text = oneLine(mask.text(shown, source));
  const safe = mask.everywhere(card);
  return { ...safe, prompt: cardPrompt(safe, lang) };
}

// ---- The card of the last action

/** `sameClick` and `later` as in `diagnoseAction`. */
export async function actionCardFor(sources: Sources, sameClick: RequestInfo[], later: RequestInfo[], page: string, lang: Lang): Promise<ActionCard | null> {
  const sent = sameClick.filter(({ method }) => !onlyReads(method)).sort((a, b) => a.at - b.at);
  const found = diagnoseAction(sent, later);
  const shown = found?.kind === 'not-saved' ? found.request : sent.filter(({ writes }) => writes > 0).at(-1) ?? sent.at(-1);
  if (!shown) return null;
  const mask = new Mask();
  const request = mask.request(shown);
  const sites = [shown.rolledBack, ...shown.errors.map(({ site }) => site), ...shown.tableWrites.map(({ site }) => site)];
  const changedFiles = await findChanged(sites.map((site) => ({ requestId: shown.id, site, at: shown.at })), sources);
  const action = mask.everywhere({ request, diagnosis: found && { ...found, request } as Diagnosis, changedFiles });
  return { ...action, line: actionLine(action.request, lang), prompt: actionPrompt(action, withoutQuery(page), lang) };
}
