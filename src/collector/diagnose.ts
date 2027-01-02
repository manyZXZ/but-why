import { isPlaced } from '../shared/docs.js';
import type { Cell, CellRead, CellWrite, Scalar, Site, TableWrite } from '../shared/protocol.js';
import { isNotFound, onlyReads } from '../shared/rules.js';
import { roundsTo, sameValue, type Shown } from '../shared/value.js';
import type { Source } from './match.js';
import type { History, Now, RequestInfo } from './store.js';
import { inForm, lengthText } from './stored.js';

export type Diagnosis =
  | { kind: 'not-saved'; request: RequestInfo; reason: 'error' | 'rejected' | 'zero-rows' | 'rolled-back';
    partly: boolean }                                        // another request of the same click has saved something
  | { kind: 'stale'; now: Now | null; writer: CellWrite | null }
  | { kind: 'lost-update'; winner: CellWrite; readBefore: CellRead; overwritten: CellWrite };

/** The page that asks. */
export interface Page { store: History; requestIds: string[]; requests: RequestInfo[];
  incomplete: boolean;                                       // something that its requests read is not here
  lacksSince: (requestId: string) => boolean;                // the same, but what it asked for before this request may be forgotten
  late: boolean;                                             // events are still on their way
  older: boolean;                                            // than the history: the tool was started after the page was opened
  readsOf(cell: Cell): CellRead[];                           // by the requests of this page
  asksFor(requestId: string): boolean }                      // whether this page sent a request to the same address as that one, or as the one that led to it

export const cellId = ({ db, schema, table, key, column }: Cell): string => JSON.stringify([db, schema, table, key && Object.entries(key).sort(), column]);

function readsByCell(reads: CellRead[]): (cell: Cell) => CellRead[] {
  const byCell = new Map<string, CellRead[]>();
  for (const read of reads) {
    const id = cellId(read.cell), same = byCell.get(id);
    if (same) same.push(read);
    else byCell.set(id, [read]);
  }
  return (cell) => byCell.get(cellId(cell)) ?? [];
}

/** `late`: events are still on their way. The answer of a request comes after all that it read, so only requests without one lack something. */
export function pageOf(store: History, requestIds: string[], late = false): Page {
  const addressOf = ({ method, path }: RequestInfo): string => `${method} ${path}`;
  const requests = requestIds.flatMap((id) => store.request(id) ?? []), addresses = new Set(requests.map(addressOf));
  // An app tells of a request before it answers it. So one that never came here was answered by somebody else, or before the tool was started.
  const older = !late && requestIds.length > 0 && store.heardOf(requestIds[0]!) === false;
  let readsOf: Page['readsOf'] | undefined;
  const lacks = (ids: string[]): boolean => store.forgot(ids) || ids.some((id) => !store.heardOf(id))
    || requests.some(({ incomplete, status }) => incomplete || (late && status === null));
  return { store, requestIds, requests, older, late, incomplete: lacks(requestIds),
    lacksSince: (id) => lacks(requestIds.slice(Math.max(0, requestIds.indexOf(id)))),
    readsOf: (cell) => (readsOf ??= readsByCell(store.reads(requestIds)))(cell),
    asksFor: (requestId) => [requestId, store.outermost(requestId)].some((id) => {
      const request = store.request(id);
      return request !== undefined && addresses.has(addressOf(request));
    }) };
}

/** "It is already there" is an ordinary answer. */
export const ordinaryFailure = (code: string | null): boolean => /^(?:23505|P2002|E11000|ER_DUP_ENTRY.*|SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY|ROWID))$/.test(code ?? '') || isNotFound(code);

function whyNotSaved(request: RequestInfo): Extract<Diagnosis, { kind: 'not-saved' }>['reason'] | null {
  if (request.status! >= 400) return 'error';
  if (request.errors.some(({ write, code }) => write && !ordinaryFailure(code))) return 'rejected';
  if (request.tableWrites.some(({ rows, zeroIsFine }) => rows === 0 && !zeroIsFine)) return 'zero-rows';
  return request.rolledBack ? 'rolled-back' : null;
}

/** It may have saved something: a part of what it did was dropped. */
export const mayHaveSaved = ({ incomplete, writes, status }: RequestInfo): boolean => incomplete && !writes && status !== null;

/** Nobody knows yet, or at all, what it saved. */
const isOpen = (request: RequestInfo): boolean => request.status === null || request.unanswered || mayHaveSaved(request);

const hasTried = ({ tableWrites, rolledBack, errors }: RequestInfo): boolean => tableWrites.length > 0 || rolledBack !== null || errors.some(({ write, code }) => write && !ordinaryFailure(code));

const failure = (request: RequestInfo): ReturnType<typeof whyNotSaved> => (isOpen(request) || request.writes > 0 ? null : whyNotSaved(request));
export const hasFailed = (request: RequestInfo): boolean => (request.status ?? 0) >= 400 || failure(request) !== null;

/** A click is saved when all its requests did what they had to. `later`: what the tab sent after this click, without requests that only read. */
export function diagnoseAction(sameClick: RequestInfo[], later: RequestInfo[]): Extract<Diagnosis, { kind: 'not-saved' }> | null {
  const sent = sameClick.filter(({ method }) => !onlyReads(method));
  if (sent.some(({ clickId }) => clickId === null)) return null;
  for (const request of sent) {
    const reason = failure(request);
    const again = [...sent.slice(sent.indexOf(request) + 1), ...later].filter(({ method, path }) => method === request.method && path === request.path);
    if (!reason || again.some(({ writes, incomplete }) => writes > 0 || incomplete)) continue;
    // Only what tried to write has surely failed to. Else it may be the other request that saves, and this one counts the click.
    const others = sent.filter((one) => one !== request), partly = others.some(({ writes }) => writes > 0);
    if ((partly || others.some(isOpen)) && !(reason !== 'zero-rows' && hasTried(request))) continue;
    return { kind: 'not-saved', request, reason, partly };
  }
  return null;
}

type Found = Extract<Source, { read: CellRead }>;

const isNumber = (value: Scalar): boolean => typeof value === 'number' || (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value));

/** Whether the database holds what was written. A column with two decimals keeps 26.991 as 26.99. */
export function holds(written: string | null | undefined, stored: string | null): boolean {
  if (written === stored) return true;
  if (typeof written !== 'string' || stored === null || !isNumber(written) || !isNumber(stored)) return false;
  return (written.split('.')[1] ?? '').length > 2 && Math.abs(Number(written) - Number(stored)) < 0.005 + 1e-9;
}

/** Whether both are the same moment, although the clocks differ: an app may take a date without a zone for UTC, Postgres and `pg` do not. */
export function isSameMoment(stored: string | null | undefined, { value }: CellRead): boolean {
  if (typeof stored !== 'string' || typeof value !== 'string' || !/^\d{4}-.*T.*[+-]\d\d:\d\d$/.test(value)) return false;
  const moment = new Date(value);
  return !Number.isNaN(moment.getTime()) && [stored, `${stored} 00:00:00.000`].includes(moment.toISOString().replace('T', ' ').slice(0, -1));
}

/** Whether this write came after the read. A request sees its own write before the COMMIT that gives the write its time. */
export function isLater(write: CellWrite, read: CellRead): boolean {
  return write.at > read.at && !(write.requestId !== null && write.requestId === read.requestId && write.ranAt <= read.at);
}

const isSameLine = (a: Site | null, b: Site | null): boolean => a !== null && b !== null && a.line === b.line && a.file === b.file;

/** Whether the object is a row. One of a list in an answer that the page holds no more says nothing, and neither do the props of a heading or an object with this one field. */
const isRow = ({ from, key, row, asProp, siblings }: Shown['evidence'][number]): boolean =>
  (from === 'json' ? row !== 'loose' : Object.keys(siblings).some((name) => name !== key && (!asProp || /^(?:id|uuid|\w+(?:_id|Id|ID))$/.test(name))));

/** Whether the query of this read ran again after the write, for the same address. */
function ranAgain({ store, requests }: Page, { origin }: Shown, read: CellRead, writer: CellWrite | null): boolean {
  const reader = store.request(store.outermost(read.requestId!)), writing = writer && writer.requestId !== null ? store.outermost(writer.requestId) : null;
  // A server action answers with the page itself. If all queries go through one line, nobody can tell which of them it ran.
  const byAction = origin === 'server' && !isSameLine(read.site, writer?.site ?? null);
  return requests.some(({ id, at, method, path, queries }) => {
    if (path !== reader?.path || !(method === 'GET' || byAction)) return false;
    const lastAt = (of: Site | null): number => queries.map((site) => isSameLine(site, of)).lastIndexOf(true), last = lastAt(read.site);
    return last >= 0 && (at >= (writer ?? read).at || (id === writing && last > lastAt(writer!.site)));
  });
}

/** Whether it is open that the text shows this cell at all. Then nothing that happened to the cell is a cause: the text may stand in the code, or show something else with the same value. A strong match can only have one of the last doubts. */
function isAccident(page: Page, shown: Shown, { kind, read, confirmed, inRow }: Found): boolean {
  const { text, evidence, origin, literal, rival } = shown, isDigit = isNumber(read.value) && text.match(/\p{Nd}/gu)?.length === 1;
  const isEmpty = kind !== 'strong' && text.trim() === '0:00:00' && read.value !== '0:00:00';         // every empty length of time in Python, and a TIME of midnight
  return literal || rival || (!inRow && isNumber(read.value) && evidence.length > 0 && evidence.every(({ row }) => row === 'loose'))
    || (!confirmed && (origin === null || isDigit || isEmpty || /^(true|false)$/i.test(text.trim()) || (kind === 'cache' && !page.asksFor(read.requestId!))));
}

/** Whether the database has surely held what this read shows: nothing that its transaction had done before, and that was not saved, can have made it. */
export const hasStayed = (store: History, read: CellRead): boolean => (store.writtenBefore?.(read) ?? store.insertedBefore?.(read) ?? 'saved') === 'saved';
/** Whether it surely shows what its own transaction had written and not saved. Between the two: an `update ... where` or an insert may have been about other rows. */
export const isOwnUnsaved = (store: History, read: CellRead): boolean => (store.namedBefore?.(read) ?? 'saved') !== 'saved';

/**
 * The transaction that read the value had written the cell itself, and that was not saved: then nothing has happened to the record since.
 * Of an open one it is taken for granted, a forgotten `commit()` is far more common than one that is never told. Where the end is not known,
 * only the current value can show it: it is what the cell held before.
 */
export function wasNeverSaved(store: History, read: CellRead, writes: CellWrite[], now: Now | null): boolean {
  const others = (): CellRead[] => store.looks(read.cell).map((look) => look.read).filter((other) => other !== read);
  const stayed = (other: CellRead): boolean => hasStayed(store, other);
  // A row that is gone may be the one that the transaction inserted itself, if nobody else has ever seen it.
  const inserted = store.insertedBefore?.(read);
  if (inserted !== undefined) return inserted !== 'saved' && now !== null && 'gone' in now && !writes.length && !others().some(stayed);
  const end = store.writtenBefore?.(read);
  if (end === undefined || end === 'saved') return false;
  // The database may have held the value all the same: just before it was read, or a write or a read that had not written it says so afterwards.
  const outside = others().filter(stayed);
  const before = heldBefore(read.at, writes, outside), isAfter = ({ at }: { at: number }): boolean => at > read.at;
  if ((before !== undefined && holds(before, read.stored)) || writes.some((write) => isAfter(write) && holds(write.stored, read.stored))
    || outside.some((other) => isAfter(other) && other.stored === read.stored)) return false;
  if (end !== 'lost') return true;
  // Another request that wrote later may have put the old value back.
  return before !== undefined && now !== null && 'stored' in now && now.stored === before && !writes.some((write) => isAfter(write) && write.requestId !== read.requestId);
}

/** The screen shows a value that the cell no longer holds. */
function staleScreen(page: Page, shown: Shown, source: Found, writes: CellWrite[], now: Now | null): Diagnosis | null {
  const { store } = page, { read } = source;
  if (wasNeverSaved(store, read, writes, now)) return null;
  const seen = (stored: string | null): Scalar => inForm(stored, read.as) ?? stored;
  // A text that shows the read value only rounded, as of a decimal column, shows a newer one rounded too.
  const zones = [undefined, ...(store.zonesOf?.(read.requestId!) ?? [])];               // undefined: the clock of this computer
  const isRounded = store.isOfPython?.(read.requestId!) === true && !sameValue(shown.text, read.value, shown.locales) && roundsTo(shown.text, read.value, shown.locales);
  // So does one that shows a time as Python prints it, also if the app has written it as such a text. The database keeps it with the zero, and another text as it is.
  const isLength = store.isOfPython?.(read.requestId!) === true && lengthText(read.stored) !== null && [read.value, lengthText(read.value)].some((value) => sameValue(shown.text, value, shown.locales));
  const shows = (text: string, stored: string | null): boolean => zones.some((zone) => sameValue(text, seen(stored), shown.locales, zone))
    || (isLength && sameValue(text, lengthText(stored), shown.locales)) || (isRounded && stored !== null && roundsTo(text, Number(stored), shown.locales));
  const isShown = (stored: string | null): boolean => stored === read.stored || shows(shown.text, stored);
  const changes = ({ how, stored }: CellWrite): boolean => how === 'deleted' || !(holds(stored, read.stored) || isSameMoment(stored, read));
  // What a page does by itself is no surprise to it: the request that read the value changes it too, or an effect counts the visit.
  const quiet = new Set([store.outermost(read.requestId!), ...page.requests.filter(({ clickId }) => clickId === null).map(({ id }) => id)]);
  const isOwn = ({ requestId }: CellWrite): boolean => requestId !== null && quiet.has(store.outermost(requestId));

  const newest = writes[0], writer = writes.find((write) => isLater(write, read) && changes(write) && !isOwn(write)) ?? null;
  if (now === null || 'error' in now) {
    if (!newest || !writer || (newest.how !== 'deleted' && (newest.stored === undefined || !changes(newest) || isShown(newest.stored)))) return null;
  } else {
    if ('stored' in now && isShown(now.stored)) return null;
    if (!writer && newest && isOwn(newest) && ('gone' in now ? newest.how === 'deleted'
      : newest.how !== 'deleted' && isLater(newest, read) && (newest.stored === undefined || holds(newest.stored, now.stored)))) return null;
  }

  // The page took over a newer value, or the code wrote a list with this item in it. Then the text is a button, a tab or a step of a scale.
  const isHeld = (stored: string | null | undefined): boolean => stored !== undefined && shown.held.some((value) =>
    (value === null || stored === null ? value === stored : shows(String(value), stored)));
  if (shown.rowHints.includes(shown.text.trim()) || writes.some((write) => isLater(write, read) && isHeld(write.stored)) || (now && 'stored' in now && isHeld(now.stored))) return null;

  // Nothing on the page is this row, so the text may be the name of a filter that the row has left.
  if (!shown.evidence.some(isRow) && ((shown.origin === 'state' && shown.evidence.some(({ from }) => from === 'json')) || ranAgain(page, shown, read, writer))) return null;

  // One DELETE took many rows, as paying empties a cart. What stands on the page afterwards may be the receipt.
  const isMany = ({ how, key, rows, at }: TableWrite): boolean => how === 'delete' && key === null && at > read.at && (rows === null || rows > 1);
  if (now && 'gone' in now && !writer && store.tableWrites(read.cell).some(isMany)) return null;

  // A list should have lost the row. A record by itself may be named on purpose: "Deleted Old mug".
  if (shown.single && (now === null || 'error' in now ? newest!.how === 'deleted' : 'gone' in now)) return null;

  if (!source.confirmed) {                                   // the text may only look like the old value
    if (isAccident(page, shown, source)) return null;
    const askedBy = (id: string): RequestInfo | undefined => store.request(store.outermost(id)), reader = askedBy(read.requestId!);
    // A server action answers with the page itself. It reads the value again for that, what its own write gave back does not count.
    const cameAgain = page.readsOf(read.cell).some(({ at, stored, requestId, fromWrite }) => {
      const by = at > read.at && stored !== read.stored && requestId !== null ? askedBy(requestId) : undefined;
      return by !== undefined && (by.method === 'GET' || (shown.origin === 'server' && !fromWrite && by.path === reader?.path));
    });
    if (cameAgain) return null;
  }
  return { kind: 'stale', now, writer };
}

const newestOf = (reads: CellRead[]): CellRead | undefined => reads.reduce<CellRead | undefined>((newest, read) => (newest && newest.at >= read.at ? newest : read), undefined);

/** What the cell held before this moment, as far as anybody saw it. Undefined: nobody did, or the last write left a value that is not known. `writes`: newest first. */
function heldBefore(moment: number, writes: CellWrite[], reads: CellRead[]): string | null | undefined {
  const write = writes.find(({ at }) => at < moment), read = newestOf(reads.filter(({ at }) => at < moment));
  return write && (!read || write.at > read.at) ? write.stored : read?.stored;
}

const LATE = 100;                                            // ms by which a busy process may record its own result too late

/** The newest write is built on a value that another request had changed in the meantime. */
function lostUpdate(page: Page, { read }: Found, writes: CellWrite[]): Diagnosis | null {
  const { store } = page, winner = writes[0];
  if (!winner || winner.how !== 'literal' || winner.requestId === null || winner.value === undefined || !holds(winner.stored, read.stored)) return null;
  // In a page the reading and the writing of one function are requests of their own.
  const isWinners = ({ requestId }: { requestId: string | null }): boolean => requestId !== null && its.has(requestId), its = new Set(store.together(winner.requestId));
  const place = writes.findIndex((write) => !isWinners(write)), overwritten = writes[place], own = writes.slice(1, place);
  // An application with MongoDB is often a bot, which writes most of its values from events. Nobody may have read it there either.
  const isOutside = overwritten?.requestId === null, isSeenOutside = isOutside && store.looks(read.cell).some((look) => look.read.requestId === null && look.read.at >= overwritten.ranAt && look.read.at < winner.ranAt);
  if (!overwritten || (isOutside && (!read.cell.dialect || isSeenOutside)) || holds(overwritten.stored, read.stored)) return null;
  if (own.some(({ how }) => how === 'computed')) return null;                        // built on the other value by the database itself

  // What the winner's request got to know about the cell. A value that it chose itself tells it nothing.
  const readsOf = (id: string | null): CellRead[] => (id === null ? [] : readsByCell(store.reads(store.together(id)))(read.cell));
  const chosen = new Set(writes.filter((write) => isWinners(write) && write.how === 'literal').map(({ ranAt }) => ranAt));
  const known = readsOf(winner.requestId).filter(({ at, fromWrite, requestId }) => at < winner.ranAt && requestId !== null && !(fromWrite && chosen.has(at)));
  const wasThere = (one: CellRead): boolean => !isOwnUnsaved(store, one), readBefore = newestOf(known.filter((one) => !one.fromWrite && wasThere(one)));
  if (!readBefore || known.some(({ at, stored }) => at >= overwritten.at || holds(overwritten.stored, stored))) return null;

  if (overwritten.stored === undefined) {
    if (overwritten.how !== 'computed') return null;
    // Close to each other their order says little: a locked read waits for the other COMMIT, but its answer may be recorded first. The value tells whether it saw the other write.
    const others = known.filter(({ stored }) => stored !== readBefore.stored);
    const before = heldBefore(overwritten.ranAt, writes.slice(place + 1), [...page.readsOf(read.cell).filter((one) => !isWinners(one)), ...others, ...readsOf(overwritten.requestId)].filter(wasThere));
    if (overwritten.ranAt < readBefore.at + LATE && (before === undefined ? overwritten.ranAt <= readBefore.at : before !== readBefore.stored)) return null;
  }
  const wroteItBack = holds(winner.stored, readBefore.stored);
  return wroteItBack || (isNumber(winner.value) && isNumber(readBefore.value)) ? { kind: 'lost-update', winner, readBefore, overwritten } : null;
}

/** Every cause that fits what was seen, also if the history lacks something. */
function causesOf(page: Page, shown: Shown, source: Source, now: Now | null): Diagnosis[] {
  if (!('read' in source) || source.read.cell.key === null || isPlaced(source.read.cell.column) || source.read.requestId === null) return [];
  if (source.kind !== 'strong' && isAccident(page, shown, source)) return [];
  const writes = page.store.writes(source.read.cell);
  return [staleScreen(page, shown, source, writes, now), lostUpdate(page, source, writes)].filter((diagnosis) => diagnosis !== null);
}

/** A busy app drops rows. Then the page may have read the new value, and a request the one that it seems to have overwritten. */
const hasGaps = (page: Page, source: Source, cause: Diagnosis): boolean => (cause.kind === 'lost-update'
  ? page.store.together(cause.winner.requestId!).some((id) => page.store.request(id)?.incomplete) : page.lacksSince(page.store.outermost((source as Found).read.requestId!)));

/**
 * What went wrong with the value on screen, as far as the history shows it. Empty: nothing that was seen explains it, or not enough was seen.
 * The card and the X-ray both ask here. `now` null: the database was not asked.
 */
export const diagnoseValue = (page: Page, shown: Shown, source: Source, now: Now | null): Diagnosis[] => causesOf(page, shown, source, now).filter((cause) => !hasGaps(page, source, cause));
/** Whether a cause was left out because the history lacks something. */
export const isHeldBack = (page: Page, shown: Shown, source: Source, now: Now | null): boolean => causesOf(page, shown, source, now).some((cause) => hasGaps(page, source, cause));
