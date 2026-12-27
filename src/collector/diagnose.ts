import type { CellRead, CellWrite, Scalar } from '../shared/protocol.js';
import { sameValue, type Shown } from '../shared/value.js';
import type { Source } from './match.js';
import type { Now, RequestInfo } from './store.js';

export type Diagnosis =
  | { kind: 'not-saved'; request: RequestInfo; reason: 'error' | 'rejected' | 'zero-rows' }
  | { kind: 'stale'; now: Now | null; writer: CellWrite | null }
  | { kind: 'lost-update'; winner: CellWrite; readBefore: CellRead; overwritten: CellWrite };
export interface ValueCase { shown: Shown; source: Source; read: CellRead; writes: CellWrite[];      // writes: the confirmed writes of the cell, newest first
  writerReads: CellRead[]; pageReads: CellRead[]; now: Now | null; request(id: string): RequestInfo | undefined;   // writerReads: of this cell, by the request that wrote last; pageReads: by the page's requests
  pageRequests: RequestInfo[] }

/** A request with one of these methods never counts as the one that should have saved something. */
export const onlyReads = (method: string): boolean => /^(GET|HEAD|OPTIONS)$/i.test(method);

/** "It is already there" is an ordinary answer, and a row that is not there counts as a write that changed 0 rows. */
export const ordinaryFailure = (code: string | null): boolean => code === '23505' || code === 'P2002' || code === 'P2025';

function whyNotSaved(request: RequestInfo): 'error' | 'rejected' | 'zero-rows' | null {
  if (request.status! >= 400) return 'error';
  if (request.errors.some(({ write, code }) => write && !ordinaryFailure(code))) return 'rejected';
  if (request.tableWrites.some(({ rows, zeroIsFine }) => rows === 0 && !zeroIsFine)) return 'zero-rows';
  return null;
}

/** `later`: what the tab sent after this click, without requests that only read. */
export function diagnoseAction(sameClick: RequestInfo[], later: RequestInfo[]): Diagnosis | null {
  const sent = sameClick.filter(({ method }) => !onlyReads(method));
  if (sent.some(({ clickId, status, unanswered, writes }) => clickId === null || status === null || unanswered || writes > 0)) return null;
  for (const request of sent) {
    const reason = whyNotSaved(request);
    const saved = later.some(({ method, path, writes }) => writes > 0 && method === request.method && path === request.path);
    if (reason && !saved) return { kind: 'not-saved', request, reason };
  }
  return null;
}

const isNumber = (value: Scalar): boolean => typeof value === 'number' || (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value));

/** Whether the database holds what was written. A column with two decimals keeps 26.991 as 26.99. */
export function holds(written: string | null | undefined, stored: string | null): boolean {
  if (written === stored) return true;
  if (typeof written !== 'string' || stored === null || !isNumber(written) || !isNumber(stored)) return false;
  return (written.split('.')[1] ?? '').length > 2 && Math.abs(Number(written) - Number(stored)) < 0.005 + 1e-9;
}

/** Whether this write came after the read. A request sees its own write before the COMMIT that gives the write its time. */
export function isLater(write: CellWrite, read: CellRead): boolean {
  return write.at > read.at && !(write.requestId !== null && write.requestId === read.requestId && write.ranAt <= read.at);
}

function staleScreen({ shown, source, read, writes, pageReads, pageRequests, now, request }: ValueCase): Diagnosis | null {
  const reader = request(read.requestId!);
  if (writes[0]?.requestId === read.requestId && reader?.method === 'GET') return null;

  const last = writes[0] && isLater(writes[0], read) ? writes[0] : null;
  const onScreen = (stored: string | null): boolean => stored === read.stored || sameValue(shown.text, stored, shown.locales);
  if (now === null || 'error' in now) {
    if (!last || last.requestId === null) return null;
    if (last.how !== 'deleted' && (last.stored === undefined || holds(last.stored, read.stored) || onScreen(last.stored))) return null;
  } else if (!('gone' in now) && onScreen(now.stored)) return null;

  if (!('confirmed' in source) || !source.confirmed) {
    const digits = shown.text.match(/\p{Nd}/gu)?.length;
    if (shown.literal || /^(true|false)$/i.test(shown.text.trim()) || (digits === 1 && isNumber(read.value))) return null;
    if (pageReads.some((other) => other.at > read.at && other.stored !== read.stored && other.requestId !== null && request(other.requestId)?.method === 'GET')) return null;
    if (source.kind === 'cache' && !pageRequests.some(({ method, path }) => method === reader?.method && path === reader.path)) return null;
  }
  const changedIt = last && last.requestId !== null && (last.how === 'deleted' || !holds(last.stored, read.stored));
  return { kind: 'stale', now, writer: changedIt ? last : null };
}

function lostUpdate({ read, writes, writerReads }: ValueCase): Diagnosis | null {
  const winner = writes[0];
  if (!winner || winner.how !== 'literal' || winner.requestId === null || winner.value === undefined || !holds(winner.stored, read.stored)) return null;

  let readBefore: CellRead | null = null;
  for (const own of writerReads) {
    if (own.fromWrite || own.requestId === null || own.at >= winner.ranAt) continue;
    if (!readBefore || own.at > readBefore.at) readBefore = own;
  }
  const overwritten = writes.find(({ requestId }) => requestId !== winner.requestId);
  if (!readBefore || !overwritten || overwritten.requestId === null || overwritten.at <= readBefore.at) return null;
  if (overwritten.stored === undefined ? overwritten.how !== 'computed'
    : holds(overwritten.stored, readBefore.stored) || holds(overwritten.stored, read.stored)) return null;

  const wroteItBack = holds(winner.stored, readBefore.stored);
  return wroteItBack || (isNumber(winner.value) && isNumber(readBefore.value)) ? { kind: 'lost-update', winner, readBefore, overwritten } : null;
}

/** What went wrong with the value on screen, as far as the history shows it. Empty: nothing that was seen explains it. */
export function diagnoseValue(c: ValueCase): Diagnosis[] {
  if (!('read' in c.source) || c.read.cell.key === null || c.read.requestId === null) return [];
  return [staleScreen(c), lostUpdate(c)].filter((diagnosis) => diagnosis !== null);
}
