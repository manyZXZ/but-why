import type { CodeHint, CodePlace } from '../shared/code.js';
import { mapAddress, originalAt, type RawMap } from '../shared/source-map.js';
import { fetchText, SCRIPT } from './net.js';

// What the frameworks keep on an element, while an app is developed, about the line of code that made it.

const LEVELS = 8;                                            // the element and the components around it
const LONGEST = 1_000;                                       // characters of a text
const WAIT = 2_000;                                          // ms for all scripts and maps
const SAME = 2_000;                                          // elements compared

/** React: 18 keeps the place itself, 19 the stack of the call that made the element. A component that ran on the server is no fiber, but has the same names. */
interface Made { type?: any; tag?: number; name?: string; return?: Made | null; stateNode?: unknown;
  _debugSource?: { fileName: string; lineNumber: number; columnNumber?: number } | null; _debugStack?: { stack?: string } | null; _debugOwner?: Made | null;
  debugStack?: { stack?: string } | null; owner?: Made | null }
interface VueComponent { type: { __file?: string; __name?: string; name?: string }; vnode: { ctx: VueComponent | null }; parent: VueComponent | null }
interface SvelteLevel { loc?: { file: string; line: number; column: number; char?: number }; type?: string; file?: string; line?: number; column?: number; componentTag?: string; parent?: SvelteLevel | null }

const astro = new WeakMap<Element, CodePlace>();
const scripts = new Map<string, Promise<RawMap | null>>();   // the map of each script that was asked for

/** Astro writes the places into the page, and its toolbar takes them out again as soon as it runs. */
export function watchPlaces(): void {
  const note = (): void => {
    for (const element of Array.from(document.querySelectorAll('[data-astro-source-file]'))) {
      const [line, column] = (element.getAttribute('data-astro-source-loc') ?? '').split(':').map(Number);
      astro.set(element, { tag: element.localName, file: element.getAttribute('data-astro-source-file')!, line: line || undefined, column: column || undefined });
    }
  };
  // Before the scripts that wait for the whole page: this listener is the first one.
  document.addEventListener('readystatechange', () => { if (document.readyState === 'interactive') note(); }, true);
}

/** The text around this node that no element divides, as `{price} USD` becomes two nodes. */
function textAround(node: Text): string {
  const isPart = (one: Node | null): one is CharacterData => one instanceof Text || one instanceof Comment;
  let first: Node = node, text = '';
  while (isPart(first.previousSibling)) first = first.previousSibling;
  for (let at: Node | null = first; isPart(at); at = at.nextSibling) if (at instanceof Text) text += at.data;
  return text;
}

const ownText = (element: Element): string[] => {
  const texts: string[] = [];
  for (const node of Array.from(element.childNodes)) if (node instanceof Text && !(node.previousSibling instanceof Text || node.previousSibling instanceof Comment)) texts.push(textAround(node).replace(/\s+/g, ' ').trim());
  return texts;
};

/** Never rejects: without places the project's files are searched all the same. */
export async function hintFor(node: Text): Promise<CodeHint> {
  const element = node.parentElement!, text = textAround(node), plain = text.replace(/\s+/g, ' ').trim();
  const same = Array.from(document.getElementsByTagName(element.localName)).slice(0, SAME).filter((one) => one === element || (one.className === element.className && ownText(one).includes(plain)));
  const hint: CodeHint = { text: text.slice(0, LONGEST), tag: element.localName, id: element.id, classes: Array.from(element.classList), nth: same.indexOf(element), of: same.length, places: [] };
  try {
    const late = new Promise<null>((resolve) => { setTimeout(resolve, WAIT, null); });
    hint.places = await Promise.race([placesOf(node, element), late]) ?? [];
  } catch {
    // a version that keeps something else under these names
  }
  return hint;
}

async function placesOf(node: Text, element: Element): Promise<CodePlace[]> {
  const own = (start: string): any => { const name = Object.keys(element).find((key) => key.startsWith(start)); return name && (element as any)[name]; };
  const fiber = (Object.keys(node).some((key) => key.startsWith('__reactFiber$')) ? (node as any)[Object.keys(node).find((key) => key.startsWith('__reactFiber$'))!] : own('__reactFiber$')) as Made | undefined;
  if (fiber) return ofReact(fiber);
  const vue = ((element as any).__vnode?.ctx ?? (element as any).__vueParentComponent) as VueComponent | undefined;
  if (vue) return ofVue(vue, element.localName);
  const svelte = (element as any).__svelte_meta as SvelteLevel | undefined;
  if (svelte?.loc) return ofSvelte(svelte, element.localName);
  const place = astro.get(element);
  return place ? [place] : [];
}

const nameOf = (made: Made): string | null => {
  const type = made.type?.render ?? made.type?.type ?? made.type;
  return typeof type === 'string' ? type : type?.displayName ?? type?.name ?? made.name ?? null;
};

/** The element or the component that has the text in it, then who wrote each of them into its code. */
async function ofReact(start: Made): Promise<CodePlace[]> {
  const makes = (one: Made): boolean => typeof one.type === 'string' || typeof one.type === 'function' || (typeof one.type === 'object' && one.type !== null && one._debugOwner !== undefined);
  let at: Made | null | undefined = start;
  while (at && !makes(at)) at = at.return;
  const found: Promise<CodePlace | null>[] = [];
  for (; at && found.length < LEVELS; at = at._debugOwner ?? at.owner) found.push(placeOf(at));
  return (await Promise.all(found)).filter((place) => place !== null);
}

async function placeOf(made: Made): Promise<CodePlace | null> {
  const tag = nameOf(made), { _debugSource: source } = made;
  if (source) return { tag, file: source.fileName, line: source.lineNumber, column: source.columnNumber };
  const call = callIn((made._debugStack ?? made.debugStack)?.stack ?? '');
  return call && { tag, ...await original(call) };
}

/** Whether a script holds the app's code and not that of a library. */
export const isOwnCode = (file: string): boolean => /^(?:https?|file|about|webpack-internal|rsc):\/\//.test(file) && !/node_modules|\/@react-refresh/.test(file) && !file.includes(SCRIPT);

const FRAME = /(?:\(|@|\bat )((?:https?|file|about|webpack-internal|rsc):\/\/.+?):(\d+):(\d+)\)?$/;

/** The first call in the app's own code. */
function callIn(stack: string): { file: string; line: number; column: number } | null {
  for (const line of stack.split('\n')) {
    const [, file, row, column] = FRAME.exec(line.trim()) ?? [];
    if (file && !/node_modules|\/@react-refresh|\bjsx(?:s|DEV)?\b|createElement|react-stack-top-frame|fakeJSXCallSite/.test(line)) return { file, line: Number(row), column: Number(column) };
  }
  return null;
}

/** The place in the source of a place in a script that the browser runs. */
export async function original(call: { file: string; line: number; column: number }): Promise<Omit<CodePlace, 'tag'>> {
  if (call.file.startsWith('webpack-internal:')) return { file: call.file };      // `eval`: its lines are not those of the source
  if (!/^https?:/.test(call.file)) return call;
  const map = await mapOf(call.file), found = map && originalAt(map, call.line, call.column);
  if (!found) return map ? { file: call.file } : call;
  // Vite names a source beside its script.
  return { file: /^(?:[a-z-]{2,}:|\/)/i.test(found.source) ? found.source : new URL(found.source, call.file).href, line: found.line, column: found.column };
}

/** Null: the script runs as it was written. */
function mapOf(script: string): Promise<RawMap | null> {
  const load = async (): Promise<RawMap | null> => {
    const code = await fetchText(script), address = code && mapAddress(code);
    if (!address) return null;
    const inside = /^data:[^,]*?(;base64)?,/.exec(address), data = inside && address.slice(inside[0].length);
    const text = data ? inside[1] ? new TextDecoder().decode(Uint8Array.from(atob(data), (letter) => letter.charCodeAt(0))) : decodeURIComponent(data) : await fetchText(new URL(address, script).href);
    return text ? JSON.parse(text) as RawMap : {};
  };
  let map = scripts.get(script);
  if (!map) scripts.set(script, map = load().catch(() => ({})));
  return map;
}

/** Vue knows the files only. */
function ofVue(start: VueComponent, tag: string): CodePlace[] {
  const found: CodePlace[] = [];
  let name: string | null = tag;
  for (let at: VueComponent | null = start; at && found.length < LEVELS; at = at.vnode?.ctx) {
    const { __file: file, __name, name: own } = at.type;
    if (file) found.push({ tag: name, file });
    name = own ?? __name ?? file?.replace(/^.*[\\/]|\.\w+$/g, '') ?? null;
  }
  return found;
}

/** Svelte 5 counts lines from 1 and columns from 0, Svelte 4 both from 0. */
function ofSvelte({ loc, parent }: SvelteLevel, tag: string): CodePlace[] {
  const found: CodePlace[] = [{ tag, file: loc!.file, line: loc!.line + (loc!.char === undefined ? 0 : 1), column: loc!.column + 1 }];
  for (let at = parent; at && found.length < LEVELS; at = at.parent) {
    if (at.type === 'component' && at.file && at.line) found.push({ tag: at.componentTag ?? null, file: at.file, line: at.line, column: (at.column ?? 0) + 1 });
  }
  return found;
}
