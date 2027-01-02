import { MOST_HINTS, type CodeHint } from '../shared/code.js';
import type { AppEvent, Scalar } from '../shared/protocol.js';
import { onlyReads } from '../shared/rules.js';
import type { Lang } from '../shared/text.js';
import type { Shown } from '../shared/value.js';
import { actionCardFor, cardFor, type Card, type Sources } from './card.js';
import { cellId, diagnoseValue, pageOf, type Page } from './diagnose.js';
import { findInCode } from './in-code.js';
import { evidenceOf, isAmong, keepCard, lastCards, type AiAnswer, type AiQuestion, type Evidence } from './evidence.js';
import { findSource, type Source } from './match.js';
import { lookFor, nowOf, takeCalls } from './supabase.js';
import { isInPage, type Look } from '../shared/supabase.js';
import type { History, RequestInfo } from './store.js';

type Initiator = Extract<AppEvent, { t: 'initiator' }>;
type Writable = History & { add?(events: AppEvent[], run?: string): Promise<void> };
/** The card, and where the page has to look for the value now, if only the page can: then it asks again with what it found. */
type Answered = Card & { look?: Look };

// What each tab sent, oldest first. The history only knows the last action, and a retry that saved after all comes without a click.
const sentBy = new WeakMap<History, Map<string, string[]>>();
const MOST_SENT = 500, MOST_TABS = 100;

const isText = (value: unknown): value is string => typeof value === 'string';
const orNull = (value: unknown): string | null => (isText(value) ? value : null);
const LABEL = 200, ADDRESS = 2_000;                          // letters: longer than anything the script in the page sends
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const isScalar = (value: unknown): value is Scalar => value === null || /^(?:string|number|boolean)$/.test(typeof value);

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
  const { text, locales, evidence, rowHints, rival, literal, sentence, cut, origin, held, single, beside, row, called } = (value ?? {}) as Record<string, unknown>;
  return { text: orNull(text) ?? '', locales: listOf(locales).filter(isText), evidence: listOf(evidence) as Shown['evidence'],
    rowHints: listOf(rowHints).filter(isText), rival: rival === true, literal: literal === true, sentence: sentence === true, cut: cut === true,
    origin: origin === 'server' || origin === null ? origin : 'state',     // not told: nothing speaks against a state
    held: listOf(held).filter(isScalar), single: single === true, beside: listOf(beside).map((texts) => listOf(texts).filter(isText)),
    called: listOf(called).filter(isText), row: listOf(row).map((texts) => listOf(texts).filter(isText)) };
}

/** What the page knows about the element, or null if it did not tell. */
function codeHintOf(value: unknown): CodeHint | null {
  const { text, tag, id, classes, nth, of, places } = (value ?? {}) as Record<string, unknown>;
  if (!isText(text) || !isText(tag)) return null;
  const count = (one: unknown): number | undefined => (Number.isSafeInteger(one) && (one as number) >= 0 ? one as number : undefined);
  return { text: text.slice(0, 1_000), tag, id: orNull(id) ?? '', classes: listOf(classes).filter(isText), nth: count(nth) ?? 0, of: count(of) ?? 0,
    places: listOf(places).slice(0, MOST_HINTS).flatMap((place) => {
      const { file, line, column, tag: name } = (place ?? {}) as Record<string, unknown>;
      return isText(file) ? [{ file, line: count(line) || undefined, column: count(column) || undefined, tag: orNull(name) }] : [];
    }) };
}

type Found = ReturnType<History['find']>;

const lookUp = (shown: Shown, { store, requestIds }: Page): Found => store.find(shown.text, shown.locales, requestIds);

function sourceOf(shown: Shown, page: Page, { fed, older }: Found): Source {
  const source = findSource(shown, fed, older, page.requestIds, page.store, page.incomplete);
  if (source.kind !== 'cache' || source.confirmed) return source;

  // Any old request may have read this value. The one that filled the cache went to an address the page asks for too.
  const cell = cellId(source.read.cell);
  const read = older.filter((other) => cellId(other.cell) === cell && other.stored === source.read.stored && other.requestId !== null && page.asksFor(other.requestId))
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
  const found = once((shown: Shown) => lookUp(shown, page), ({ text, locales }) => JSON.stringify([text, locales]));
  const mark = once((shown: Shown) => {
    const source = sourceOf(shown, page, found(shown));
    return { kind: source.kind, stale: diagnoseValue(page, shown, source, null).some(({ kind }) => kind === 'stale') };
  }, (shown) => JSON.stringify(shown));
  return items.map((shown) => mark(shown));
}

/** What a page tells of the requests that supabase-js sent to a database: no process of the app knows of them. */
async function ofSupabase(sources: Sources, body: unknown, run = ''): Promise<{ taken: number }> {
  const { tab, calls } = (body ?? {}) as Record<string, unknown>;
  const taken = isText(tab) ? await takeCalls(sources.store, sources.root(run), run, tab, listOf(calls)) : [];
  await remember(sources, taken.map(({ id, clickId, label }) => ({ t: 'initiator', tab: tab as string, requestId: id, clickId, label })));
  return { taken: taken.length };
}

async function card(sources: Sources, page: Page, { shown, label, page: address, choice, code, now }: Record<string, unknown>, projects: string[], lang: Lang): Promise<Answered> {
  const text = shownOf(shown), source = sourceOf(text, page, lookUp(text, page));
  const chosen = source.kind === 'candidates' ? source.reads.find(({ no }) => no !== undefined && no === choice) : undefined;
  const hint = source.kind === 'missing' || source.kind === 'computed' ? codeHintOf(code) : null;
  const near = orNull(label)?.slice(0, LABEL) ?? null, at = orNull(address)?.slice(0, ADDRESS) ?? '/';
  const inCode = hint && await findInCode(hint, text, near, at, projects, (root) => sources.isPython?.(root) ?? false).catch(() => null);
  const asked: { look?: Look } = {};
  const readNow: Sources['readNow'] = async (cell) => {
    if (!isInPage(cell.db)) return sources.readNow(cell);
    if (now !== undefined) return nowOf(sources.store, cell, now);
    const look = lookFor(cell);
    if (look) asked.look = look;
    return null;
  };
  const answer = await cardFor({ ...sources, readNow }, chosen ? { kind: 'weak', read: chosen, confirmed: false } : source,
    { requestIds: page.requestIds, incomplete: page.incomplete, late: page.late, older: page.older, shown: text, label: near, page: at, lang, inCode });
  return { ...answer, ...asked };
}

/** `address`: null if nobody knows on which page the user is. */
function last(sources: Sources, { store, requestIds }: Page, tab: string, address: string | null, lang: Lang): ReturnType<typeof actionCardFor> {
  const sameClick = store.action(tab), ids = new Set(sameClick.map(({ id }) => id)), start = Math.min(...sameClick.map(({ at }) => at));
  const later = (sentBy.get(store)?.get(tab) ?? []).flatMap((id): RequestInfo[] => {
    const request = ids.has(id) ? undefined : store.request(id);
    return request && request.at > start && !onlyReads(request.method) ? [request] : [];
  });
  return actionCardFor(sources, sameClick, later, requestIds, address, lang);
}

const projectsOf = (sources: Sources, runs: (string | undefined)[]): string[] => [...new Set(runs.flatMap((run) => (run === undefined ? [] : sources.root(run) ?? [])))];

/** The last action in the app of this folder, whichever tab it came from. */
async function lastAction(sources: Sources, folder: string, late: boolean, lang: Lang): Promise<Evidence[]> {
  const { store } = sources;
  const actions = [...sentBy.get(store) ?? []].flatMap(([tab, sent]) => {
    const requests = store.action(tab);
    return requests.length && isAmong(projectsOf(sources, requests.map(({ run }) => run)), folder) ? [{ tab, sent, at: Math.max(...requests.map(({ at }) => at)) }] : [];
  });
  const newest = actions.sort((a, b) => b.at - a.at)[0];
  const found = newest && await last(sources, pageOf(store, newest.sent, late), newest.tab, null, lang);
  return found ? [evidenceOf(found.prompt, newest.at)] : [];
}

/** Answers `POST /ai`: what an AI asks by itself. No page can ask this, it would hear of other projects. `running`: the commands whose app runs now. */
export async function answerAi(collector: Sources, { about, folder, count, lang }: AiQuestion, running: string[], late = false): Promise<AiAnswer> {
  const found = about === 'value' ? lastCards(collector.store, folder, count) : await lastAction(collector, folder, late, lang);
  const projects = projectsOf(collector, running);
  return { found, elsewhere: found.length || isAmong(projects, folder) ? [] : projects };
}

/**
 * Answers `POST /api/<name>` from the page. An error in here becomes `{ error }` with status 200. `late`: events that were sent before the question are still on their way.
 * `run`: the command whose app served the page.
 */
export async function answerPage(collector: Sources, name: string, body: unknown, late = false, run?: string): Promise<unknown> {
  if (name === 'page') return remember(collector, initiators(body));
  if (name === 'supabase') return ofSupabase(collector, body, run);

  const asked = (body ?? {}) as Record<string, unknown>, lang: Lang = asked.lang === 'tr' ? 'tr' : 'en';
  const page = pageOf(collector.store, listOf(asked.requestIds).filter(isText), late);
  if (name === 'xray') return xray(page, listOf(asked.items).map(shownOf));
  if (name === 'card') {
    const projects = projectsOf(collector, [run, ...page.requests.map((request) => request.run)]), answer = await card(collector, page, asked, projects, lang);
    keepCard(collector.store, JSON.stringify([asked.shown, asked.label, asked.page]), answer.prompt, projects);
    return answer;
  }
  if (name === 'last') return last(collector, page, orNull(asked.tab) ?? '', orNull(asked.page) ?? '/', lang);
  throw new Error(`Unknown request: ${name}`);
}
