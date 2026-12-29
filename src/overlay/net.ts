import { hostAt, MARK } from '../shared/page.js';
import { mayAsk, mayReach } from '../shared/policy.js';
import type { AppEvent } from '../shared/protocol.js';
import { PACKED, unpack } from './packed.js';

/** A request of this page. The first one in the list is the page itself. */
export interface PageRequest { id: string | null;            // null: no answer, or one from a server without the tool
  method: string; path: string; status: number | null;       // null: no answer. The page itself has one, but does not know it
  running: boolean;                                          // false once the answer or the failure is known
  clickId: string | null; label: string | null; json: unknown }

/**
 * Why a question has no answer. Without `why` it is an error of the collector itself. `policy`: the page may not ask its server.
 * `address`: it is open at another one than its server knows, `error` is that one. `gone`: the app has lost the collector.
 * `silent`: there is no server, or one without the tool. `key`: the app does not know that this browser runs on its machine, `port` is where that shows.
 */
export interface NoAnswer { error: string; why?: 'policy' | 'address' | 'gone' | 'silent' | 'key'; port?: number }

declare global {
  interface Window { __BUT_WHY_PAGE__: { tab: string; requests: PageRequest[] } }
}

/** One click, or one form that was sent. `sure` false: not a button, so it counts only for what starts in its own event. */
interface Action { id: string; element: Element; label: string | null; at: number; sure: boolean; enter: boolean }

const ID = 'x-but-why-request';
const TAB = '__but-why-tab';
const CLOSED = '__but-why-closed';
const OWN = '/__but-why/';
export const SCRIPT = `${OWN}overlay.js`;
const LABEL_LENGTH = 40;
const TEXT_LENGTH = 1_000;
const GUESS_MS = 1_000;
const REQUESTS = 300;
const JSON_BYTES = 2_000_000;
const ALL_JSON_BYTES = 20_000_000;
const JSON_MS = 1_000;
const BODY_LENGTH = 100_000;                                 // a longer one is not compared with others

const JSON_TYPE = /^application\/(?:[^\s;]+\+)?json\s*(?:;|$)/i;
// What the development servers ask for themselves. A `basePath` can stand in front.
const NOT_THE_APP = /^\/(?:__(?!data\.json$)|@)|\/_next\/|\/__nextjs|\/node_modules\//;
const BUTTONS = 'button, a, summary, label, select, input, [role="button"], [role="link"], [role="menuitem"], [role="option"], [role="tab"], '
  + '[role="switch"], [role="checkbox"], [role="radio"]';

export const ownFetch: typeof fetch = globalThis.fetch.bind(globalThis);       // the tool's own requests never go through what it watches
const Address = globalThis.URL;                              // nor do its addresses
const undo: (() => void)[] = [];
let on = true;

/** Runs a step of the tool. Its first error takes the whole script out of the page, without a word: it must not look like an error of the app. */
export function quietly<T>(step: () => T): T | undefined {
  if (!on) return undefined;
  try {
    const result = step();
    if (result instanceof Promise) result.catch(remove);
    return result;
  } catch {
    remove();
    return undefined;
  }
}

/** What has to be taken back when the script leaves the page. */
export function onRemove(step: () => void): void {
  undo.push(step);
}

function remove(): void {
  if (!on) return;
  on = false;
  for (const step of undo.reverse()) {
    try {
      step();
    } catch {
      // the rest still goes
    }
  }
}

/** Listens in the capture phase of the window, where an event comes first. */
export function listen<K extends keyof WindowEventMap>(type: K, handler: (event: WindowEventMap[K]) => void): void {
  const guarded = (event: WindowEventMap[K]): void => void quietly(() => handler(event));
  window.addEventListener(type, guarded, true);
  onRemove(() => window.removeEventListener(type, guarded, true));
}

let door: number | null = null;                              // the port of the tool itself, if this page may ask there
let key: Promise<string> | null = null;                      // what the app wants to see before it answers. '': this page does not get it
let hasInsisted = false;                                     // a person's question has asked there although it had failed before

/** Only a browser on the app's own machine can ask at that port. That it could is what the app wants to know. `insist`: also if it has failed before. */
async function fetchKey(port: number, insist = false): Promise<string> {
  const address = `http://127.0.0.1:${port}`;
  // Whatever fails here writes an error into the app's console, so it is not tried twice.
  if (!mayReach(policiesInPage(), address) || (!insist && kept(CLOSED) === String(port))) return '';
  try {
    const answer = await ownFetch(`${address}/key`);
    keep(CLOSED, '');
    return answer.ok ? await answer.text() : '';
  } catch {
    // The requests of a page that is being left fail as well, and say nothing about the port. Such a page does not live to run this.
    setTimeout(() => keep(CLOSED, String(port)), 200);
    return '';
  }
}

async function post(name: string, body: unknown, keepalive: boolean): Promise<Response> {
  if (door !== null) key ??= fetchKey(door);
  const mine = await key;
  // Not relative to the page: a `<base>` would lead somewhere else.
  return ownFetch(`${location.origin}${OWN}api/${name}`, {
    method: 'POST', keepalive, headers: { 'content-type': 'application/json', ...(mine && { 'x-but-why-key': mine }) }, body: JSON.stringify(body),
  });
}

const POLICY: NoAnswer = { error: 'connect-src', why: 'policy' };
let barred: NoAnswer | null = null;                          // for as long as the page is open: a policy cannot be taken back

/** Looked for each time: they come after this script, or later still. */
const policiesInPage = (): string =>
  Array.from(document.head?.querySelectorAll<HTMLMetaElement>('meta[http-equiv="content-security-policy" i]') ?? [], ({ content }) => content).join();

/** Why this page can never ask, if that is so. A question would only write an error into the app's console. */
function barrier(): NoAnswer | null {
  if (!mayAsk(policiesInPage(), location.origin)) barred ??= POLICY;
  return barred;
}

/** A script of the app or its map, from the server of this page or another one on this computer. Null: there is none. */
export async function fetchText(address: string): Promise<string | null> {
  const { origin, protocol, hostname } = new URL(address);
  const isHere = origin === location.origin || (/^https?:$/.test(protocol) && /^(?:localhost|127\.0\.0\.1|\[::1\]|.+\.localhost)$/.test(hostname));
  if (!isHere || barrier()) return null;
  const answer = await ownFetch(address, { credentials: origin === location.origin ? 'same-origin' : 'omit' });
  return answer.ok ? answer.text() : null;
}

/** Asks the collector. Never rejects: whatever goes wrong becomes a `NoAnswer`. `keepalive`: also if the page is left now. `again`: with a new key. */
export async function ask(name: string, body: unknown, keepalive = false, again = false): Promise<any> {
  if (barrier()) return barred;
  let answer: Response, text: string;
  try {
    // The browser refuses `keepalive` once 64 KB of such requests are open.
    answer = await post(name, body, keepalive).catch((error: unknown) => (keepalive ? post(name, body, false) : Promise.reject(error)));
    text = await answer.text();
  } catch (error) {
    // If a policy did this that is not in the page, the browser says so right after the error.
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    return barred ?? { error: String(error), why: 'silent' };
  }
  if (!text.startsWith(MARK)) return { error: `HTTP ${answer.status}`, why: 'silent' };
  if (!answer.ok) return { error: `HTTP ${answer.status}` };
  let found: any;
  try {
    found = JSON.parse(text);
  } catch (error) {
    return { error: String(error) };
  }
  // Another collector has taken the place of the one that gave the key.
  if (found?.why !== 'key' || again || door === null) return found;
  // A click may write one more error into the console: it is worse to tell a person wrongly that this is not their computer.
  const insist = name === 'card' && !hasInsisted;
  hasInsisted ||= insist;
  key = fetchKey(door = found.port, insist);
  return await key ? ask(name, body, keepalive, true) : found;
}

/** The browser says that a policy has stopped something. One that a server in front of the app has added is known only from here. */
function onViolation(event: SecurityPolicyViolationEvent): void {
  const isDoor = door !== null && event.blockedURI.startsWith(`http://127.0.0.1:${door}`);
  if (!isDoor && !event.blockedURI.startsWith(location.origin + OWN)) return;
  event.stopImmediatePropagation();                          // the app has not sent it
  if (isDoor) return;
  if (event.disposition === 'enforce') barred ??= POLICY;
}

const onTheirWay = new Set<Promise<void>>();
let unheard: AppEvent[] = [];                                // what the app did not take without the key

/** Every message to the collector about a request of this page has arrived, or never will. */
export async function settled(): Promise<void> {
  await Promise.all(onTheirWay);
  if (unheard.length) await tell([]);
}

async function tell(events: AppEvent[]): Promise<void> {
  const all = [...unheard, ...events].slice(-REQUESTS);
  unheard = [];
  const answer = await ask('page', all, true);
  if (answer?.why === 'key') unheard = [...all, ...unheard];
}

/** A question waits for this. */
function wait(message: Promise<unknown>): void {
  const heard = message.then(() => {}, () => {});
  onTheirWay.add(heard);
  void heard.then(() => onTheirWay.delete(heard));
}

/**
 * A library of the page that asks a database by itself. id: what the request is called here, no server gives it one. answered: gets the answer once,
 * and the end of reading the JSON in it, if there is some.
 */
interface Followed { id: string; failed(): void; answered(response: Response, read: Promise<void> | null): Promise<void> }
type Follow = (request: PageRequest, address: URL, headers: HeadersInit | undefined, body: unknown, isSure: boolean) => Followed | null;
let follow: Follow = () => null;

/** `isSure`: its click is still being handled. */
export function followWith(step: Follow): void {
  follow = step;
  onRemove(() => { follow = () => null; });
}

/** Tells the collector who started this request. At once and with `keepalive`: the app may leave the page right after its answer. */
function announce({ id, method, clickId, label }: PageRequest): void {
  if (!id || (method === 'GET' && !clickId) || barrier()) return;
  wait(tell([{ t: 'initiator', tab: window.__BUT_WHY_PAGE__.tab, requestId: id, clickId, label }]));
}

let actions: Action[] = [];
let running: Action | null = null;                           // its event is still being handled

const short = (text: string | null | undefined): string => Array.from((text ?? '').replace(/\s+/g, ' ').trim()).slice(0, LABEL_LENGTH).join('').trim();
const textOf = (element: Element | null | undefined): string => short((element as HTMLElement | null | undefined)?.innerText);

/** The name a person sees on this button. */
function nameOf(element: Element): string | null {
  const { value, labels } = element as HTMLInputElement;
  const named = element.getAttribute('aria-labelledby')?.split(/\s+/).map((id) => textOf(document.getElementById(id))).join(' ');
  const button = element.matches('input[type="submit"], input[type="button"], input[type="reset"]');
  return (element.matches('input, select, textarea') ? short(button ? value : '') || textOf(labels?.[0]) : textOf(element))
    || short(element.getAttribute('aria-label')) || short(named) || short(element.querySelector('img[alt]')?.getAttribute('alt') ?? element.getAttribute('alt'))
    || short(element.getAttribute('title')) || null;
}

/** The name of a form that was sent with Enter: its title, or what its button says. */
function nameOfForm(form: HTMLFormElement, button: Element | null): string | null {
  const label = form.getAttribute('aria-labelledby') ?? '';
  return textOf(form.querySelector('legend, h1, h2, h3, h4, h5, h6')) || textOf(label ? document.getElementById(label) : null)
    || short(form.getAttribute('aria-label')) || (button && nameOf(button));
}

function begin(action: Action): void {
  actions = [...actions.filter((old) => action.at - old.at <= GUESS_MS), action];
  running = action;
  // A task of its own runs after every listener of this event, and after the `submit` that a click leads to.
  setTimeout(() => { if (running === action) running = null; });
}

function onClick(event: MouseEvent): void {
  const path = event.composedPath().filter((node) => node instanceof Element);
  const button = path.find((element) => element.matches(BUTTONS));
  // A click on a label is followed by one on its field: both are the field.
  const element = (button instanceof HTMLLabelElement && button.control) || button || path[0];
  if (!element) return;
  // Text is a name only if it is short. `innerText` lays the page out, too slow for the background of a long list.
  const named = button || ((element.textContent ?? '').length <= TEXT_LENGTH && ((element as HTMLElement).innerText ?? '').trim().length <= LABEL_LENGTH);
  begin({ id: crypto.randomUUID(), element, label: named ? nameOf(element) : null, at: performance.now(), sure: !!button,
    enter: event.isTrusted && event.detail === 0 && !element.contains(focused()) });
}

/** What has the focus, also inside a web component. */
function focused(): Element | null {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return element;
}

function onSubmit(event: SubmitEvent): void {
  const form = event.composedPath()[0];
  if (!(form instanceof HTMLFormElement)) return;
  // Enter in a field makes the browser click the form's button by itself. Nobody clicked it, the form was sent.
  if (running && !running.enter) return;
  const label = nameOfForm(form, event.submitter);
  if (running) Object.assign(running, { element: form, label });
  else begin({ id: crypto.randomUUID(), element: form, label, at: performance.now(), sure: true, enter: false });
}

/** The click that started what starts now: the one being handled, or the only button that was pressed in the last second. */
function starter(): { clickId: string | null; label: string | null } {
  if (running) return { clickId: running.id, label: running.label };
  const now = performance.now();
  const recent = actions.filter((action) => now - action.at <= GUESS_MS);
  const [first] = recent;
  if (!first?.sure || recent.some((action) => action.element !== first.element)) return { clickId: null, label: null };
  return { clickId: recent.at(-1)!.id, label: first.label };   // the first name: a pressed button may say "Saving" by now
}

/** An address of the app. Null: not to be recorded. One that is no address is the app's own error. */
function addressOf(text: string): URL | null {
  try {
    const address = new Address(text, document.baseURI);
    return /^https?:$/.test(address.protocol) && !NOT_THE_APP.test(address.pathname) ? address : null;
  } catch {
    return null;
  }
}

const asked = new WeakMap<PageRequest, string>();

/**
 * All that this request asked for: two with the same text wanted the same thing. There may be a password in it, so it stays in the
 * page: it is not in the list, and must not go into a question to the collector.
 */
export function askedOf(request: PageRequest): string {
  return asked.get(request) ?? `${request.method} ${request.path}`;
}

const dropped = new WeakSet<PageRequest>();

/** Whether the answer was too big or too slow to be read, or let go for newer ones: any value of the page can be from there. */
export function isDropped(request: PageRequest): boolean {
  return dropped.has(request);
}

const forgotten = new Set<string>();                         // what the requests that left the list had asked for

/** Whether an answer has left the list that no newer one to the same question replaces. */
export function hasForgotten(answered: Set<string>): boolean {
  return forgotten.size >= REQUESTS || Array.from(forgotten).some((question) => !answered.has(question));
}

function forget(request: PageRequest): void {
  if (request.id !== null && forgotten.size < REQUESTS) forgotten.add(askedOf(request));
}

function drop(request: PageRequest): void {
  dropped.add(request);
  if (!window.__BUT_WHY_PAGE__.requests.includes(request)) forget(request);
}

function record(method: string, { href, pathname }: URL, body: unknown): PageRequest {
  const { requests } = window.__BUT_WHY_PAGE__;
  const entry: PageRequest = { id: null, method: method.toUpperCase(), path: pathname, status: null, running: true, ...starter(), json: null };
  // A body that cannot be compared makes its request different from every other.
  const text = typeof body === 'string' && body.length <= BODY_LENGTH ? body : crypto.randomUUID();
  asked.set(entry, `${entry.method} ${href.split('#')[0]} ${body == null ? '' : text}`);
  requests.push(entry);
  for (const gone of requests.splice(1, requests.length - REQUESTS - 1)) {
    if (gone.json !== null || dropped.has(gone)) forget(gone);
    sizes.delete(gone);
  }
  return entry;
}

function answered(entry: PageRequest, id: string | null, status: number): void {
  Object.assign(entry, { id, status, running: false });
  announce(entry);
}

const sizes = new Map<PageRequest, number>();                // of the JSON in the list, the oldest first

function keepJson(entry: PageRequest, json: unknown, size: number): void {
  if (!window.__BUT_WHY_PAGE__.requests.includes(entry)) return forget(entry);       // newer ones have pushed it out
  entry.json = json;
  sizes.set(entry, size);
  let all = [...sizes.values()].reduce((sum, one) => sum + one, 0);
  for (const [oldest, one] of sizes) {
    if (all <= ALL_JSON_BYTES) break;
    oldest.json = null;
    dropped.add(oldest);
    sizes.delete(oldest);
    all -= one;
  }
}

/** Reads the tool's copy of an answer. The app has its own, and gets it first. */
async function readJson(copy: Response, entry: PageRequest): Promise<void> {
  const reader = copy.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  let stopped = false;
  const stop = (): void => {
    stopped = true;
    drop(entry);
    void reader.cancel().catch(() => {});                    // not awaited: it ends only when the app is done too
  };
  // Until then the app cannot end the answer: the server hears of it when both readers have stopped.
  const timer = setTimeout(stop, JSON_MS);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (stopped) return;
      if (done) break;
      size += value.length;
      if (size > JSON_BYTES) return stop();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
  }
  const json: unknown = JSON.parse(text + decoder.decode()), opened = PACKED.test(entry.path) ? unpack(json) : json;
  if (opened === undefined) drop(entry);
  else keepJson(entry, opened, size);
}

/** Takes the lines of this script out of an error that the app gets: the first line is where people look for the mistake. */
export function withoutTool(error: unknown): unknown {
  quietly(() => {
    const { stack } = error instanceof Error ? error : {};
    if (stack?.includes(SCRIPT)) Reflect.set(error as Error, 'stack', stack.split('\n').filter((line) => !line.includes(SCRIPT)).join('\n'));
  });
  return error;
}

function watchFetch(): void {
  const { fetch } = window;
  const watched = function (this: unknown, ...args: Parameters<typeof fetch>): Promise<Response> {
    let followed: Followed | null = null;
    const entry = quietly(() => {
      const [input, init] = args;
      const request = input instanceof Request ? input : null;
      const address = addressOf(request ? request.url : String(input));
      // What is in a `Request` can only be read by using it up.
      const body = init?.body ?? (request && !/^(?:GET|HEAD)$/.test(request.method) ? request : null);
      const made = address && record(String(init?.method ?? request?.method ?? 'GET'), address, body);
      if (made) followed = follow(made, address, init?.headers ?? request?.headers, init?.body, running !== null);
      return made;
    });
    // The app gets this promise and no other: with a second branch beside it an error that nobody handles would no longer show.
    return fetch.apply(this as Window, args).then((response) => {
      if (entry) quietly(() => {
        if (followed) Object.assign(entry, { id: followed.id, status: response.status, running: false });
        else answered(entry, response.headers.get(ID), response.status);
        // An answer that breaks off or is no JSON says nothing about the tool.
        const read = JSON_TYPE.test(response.headers.get('content-type') ?? '') ? readJson(response.clone(), entry).catch(() => {}) : null;
        if (!read && PACKED.test(entry.path)) drop(entry);   // in parts, while the server still works on the last ones
        if (followed) wait(followed.answered(response, read));
      });
      return response;
    }, (error: unknown) => {
      if (entry) entry.running = false;
      quietly(() => followed?.failed());
      throw withoutTool(error);
    });
  };
  window.fetch = watched;
  onRemove(() => { if (window.fetch === watched) window.fetch = fetch; });
}

function watchXhr(): void {
  const { prototype } = XMLHttpRequest;
  const { open, send } = prototype;
  const calls = new WeakMap<XMLHttpRequest, { method: string; address: URL | null; entry: PageRequest | null; size: number }>();

  const changed = (xhr: XMLHttpRequest): void => {
    const { entry, size } = calls.get(xhr)!;
    if (!entry || xhr.readyState < 2) return;
    entry.running = false;
    if (!xhr.status) return;                                 // it failed, or the app gave it up
    // All headers at once: asking for one that another origin does not show writes to the console.
    const headers = xhr.getAllResponseHeaders();
    const header = (name: string): string | null => new RegExp(`^${name}:\\s*(.*?)\\s*$`, 'im').exec(headers)?.[1] ?? null;
    if (entry.status === null) answered(entry, header(ID), xhr.status);
    if (xhr.readyState !== 4 || !JSON_TYPE.test(header('content-type') ?? '')) return;
    if (size > JSON_BYTES) return drop(entry);
    try {
      if (xhr.responseType === 'json') keepJson(entry, structuredClone(xhr.response), size);      // the app gets the same object, and may change it
      else if (xhr.responseType === '' || xhr.responseType === 'text') keepJson(entry, JSON.parse(xhr.responseText), size);
    } catch {
      // the app's answer is no JSON
    }
  };

  const watchedOpen = function (this: XMLHttpRequest, ...args: Parameters<typeof open>): void {
    quietly(() => {
      // Here and not in `send`: the app must find the id when its own listeners run.
      if (!calls.has(this)) {
        this.addEventListener('readystatechange', () => quietly(() => changed(this)));
        this.addEventListener('progress', ({ loaded }) => quietly(() => { calls.get(this)!.size = loaded; }));
      }
      const { entry } = calls.get(this) ?? {};
      if (entry) entry.running = false;                      // one that is still open ends here, without an event
      calls.set(this, { method: String(args[0]), address: addressOf(String(args[1])), entry: null, size: 0 });
    });
    try {
      return open.apply(this, args);
    } catch (error) {
      throw withoutTool(error);
    }
  };
  const watchedSend = function (this: XMLHttpRequest, ...args: Parameters<typeof send>): void {
    const entry = quietly(() => {
      const call = calls.get(this);
      // A second `send` without `open` is an error of the app and no request.
      if (!call?.address || call.entry) return null;
      return call.entry = record(call.method, call.address, args[0]);
    });
    try {
      return send.apply(this, args);
    } catch (error) {
      if (entry) entry.running = false;                      // one that the app waits for tells of its failure only here
      throw withoutTool(error);
    }
  };
  prototype.open = watchedOpen as typeof open;
  prototype.send = watchedSend;
  onRemove(() => {
    if (prototype.open === watchedOpen) prototype.open = open;
    if (prototype.send === watchedSend) prototype.send = send;
  });
}

/** What the tab remembers over a page load. The browser may give this page no storage. */
function kept(name: string): string | null {
  try {
    return sessionStorage.getItem(name);
  } catch {
    return null;
  }
}
function keep(name: string, value: string): void {
  try {
    sessionStorage.setItem(name, value);
  } catch {
    // then not
  }
}

/** The id of this tab. It survives a page load. */
function tabId(): string {
  const [navigation] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
  // The browser copies the storage into a tab that a page opens.
  const opened = window.opener && history.length === 1 && navigation?.type === 'navigate';
  const tab = (!opened && kept(TAB)) || crypto.randomUUID();
  keep(TAB, tab);
  return tab;
}

/** Starts to watch the page. `id` is the request that the page itself came with, `host` the name that it called the server by, `port` the one of the tool. */
export function startNet(id: string | null, host?: string, port?: string): void {
  if (port) {
    door = Number(port);
    // Not at the first click: the page may be left right after it. And not before the policies in the page are there.
    listen('DOMContentLoaded', () => { key ??= fetchKey(door!); });
  }
  // A server in front of the app has changed the name. The tool answers no page of another server.
  if (host && hostAt(location.protocol, host) !== location.host) barred = { error: host, why: 'address' };
  window.__BUT_WHY_PAGE__ = { tab: tabId(), requests: [{ id, method: 'GET', path: location.pathname, status: null, running: false, clickId: null, label: null, json: null }] };
  listen('click', onClick);
  listen('submit', onSubmit);
  listen('securitypolicyviolation', onViolation);
  watchFetch();
  watchXhr();
}
