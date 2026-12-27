import type { AppEvent } from '../shared/protocol.js';
import type { Lang } from '../shared/text.js';
import type { Shown } from '../shared/value.js';
import { actionCardFor, cardFor, cellId, readsByCell, type Card, type Sources } from './card.js';
import { diagnoseValue, onlyReads } from './diagnose.js';
import { findSource, type Source } from './match.js';
import type { History, RequestInfo } from './store.js';

type Initiator = Extract<AppEvent, { t: 'initiator' }>;
type Writable = History & { add?(events: AppEvent[], run?: string): Promise<void> };

// What each tab sent, oldest first. The history only knows the last action, and a retry that saved after all comes without a click.
const sentBy = new WeakMap<History, Map<string, string[]>>();
const MOST_SENT = 500;

const isText = (value: unknown): value is string => typeof value === 'string';
const orNull = (value: unknown): string | null => (isText(value) ? value : null);
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Only `initiator` events: what the database did is reported by the app's process, never by a page. */
function initiators(body: unknown): Initiator[] {
  return listOf(body).flatMap((event) => {
    const { t, tab, requestId, clickId, label } = (event ?? {}) as Record<string, unknown>;
    if (t !== 'initiator' || !isText(tab) || !isText(requestId)) return [];
    return [{ t, tab, requestId, clickId: orNull(clickId), label: orNull(label)?.slice(0, 40) ?? null }];
  });
}

async function remember({ store }: Sources, events: Initiator[]): Promise<void> {
  const tabs = sentBy.get(store) ?? new Map<string, string[]>();
  sentBy.set(store, tabs);
  for (const { tab, requestId } of events) tabs.set(tab, [...(tabs.get(tab) ?? []), requestId].slice(-MOST_SENT));
  await (store as Writable).add?.(events);
}

function shownOf(value: unknown): Shown {
  const { text, locales, evidence, rowHints, rival, literal, cut } = (value ?? {}) as Record<string, unknown>;
  return { text: orNull(text) ?? '', locales: listOf(locales).filter(isText), evidence: listOf(evidence) as Shown['evidence'],
    rowHints: listOf(rowHints).filter(isText), rival: rival === true, literal: literal === true, cut: cut === true };
}

function sourceOf(shown: Shown, requestIds: string[], store: History): Source {
  const { fed, older } = store.find(shown.text, shown.locales, requestIds);
  const source = findSource(shown, fed, older, requestIds, store);
  if (source.kind !== 'cache' || source.confirmed) return source;

  // Any old request may have read this value. The one that filled the cache went to an address the page asks for too.
  const pages = new Set(requestIds.map((id) => addressOf(id, store))), cell = cellId(source.read.cell);
  const read = older.filter((other) => cellId(other.cell) === cell && other.stored === source.read.stored && other.requestId !== null && pages.has(addressOf(other.requestId, store)))
    .sort((a, b) => b.at - a.at)[0];
  return read ? { ...source, read } : source;
}

function addressOf(requestId: string, store: History): string | undefined {
  const request = store.request(requestId);
  return request && `${request.method} ${request.path}`;
}

/** What X-ray shows under every text. It does not ask the database. */
function xray(store: History, requestIds: string[], items: Shown[]): { kind: Source['kind']; stale: boolean }[] {
  const pageReads = readsByCell(store.reads(requestIds)), pageRequests = requestIds.flatMap((id) => store.request(id) ?? []);
  return items.map((shown) => {
    const source = sourceOf(shown, requestIds, store);
    if (!('read' in source) || !source.read.cell.key) return { kind: source.kind, stale: false };
    const diagnoses = diagnoseValue({ shown, source, read: source.read, writes: store.writes(source.read.cell), writerReads: [],
      pageReads: pageReads(source.read.cell), pageRequests, now: null, request: (id) => store.request(id) });
    return { kind: source.kind, stale: diagnoses.some(({ kind }) => kind === 'stale') };
  });
}

function card(sources: Sources, requestIds: string[], { shown, label, page, choice }: Record<string, unknown>, lang: Lang): Promise<Card> {
  const text = shownOf(shown);
  const source = sourceOf(text, requestIds, sources.store);
  const chosen = source.kind === 'candidates' ? source.reads.find(({ no }) => no !== undefined && no === choice) : undefined;
  return cardFor(sources, chosen ? { kind: 'weak', read: chosen, confirmed: false } : source, { requestIds, shown: text, label: orNull(label), page: orNull(page) ?? '/', lang });
}

function last(sources: Sources, tab: string, page: string, lang: Lang): ReturnType<typeof actionCardFor> {
  const { store } = sources;
  const sameClick = store.action(tab), ids = new Set(sameClick.map(({ id }) => id)), start = Math.min(...sameClick.map(({ at }) => at));
  const later = (sentBy.get(store)?.get(tab) ?? []).flatMap((id): RequestInfo[] => {
    const request = ids.has(id) ? undefined : store.request(id);
    return request && request.at > start && !onlyReads(request.method) ? [request] : [];
  });
  return actionCardFor(sources, sameClick, later, page, lang);
}

/** Answers `POST /api/<name>` from the page. An error in here becomes `{ error }` with status 200. */
export async function answerPage(collector: Sources, name: string, body: unknown): Promise<unknown> {
  if (name === 'page') return remember(collector, initiators(body));

  const asked = (body ?? {}) as Record<string, unknown>, lang: Lang = asked.lang === 'tr' ? 'tr' : 'en';
  const requestIds = listOf(asked.requestIds).filter(isText);
  if (name === 'xray') return xray(collector.store, requestIds, listOf(asked.items).map(shownOf));
  if (name === 'card') return card(collector, requestIds, asked, lang);
  if (name === 'last') return last(collector, orNull(asked.tab) ?? '', orNull(asked.page) ?? '/', lang);
  throw new Error(`Unknown request: ${name}`);
}
