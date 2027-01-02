import type { ActionCard, Card } from '../collector/card.js';
import type { Diagnosis } from '../collector/diagnose.js';
import type { RequestInfo } from '../collector/store.js';
import type { InCode } from './code.js';
import { isPlaced } from './docs.js';
import type { CellRead, CellWrite, RowKey, Scalar, Seen, Site, TableName } from './protocol.js';
import { isNotFound } from './rules.js';
import { isInPage } from './supabase.js';
import { cardTexts, texts, type Lang } from './text.js';

// Builds every sentence of the card and of the text for the AI. Runs in the page too: no `node:` import, also not through another file.

type Texts = (typeof texts)['en']['card'];
type StaleScreen = Extract<Diagnosis, { kind: 'stale' }>;
type LostUpdate = Extract<Diagnosis, { kind: 'lost-update' }>;

/** What the page draws, from top to bottom. */
export interface CardView {
  title: string;
  lines: { name: string; text: string }[];                                              // "Source", "Read", "Written", ...
  list: { title: string; rows: { text: string; choice: number | null }[] } | null;      // choice: a click on this row sends it back as `choice`
  notes: string[];                                                                      // what the tool could not see
  causes: { title: string; text: string[] }[];                                          // the likely causes, a line for each sentence
  hints?: { title: string; text: string[] }[];                                          // in the same form, what is no cause
}

/** Stands in place of a value that must not be shown. */
export const HIDDEN = '•••';

export function oneLine(text: string, longest = 200): string {
  const letters = [...text.replace(/\s+/g, ' ').trim()];
  return letters.length > longest ? `${letters.slice(0, longest - 1).join('')}…` : letters.join('');
}

/** How `changedFiles` names a file: one request may have run it before the change, the next one after it. */
export const fileOfRequest = (requestId: string | null, file: string): string => `${requestId} ${file}`;

const valueText = (value: Scalar, longest?: number): string => (value === '' ? '""' : oneLine(String(value), longest));
/** On the card a long value would push the cause out of sight. */
const ON_CARD = 60;
const shortText = (value: Scalar): string => valueText(value, ON_CARD);
const tableText = ({ schema, table, dialect }: TableName): string => (schema === 'public' || schema === 'main' || dialect ? table : `${schema}.${table}`);
const route = ({ method, path }: Pick<RequestInfo, 'method' | 'path'>): string => `${method} ${path}`;

function writeText({ how, value }: CellWrite, t: Texts, longest?: number): string {
  if (how === 'deleted') return t.deleted;
  return value === undefined ? t.unknownValue : valueText(value, longest);
}

function placeText({ requestId, site }: Pick<Seen, 'requestId' | 'site'>, changedFiles: string[], t: Texts): string | null {
  if (!site) return null;
  const place = `${site.file}:${site.line}`;
  return changedFiles.includes(fileOfRequest(requestId, site.file)) ? `${place} ${t.fileChanged}` : place;
}

/** The request that read these, and its lines of code. */
const readText = (card: Card, { requestId }: CellRead, sites: Seen['site'][], t: Texts): string =>
  [requestText(card, requestId, t), ...sites.flatMap((site) => placeText({ requestId, site }, card.changedFiles, t) ?? [])].join(', ');

export function agoText(at: number, now: number, t: Texts): string {
  const seconds = Math.round((now - at) / 1000);
  if (seconds < 1) return t.justNow;
  if (seconds < 60) return t.secondsAgo(seconds);
  return seconds < 3600 ? t.minutesAgo(Math.floor(seconds / 60)) : t.hoursAgo(Math.floor(seconds / 3600));
}

/** What was read before the value on screen, and with which request. */
const beforeText = (card: Card, before: CellRead, longest: number, t: Texts): (string | null)[] =>
  [valueText(before.value, longest), before.requestId === null ? t.readOutside : t.readWith(requestText(card, before.requestId, t)), placeText(before, card.changedFiles, t)];

/** The method and path of a request. */
function requestText({ requests }: Card, requestId: string | null, t: Texts): string {
  if (requestId === null) return t.outside;
  const request = requests[requestId];
  return request ? route(request) : t.unknownRequest;
}

/** The button that was clicked, else the method and path. */
function whoText(card: Card, requestId: string | null, t: Texts): string {
  const label = requestId === null ? null : card.requests[requestId]?.label;
  return label ? `"${label}"` : requestText(card, requestId, t);
}

function whoAndWhere(card: Card, seen: Seen, t: Texts): string {
  const who = whoText(card, seen.requestId, t), request = requestText(card, seen.requestId, t);
  const place = placeText(seen, card.changedFiles, t) ?? (request === who ? null : request);
  return place ? `${who}, ${place}` : who;
}

// ---- The current value

/** The write that may have changed the value: its table, its row or its effect is not known. */
function suspectText(card: Card, t: Texts): string {
  const suspect = card.suspect!;
  const place = placeText(suspect, card.changedFiles, t) ?? (suspect.requestId === null ? null : requestText(card, suspect.requestId, t));
  return suspect.isCall ? t.calledFunction(place) : suspect.table === null ? t.unknownTable(place) : suspect.key ? t.unknownChange(place) : t.unknownRow(place);
}

/** What the current value says about changes that the history does not explain. */
function unseenText(card: Card, t: Texts, longest?: number): string | null {
  const { now, unseen } = card;
  if (now === null) return null;
  if ('error' in now) return t.cannotRead;
  const state = 'gone' in now ? t.gone : t.current(valueText(now.stored, longest));
  if (unseen === 'no') return 'gone' in now || card.neverSaved ? state : null;
  return `${state} ${unseen === 'yes' ? t.unseen : suspectText(card, t)}`;
}

// ---- Rows that were read, when there is no single source

/** These reads row by row, every column once. Without a key only a repeated column shows where the next row begins. */
export function rowsOf(reads: CellRead[]): CellRead[][] {
  const rows: CellRead[][] = [], open = new Map<string, CellRead[]>();
  for (const read of reads) {
    const { db, schema, table, key, column } = read.cell, known = key && !Object.values(key).includes(HIDDEN);
    const id = JSON.stringify([db, schema, table, known ? Object.entries(key).sort() : [read.requestId, read.at]]);
    const row = open.get(id), repeated = row?.some((other) => other.cell.column === column);
    if (row && !repeated) row.push(read);
    if (row && (!repeated || known)) continue;
    rows.push([read]);
    open.set(id, rows.at(-1)!);
  }
  return rows;
}

/** `keyValue` and `value` decide what of another row may be written down. */
function rowTexts(reads: CellRead[], t: Texts, keyValue: (value: string, column: string) => string, value: (value: Scalar) => string): string[] {
  return rowsOf(reads).map((cells) => {
    const { cell } = cells[0]!;
    return `${tableText(cell)}, ${keyText(cell.key, t, keyValue)}: ${cells.map((read) => `${read.cell.column} = ${value(read.value)}`).join(', ')}`;
  });
}

const keyText = (key: RowKey | null, t: Texts, value: (value: string, column: string) => string = (part) => valueText(part)): string =>
  key ? Object.entries(key).map(([column, part]) => `${column} = ${value(part, column)}`).join(', ') : t.rowUnknown;

// Phone and card numbers are in columns of text and of numbers, so of both the long ones stay out too.
const NUMBER_OR_DATE = /^(-?(0|[1-9]\d{0,8})(\.\d+)?|\d{4}-\d\d-\d\d([T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d(:?\d\d)?)?)?)$/;
const PLAIN_ID = /^(\d{1,9}|[\da-f]{24}|[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12})$/i;
const GENERATED_ID = /^(?=.*\d)(c[\da-z]{24}|[a-z][\da-z]{23}|[0-7][\dA-HJKMNP-TV-Z]{25}|\d{17,20}|[\w-]{21})$/;       // cuid, cuid2, ulid, a snowflake as on Discord, nanoid

/** Of other rows only short numbers, dates and true or false leave this computer. */
const withoutTexts = (value: Scalar): string => (value === null || typeof value === 'boolean' || value === HIDDEN || NUMBER_OR_DATE.test(String(value)) ? valueText(value) : '…');
/** A user name can be as long as a generated id. So the column has to be called like one, too. */
const onlyIds = (value: string, column: string): string => (value === HIDDEN || PLAIN_ID.test(value) || (/id$/i.test(column) && GENERATED_ID.test(value)) ? value : '…');

// ---- The causes

/** The names of the two requests of a lost write. If they are the same, the other one is called "another". */
function twoNames({ winner, overwritten }: LostUpdate, forms: ((id: string) => string)[], another: (name: string) => string, outside: string): [string, string] {
  for (const form of forms) {
    const names: [string, string] = [form(winner.requestId!), overwritten.requestId === null ? outside : form(overwritten.requestId)];
    if (names[0] !== names[1]) return names;
  }
  const name = forms[0]!(winner.requestId!);
  return [name, another(name)];
}

const knownValue = (write: CellWrite, t: Texts, longest?: number): string | null => (write.value === undefined ? null : writeText(write, t, longest));

function staleOnCard({ now, writer }: StaleScreen, t: Texts): string[] {
  const gone = now && 'gone' in now, known = now && 'stored' in now;
  if (gone || (!known && writer?.how === 'deleted')) return [`${t.deletedAfter} ${t.stillOld}`];
  return [`${t.changedAfter(known ? shortText(now.stored) : writer && knownValue(writer, t, ON_CARD))} ${t.stillOld}`];
}

function lostOnCard(card: Card, lost: LostUpdate, t: Texts): string[] {
  const [winner, other] = twoNames(lost, [(id) => whoText(card, id, t), (id) => requestText(card, id, t)], t.another, t.outsideOther);
  return [t.readThenOther(winner, shortText(lost.readBefore.value), other, knownValue(lost.overwritten, t, ON_CARD)),
    t.wroteUnseen(winner, writeText(lost.winner, t, ON_CARD))];
}

function staleInPrompt(card: Card, { now, writer }: StaleScreen, t: Texts): string {
  const read = (card.source as { read: CellRead }).read, from = requestText(card, read.requestId, t);
  const parts = [read.fromWrite ? t.pageGot(from) : t.pageRead(from)];
  if (writer) {
    const by = writer.requestId === null ? t.outsideCode : requestText(card, writer.requestId, t);
    parts.push(writer.how === 'deleted' ? t.thenDeleted(by) : t.thenWrote(by, knownValue(writer, t)));
    // Not as what this write left: another one may have come after it.
    if (writer.how !== 'deleted' && writer.value === undefined && now && 'stored' in now && card.unseen === 'no') parts.push(t.current(valueText(now.stored)));
  } else if (now && 'gone' in now) parts.push(card.unseen === 'yes' ? t.goneUnseen : card.unseen === 'maybe' ? `${t.gone} ${suspectText(card, t)}.` : t.gone);
  else if (now && 'stored' in now) {
    const value = valueText(now.stored);
    parts.push(card.unseen === 'yes' ? t.currentUnseen(value) : card.unseen === 'maybe' ? `${t.current(value)} ${suspectText(card, t)}.` : t.current(value));
  }
  return `${t.cause(t.stale)}. ${[...parts, t.stillOld].join(' ')}`;
}

function lostInPrompt(card: Card, lost: LostUpdate, t: Texts): string {
  const path = (id: string): string => card.requests[id]?.path ?? t.unknownRequest;
  const [winner, other] = twoNames(lost, [path, (id) => requestText(card, id, t)], t.anotherRequest, t.outsideOther);
  return `${t.cause(t.lostUpdate)}. ${t.overwrote(winner, other, knownValue(lost.overwritten, t))}`;
}

// ---- A value that stands in the code

const siteText = ({ file, line }: Site): string => `${file}:${line}`;
const sitesText = ({ others, more }: InCode, t: Texts): string => [...others.map(siteText), ...(more ? [t.morePlaces(more)] : [])].join(', ');

const codeSource = ({ how, exact, isNumber, form, count }: InCode, t: Texts): string => (how === 'hand' ? t.byHand + (exact ? '' : ` (${t.possible})`)
  : how === 'constant' ? t.constant(isNumber, form) + (exact ? '' : ` (${t.possible})`) : count === null ? t.maybeComputed : t.computedFrom(isNumber, count));

/** `all`: the text for the AI has more of it than the card. */
function codeLines(inCode: InCode, t: Texts, all: boolean, source: Card['source']): CardView['lines'] {
  const { how, site, shownAt, givenBy, written } = inCode;
  // A row whose key the number is stays said beside the line that shows it.
  const lines = [{ name: t.source, text: how === 'computed' && 'place' in source && source.place ? t.countOr(rowText(source.place), source.place.cell.column) : codeSource(inCode, t) }];
  if (site) lines.push({ name: t.place, text: siteText(site) });
  if (shownAt) lines.push({ name: t.shownBy, text: siteText(shownAt) });
  if (givenBy && (all || how === 'computed')) lines.push({ name: t.givenBy, text: siteText(givenBy) });
  if (written && (all || how !== 'constant')) lines.push({ name: t.inCode, text: written });
  return lines;
}

type Hints = NonNullable<CardView['hints']>;
function codeHints(card: Card, inCode: InCode, t: Texts): Hints {
  const { how, exact, isNumber, form, name, others, more } = inCode, hints: Hints = [];
  if (form !== null) hints.push({ title: t.looksDifferent, text: [t.writtenAs(form, oneLine(card.text, ON_CARD))] });
  if (how === 'computed') hints.push({ title: t.unseenSum, text: [t.lookFor(name)] });
  else if (others.length) hints.push({ title: t.alsoAt(isNumber, others.length + more), text: [`${sitesText(inCode, t)}. ${exact ? t.notThese : t.orThese}`] });
  return hints;
}

// ---- The card

const isSingle = (source: Card['source']): boolean => source.kind === 'candidates' && source.reads.length === 1;

/** A key or a position that has the number, in a few words: "orders 1042". */
const rowText = ({ cell: { key, ...table } }: CellRead): string => [tableText(table), Object.entries(key ?? {}).map(([column, value]) => onlyIds(value, column)).join(', ')].join(' ').trim();

/** A developer of Python is told of the libraries of Python. */
const noQueryText = (onlyPython: true | undefined, t: Texts): string => (onlyPython ? t.noQueryPython : t.noQuery);
const sourceText = ({ source, older, noQuery, onlyPython, unwatched }: Card, t: Texts): string => (older ? t.startedLater : unwatched ? `${t.unwatched} ${t.startToo}` : noQuery ? noQueryText(onlyPython, t) : isSingle(source) ? t.candidate : 'place' in source && source.place ? t.countOr(rowText(source.place), source.place.cell.column) : t[source.kind]);

/** The newest line of code that queried the database in this request. */
export const newestQuery = ({ id, at, queries }: RequestInfo): Seen => ({ requestId: id, site: queries.filter((site) => site !== null).at(-1) ?? null, at });

/** Whether the card speaks of MongoDB. */
const isInDocuments = ({ source, readRows }: Card): boolean =>
  [...('read' in source ? [source.read] : 'reads' in source ? source.reads : source.place ? [source.place] : readRows)].some(({ cell }) => cell.dialect !== undefined);

/** Whether only the page can look into the database that the value is from. */
const isOfPage = ({ source }: Card): boolean => 'read' in source && isInPage(source.read.cell.db);

/** Whether the history of this cell means anything: a row that is known, and no element of a list that is only known by its place. */
export const hasHistory = ({ key, column }: CellRead['cell']): boolean => key !== null && !isPlaced(column);

/** What can be said of an element that is only known by its place. */
/** The value that was read, where the screen has fewer of its decimals. A hidden one is a text, and stays hidden. */
const roundedNote = ({ rounded }: Card, { value }: CellRead, t: Texts): string[] => (rounded && typeof value === 'number' ? [t.rounded(String(value))] : []);

function elementNotes(card: Card, { cell }: CellRead, lang: Lang, now: number | null, t: Texts): string[] {
  if (cell.key === null || !isPlaced(cell.column)) return [];
  const { element } = texts[lang], { suspect } = card;
  return [element.noId, ...(suspect ? [element.listWritten(now === null ? requestText(card, suspect.requestId, t) : agoText(suspect.at, now, t), now === null ? placeText(suspect, card.changedFiles, t) ?? t.notSeen : whoAndWhere(card, suspect, t))] : [])];
}

/** Whether the value may still come from what the page read. */
const isOpen = (inCode: InCode | null): boolean => !inCode || inCode.how === 'computed';

export function cardView(card: Card, lang: Lang, now = Date.now()): CardView {
  const t = cardTexts(lang, isInDocuments(card), isOfPage(card));
  const { source } = card;
  const lines: CardView['lines'] = [], notes: string[] = [], causes: CardView['causes'] = [], hints: Hints = [], { inCode } = card;
  let list: CardView['list'] = null;
  const line = (name: string, ...parts: (string | null)[]): void => { lines.push({ name, text: parts.filter((part) => part !== null).join(', ') }); };

  if ('read' in source) {
    const { cell } = source.read;
    line(t.source, `${t.cell(tableText(cell), keyText(cell.key, t, shortText), cell.column)} (${t[source.kind]})`);
    if (card.read) line(t.read, agoText(card.read.at, now, t), readText(card, card.read, card.readAt, t));
    if (hasHistory(cell)) {
      const writer = card.writerSeen ? card.writes[0] : undefined, { before } = card;
      if (writer) line(t.written, agoText(writer.at, now, t), whoAndWhere(card, writer, t));
      else line(t.written, missing(card, t) ?? t.notSeen);
      if (before) line(t.before, ...('how' in before ? [writeText(before, t, ON_CARD), whoAndWhere(card, before, t)] : beforeText(card, before, ON_CARD, t)));
      for (const write of card.later) line(t.then, writeText(write, t, ON_CARD), agoText(write.at, now, t), whoAndWhere(card, write, t));
    }
    const unseen = unseenText(card, t, ON_CARD);
    const said = card.now && 'gone' in card.now && card.unseen === 'no' && card.diagnoses.some(({ kind }) => kind === 'stale');
    // The note on rounding first: behind a value of now, its "it" would be read as that one.
    notes.push(...roundedNote(card, source.read, t));
    if (unseen && !said) notes.push(unseen);
    notes.push(...elementNotes(card, source.read, lang, now, t));
    if (card.hasGaps) notes.push(t.hasGaps);
  } else {
    if (inCode) {
      lines.push(...codeLines(inCode, t, false, source));
      hints.push(...codeHints(card, inCode, t));
      if (card.noQuery && inCode.how === 'computed') notes.push(noQueryText(card.onlyPython, t));
    } else line(t.source, sourceText(card, t));
    if (source.kind === 'computed' && isOpen(inCode)) {
      const request = card.requests[source.requestId];
      line(t.request, requestText(card, source.requestId, t), request ? placeText(newestQuery(request), card.changedFiles, t) : null);
    }
    if (source.kind === 'candidates') {
      list = { title: isSingle(source) ? t.pickIt : t.pick, rows: source.reads.map(({ cell, no }) => ({ text: t.cell(tableText(cell), keyText(cell.key, t, shortText), cell.column), choice: no ?? null })) };
    } else if (card.readRows.length && isOpen(inCode)) {
      list = { title: t.rowsRead, rows: rowTexts(card.readRows, t, shortText, shortText).map((text) => ({ text, choice: null })) };
    }
    if (card.truncated && isOpen(inCode)) notes.push(card.incomplete ? t.incomplete : card.blind ? t.blind : t.truncated);
  }
  for (const diagnosis of card.diagnoses) {
    if (diagnosis.kind === 'stale') causes.push({ title: t.cause(t.stale), text: staleOnCard(diagnosis, t) });
    if (diagnosis.kind === 'lost-update') causes.push({ title: t.cause(t.lostUpdate), text: lostOnCard(card, diagnosis, t) });
  }
  return { title: t.title(oneLine(card.text, ON_CARD)), lines, list, notes, causes, ...(hints.length && { hints }) };
}

/** The history as a table: value, request, line of code. */
function historyText(card: Card, read: CellRead, t: Texts): string[] {
  const { later, writes, writerSeen, before, diagnoses } = card;
  const lost = diagnoses.find((diagnosis) => diagnosis.kind === 'lost-update');
  const isWinner = ({ at, ranAt, requestId }: CellWrite): boolean => at === lost?.winner.at && ranAt === lost.winner.ranAt && requestId === lost.winner.requestId;
  const row = (write: CellWrite): string[] => {
    const place = placeText(write, card.changedFiles, t) ?? '';
    if (!lost || !isWinner(write)) return [writeText(write, t, 40), requestText(card, write.requestId, t), place];
    const { site, value } = lost.readBefore;
    // In the same file as the write, the name of the file is enough. Not for Python, whose AI text gives the path as the card does.
    const readAt = site && site.file === write.site?.file && !/\.py$/i.test(site.file) ? { ...lost.readBefore, site: { ...site, file: site.file.split('/').at(-1)! } } : lost.readBefore;
    return [writeText(write, t, 40), requestText(card, write.requestId, t), place, t.hadRead(valueText(value), placeText(readAt, card.changedFiles, t))];
  };
  const rows = [...later.map(row), ...(writerSeen ? [] : [[valueText(read.value, 40), missing(card, t) ?? t.writerUnseen]]), ...writes.map(row)];
  if (before && !('how' in before)) rows.splice(later.length + 1, 0, beforeText(card, before, 40, t).map((part) => part ?? ''));
  const widths = [0, 1, 2].map((column) => Math.max(...rows.map((cells) => (cells.length > 2 || column === 0 ? cells[column]!.length : 0))));
  return rows.map((cells) => `  ${cells.map((cell, column) => cell.padEnd((widths[column] ?? 0) + 2)).join('')}`.trimEnd());
}

/** Why a write may be missing that the history should have. */
const missing = (card: Card, t: Texts): string | undefined => (card.forgotWrites ? t.forgotWrites : card.unreadWrites ? t.unreadWrites : undefined);

/** The text that is copied for an AI. */
export function cardPrompt(card: Card, lang: Lang): string {
  const t = cardTexts(lang, isInDocuments(card), isOfPage(card));
  const { source, diagnoses, inCode } = card;
  const lines = [t.onScreen(oneLine(card.text), card.page, card.label && oneLine(card.label, ON_CARD))];

  if ('read' in source) {
    const { cell } = source.read;
    lines.push(`${t.source}: ${tableText(cell)}.${cell.column}, ${keyText(cell.key, t)} (${t[source.kind]})`);
    if (card.read) lines.push(`${t.read}: ${readText(card, card.read, card.readAt, t)}`);
    if (hasHistory(cell)) {
      if (card.writes.length || card.later.length || card.before) lines.push(t.history, ...historyText(card, source.read, t));
      else lines.push(missing(card, t) ?? t.noHistory);
    }
    const unseen = unseenText(card, t);
    const said = diagnoses.some((diagnosis) => diagnosis.kind === 'stale' && diagnosis.writer === null);
    lines.push(...roundedNote(card, source.read, t));
    if (unseen && !said) lines.push(unseen);
    lines.push(...elementNotes(card, source.read, lang, null, t));
    if (card.hasGaps) lines.push(t.hasGaps);
  } else {
    if (inCode) {
      lines.push(...codeLines(inCode, t, true, source).map(({ name, text }) => `${name}: ${text}`));
      if (inCode.how === 'computed') lines.push(...(card.noQuery ? [noQueryText(card.onlyPython, t)] : []), t.lookFor(inCode.name));
      else if (inCode.others.length) lines.push(`${(inCode.exact ? t.elsewhereToo : t.elsewhereOr)(inCode.isNumber)}: ${sitesText(inCode, t)}`);
    } else lines.push(`${t.source}: ${sourceText(card, t)}`);
    if (!isOpen(inCode)) return [...lines, inCode!.exact ? t.changeHere : t.confirmPlace].join('\n');
    if (source.kind === 'computed') {
      const request = card.requests[source.requestId], place = request && placeText(newestQuery(request), card.changedFiles, t);
      lines.push(`${t.request}: ${requestText(card, source.requestId, t)}${place ? `, ${place}` : ''}`);
    } else lines.push(...new Set(card.readRows.map((read) => `${t.read}: ${readText(card, read, [read.site], t)}`)));
    const rows = source.kind === 'candidates' ? source.reads.map(({ cell }) => `${tableText(cell)}.${cell.column}, ${keyText(cell.key, t, onlyIds)}`)
      : rowTexts(card.readRows, t, onlyIds, withoutTexts);
    if (rows.length) lines.push(`${t.rowsRead}:`, ...rows.map((row) => `  ${row}`));
    if (card.truncated) lines.push(card.incomplete ? t.incomplete : card.blind ? t.blind : t.truncated);
  }
  for (const diagnosis of diagnoses) {
    if (diagnosis.kind === 'stale') lines.push(staleInPrompt(card, diagnosis, t));
    if (diagnosis.kind === 'lost-update') lines.push(lostInPrompt(card, diagnosis, t));
  }
  return [...lines, diagnoses.length ? t.confirmCause : t.findCause].join('\n');
}

// ---- The last action

type Action = Pick<ActionCard, 'request' | 'others' | 'more' | 'diagnosis' | 'changedFiles' | 'noQuery' | 'hasGaps'>;

/** Whether all that this request wrote, or tried to, stands in MongoDB. */
function textsOf({ wrote, tableWrites }: RequestInfo, lang: Lang): Texts {
  const tables = [...wrote, ...tableWrites].map(({ table }) => table);
  return cardTexts(lang, tables.length > 0 && tables.every((table) => table?.dialect !== undefined));
}

function actionName(request: Pick<RequestInfo, 'method' | 'path' | 'label'>): string {
  return request.label ? `"${request.label}", ${route(request)}` : route(request);
}

const hasFailedWrite = ({ errors }: RequestInfo): boolean => errors.some(({ write, code }) => write && !isNotFound(code));

/** Its own work shows no write, and it went on to a server that runs without the tool. */
const isElsewhere = (request: RequestInfo): boolean =>
  request.unwatched && request.status !== null && !request.writes && !request.rolledBack && !request.tableWrites.length && !hasFailedWrite(request);

function endingText(request: RequestInfo, noQuery: boolean, t: Texts): string {
  const { status, writes, rolledBack, tableWrites, incomplete } = request;
  if (status === null) return t.running;
  if (isElsewhere(request)) return t.elsewhere;
  if (writes > 0) return t.writesSeen(writes);
  if (incomplete) return t.partlySeen;
  if (rolledBack) return t.rolledBack;
  if (hasFailedWrite(request)) return status < 400 ? t.writeFailed : t.writesSeen(0);
  if (tableWrites.some(({ rows }) => rows === 0)) return t.noRows;
  if (request.blind && request.unanswered && status < 400) return t.inFunction;
  return noQuery ? t.cannotSee : t.writesSeen(0);
}

/** `"Save", POST /api/items, 500, no write seen` */
export function actionLine(request: RequestInfo, lang: Lang, noQuery = false): string {
  return [actionName(request), request.status, endingText(request, noQuery, textsOf(request, lang))].filter((part) => part !== null).join(', ');
}

/** The same for a request without an answer. Only the page knows that its click led to it: `"Save", POST /api/items, still running` */
export function openLine(request: Pick<RequestInfo, 'method' | 'path' | 'label'> & { running: boolean }, lang: Lang): string {
  const { card, page } = texts[lang];
  return `${actionName(request)}, ${request.running ? card.running : page.noAnswer}`;
}

function notSavedText({ request, diagnosis, changedFiles }: Action, t: Texts): string {
  const place = (site: Seen['site']): string | null => placeText({ requestId: request.id, site }, changedFiles, t);
  const { reason, partly } = diagnosis as Extract<Diagnosis, { kind: 'not-saved' }>, who = partly ? route(request) : t.theRequest;
  // A request ends with an error at its last write. The ones before it may have had nothing to change.
  const status = request.status!, unchanged = request.tableWrites.filter(({ rows, zeroIsFine }) => rows === 0 && !zeroIsFine).at(reason === 'error' ? -1 : 0);
  const why = reason === 'rejected' ? t.itsWriteFailed(who, status)
    : reason !== 'zero-rows' && request.rolledBack ? t.itsWriteRolledBack(who, status, place(request.rolledBack)!)
    : unchanged && (reason === 'zero-rows' || !hasFailedWrite(request)) ? t.itsWriteChangedNothing(place(unchanged.site)) : t.itsWriteNotSeen(who, status);
  return `${partly ? t.partlySaved : t.notSaved}: ${why}`;
}

/** Why the database may have left the row as it was, although it found no fault. */
const ruleText = ({ request: { rule }, diagnosis }: Action, t: Texts): string[] => (diagnosis && rule ? [rule === 'there' ? t.ruleHere : t.ruleMaybe] : []);

/** The first failed write explains the others: they only say that the transaction is over. */
function errorText({ request, changedFiles }: Action, t: Texts): string | null {
  const error = request.errors.find(({ write }) => write) ?? request.errors[0];
  return error ? t.databaseError(error.message, placeText({ requestId: request.id, site: error.site }, changedFiles, t)) : null;
}

/** Every table that the action wrote, with the line that did. */
const wroteTexts = ({ request, changedFiles }: Action, lang: Lang, t: Texts): string[] => request.wrote.map(({ table, site }) =>
  [table ? cardTexts(lang, table.dialect !== undefined).tableNamed(tableText(table)) : t.tableUnknown, placeText({ requestId: request.id, site }, changedFiles, t)].filter((part) => part !== null).join(', '));

/** What the same click sent besides. */
const otherLine = (request: RequestInfo, noQuery: boolean, lang: Lang): string => actionLine({ ...request, label: null }, lang, noQuery);

/** The last action in the form of the card. */
export function actionView(action: ActionCard, lang: Lang): CardView {
  const t = textsOf(action.request, lang), error = errorText(action, t);
  const linesOf = (request: RequestInfo): CardView['lines'] => wroteTexts({ ...action, request }, lang, t).map((text) => ({ name: t.wroteTo, text }));
  const lines = [...linesOf(action.request), ...action.others.flatMap((other) => [{ name: t.sameClick, text: otherLine(other, action.noQuery, lang) }, ...linesOf(other)])];
  if (action.more) lines.push({ name: t.sameClick, text: t.moreRequests(action.more) });
  const view: CardView = { title: actionLine(action.request, lang, action.noQuery), lines, list: null, notes: [], causes: [] };
  if (action.diagnosis) view.causes.push({ title: notSavedText(action, t), text: [...(error ? [error] : []), ...ruleText(action, t)] });
  else if (error) view.notes.push(error);
  for (const request of action.others) {
    const its = errorText({ ...action, request }, t);
    if (its) view.notes.push(`${route(request)}: ${its}`);
  }
  if (isElsewhere(action.request)) view.notes.push(`${t.wentOn} ${t.startToo}`);
  if (action.hasGaps) view.notes.push(t.hasGaps);
  return view;
}

export function actionPrompt(action: Action, page: string | null, lang: Lang): string {
  const { request, diagnosis } = action, t = textsOf(request, lang);
  const factsOf = (one: RequestInfo): string[] => {
    const error = errorText({ ...action, request: one }, t);
    return [...wroteTexts({ ...action, request: one }, lang, t).map((text) => `${t.wroteTo}: ${text}`), ...(error ? [error] : [])];
  };
  return [t.lastAction(`${actionName(request)}, ${request.status ?? t.running}`, page),
    diagnosis ? [notSavedText(action, t), ...ruleText(action, t)].join(' ') : isElsewhere(request) ? `${t.wentOn} ${t.startToo}` : t.result(endingText(request, action.noQuery, t)),
    ...factsOf(request),
    ...action.others.flatMap((other) => [`${t.sameClick}: ${otherLine(other, action.noQuery, lang)}`, ...factsOf(other)]),
    ...(action.more ? [`${t.sameClick}: ${t.moreRequests(action.more)}`] : []),
    ...(action.hasGaps ? [t.hasGaps] : []),
    diagnosis ? t.confirmCause : t.findCause].join('\n');
}
