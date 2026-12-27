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
const MOST_SENT = 500, MOST_TABS = 100;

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
  for (const { tab, requestId } of events) {
    const sent = [...(tabs.get(tab) ?? []), requestId].slice(-MOST_SENT);
    tabs.delete(tab);                                        // to the end: the tab that was used last is forgotten last
    tabs.set(tab, sent);
  }
  for (const tab of [...tabs.keys()].slice(0, -MOST_TABS)) tabs.delete(tab);
  await (store as Writable).add?.(events);
}

function shownOf(value: unknown): Shown {
  const { text, locales, evidence, rowHints, rival, literal, cut, origin } = (value ?? {}) as Record<string, unknown>;
  return { text: orNull(text) ?? '', locales: listOf(locales).filter(isText), evidence: listOf(evidence) as Shown['evidence'],
    rowHints: listOf(rowHints).filter(isText), rival: rival === true, literal: literal === true, cut: cut === true,
    origin: origin === 'server' || origin === null ? origin : 'state' };   // not told: nothing speaks against a state
}

/** The page that asks. */
interface Page { store: History; requestIds: string[]; requests: RequestInfo[] }
type Found = ReturnType<History['find']>;

const lookUp = (shown: Shown, { store, requestIds }: Page): Found => store.find(shown.text, shown.locales, requestIds);
const addressOf = (request: RequestInfo | undefined): string | undefined => request && `${request.method} ${request.path}`;

function sourceOf(shown: Shown, page: Page, { fed, older }: Found): Source {
  const { store, requestIds, requests } = page;
  const source = findSource(shown, fed, older, requestIds, store);
  if (source.kind !== 'cache' || source.confirmed) return source;

  // Any old request may have read this value. The one that filled the cache went to an address the page asks for too.
  const addresses = new Set(requests.map(addressOf)), cell = cellId(source.read.cell);
  const read = older.filter((other) => cellId(other.cell) === cell && other.stored === source.read.stored && other.requestId !== null && addresses.has(addressOf(store.request(other.requestId))))
    .sort((a, b) => b.at - a.at)[0];
  return read ? { ...source, read } : source;
}

/** Answers equal questions once: a long list repeats its texts, and one lookup can take milliseconds. */
function once<Q, A>(answer: (question: Q) => A, nameOf: (question: Q) => string): (question: Q) => A {
  const answers = new Map<string, A>();
  return (question) => {
    const name = nameOf(question);
    if (!answers.has(name)) answers.set(name, answer(question));
    return answers.get(name)!;
  };
}

/** What X-ray shows under every text. It does not ask the database. */
function xray(page: Page, items: Shown[]): { kind: Source['kind']; stale: boolean }[] {
  const { store, requestIds, requests } = page, pageReads = readsByCell(store.reads(requestIds));
  const found = once((shown: Shown) => lookUp(shown, page), ({ text, locales }) => JSON.stringify([text, locales]));
  const mark = once((shown: Shown) => {
    const source = sourceOf(shown, page, found(shown));
    if (!('read' in source) || !source.read.cell.key) return { kind: source.kind, stale: false };
    const diagnoses = diagnoseValue({ shown, source, read: source.read, writes: store.writes(source.read.cell), writerReads: [],
      pageReads: pageReads(source.read.cell), pageRequests: requests, now: null, request: (id) => store.request(id) });
    return { kind: source.kind, stale: diagnoses.some(({ kind }) => kind === 'stale') };
  }, (shown) => JSON.stringify(shown));
  return items.map((shown) => mark(shown));
}

function card(sources: Sources, page: Page, { shown, label, page: address, choice }: Record<string, unknown>, lang: Lang): Promise<Card> {
  const text = shownOf(shown), source = sourceOf(text, page, lookUp(text, page));
  const chosen = source.kind === 'candidates' ? source.reads.find(({ no }) => no !== undefined && no === choice) : undefined;
  return cardFor(sources, chosen ? { kind: 'weak', read: chosen, confirmed: false } : source,
    { requestIds: page.requestIds, shown: text, label: orNull(label), page: orNull(address) ?? '/', lang });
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
  const { store } = collector, requestIds = listOf(asked.requestIds).filter(isText);
  const page: Page = { store, requestIds, requests: requestIds.flatMap((id) => store.request(id) ?? []) };
  if (name === 'xray') return xray(page, listOf(asked.items).map(shownOf));
  if (name === 'card') return card(collector, page, asked, lang);
  if (name === 'last') return last(collector, orNull(asked.tab) ?? '', orNull(asked.page) ?? '/', lang);
  throw new Error(`Unknown request: ${name}`);
}
