import { hash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { findSourceMap, SourceMap, type SourceMapPayload } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Place, Site } from '../shared/protocol.js';
import { authorOf, readSource, textsAt, unitAround, type Source, type Texts } from './author.js';
import { receiveTexts } from './loader.js';
import { transformSource } from './transform.js';

export interface Frame { file: string; line: number; column: number; script?: NodeJS.CallSite }     // script: knows which text it is from

/** What is known of the last text of a file. Its source map is unread until somebody needs it; the sources are relative to `base`, behind `root`. */
interface Kept { base: string; bytes: Buffer | null; root?: string; map?: SourceMap | null;
  sources?: Map<string | null, string | null> | undefined;   // by their names in the map: the texts they had, if known. Null: a file without a map
  read: Map<string | null, Source | null>; spots: Map<string, Spot>;                  // of the same texts: what `spotOf` found
  isGuess?: boolean;                                         // nobody told the text that runs. This one is from the disk
  saved: number;                                             // when its file was saved the last time before that
  hash: string; older: Set<string> }                         // of the text that runs, as V8 makes it, and of those before it
/** One call in the code: where it is, and the texts that it is made of. */
interface Spot { block: string; spot: string; texts: Texts }
/** A place in the code that the person wrote. `source`: the name of the file in the map. */
interface Mapped { file: string; line: number; column: number; source: string | null; own: Kept | null }

export const projectRoot = realPath(process.env.BUT_WHY_ROOT ?? process.cwd());
// The tool's own code in this process. Its questions can stand in the stack of a query too: SQLite calls a function of the app while the tool reads a column that is computed with it.
const ownFolders = ['.', '../questions/'].map((folder) => new URL(folder, import.meta.url).href).flatMap((folder) => [folder, fileURLToPath(folder)]);

// By path with "/", and by address for a module that Next.js replaced while it ran. Null: cannot be read.
const kept = new Map<string, Kept | null>();

// All of this handles paths as text, so that it does the same on every system.
const slashes = (file: string): string => file.replaceAll('\\', '/');
const inPackage = (file: string): boolean => /[\\/]node_modules[\\/]/.test(file);
const isAbsolute = (file: string): boolean => /^(?:[a-z]:)?[\\/]/i.test(file);
const onWindows = (file: string): { windows: boolean } => ({ windows: /^(?:file:\/\/\/)?[a-z]:/i.test(file) });
const urlOf = (file: string): string => (isAbsolute(file) ? pathToFileURL(file, onWindows(file)).href : file);

const paths = new Map<string, string>();                     // by address: every query asks for a few

function pathOf(file: string): string {
  if (!file.startsWith('file:')) return slashes(file);
  let known = paths.get(file);
  if (known === undefined) {
    try {
      known = slashes(fileURLToPath(file, onWindows(file)));
    } catch {
      known = file;
    }
    paths.set(file, known);
  }
  return known;
}

function realPath(folder: string): string {
  try {
    return realpathSync(folder);
  } catch {
    return folder;
  }
}

/** The running code as V8 gives it. */
export function callSites(): NodeJS.CallSite[] {
  const { stackTraceLimit, prepareStackTrace } = Error;
  const holder: { stack?: NodeJS.CallSite[] } = {};
  try {
    Error.stackTraceLimit = 50;
    Error.prepareStackTrace = (_error, sites) => sites;
    Error.captureStackTrace(holder, callSites);
    return holder.stack ?? [];
  } finally {
    Error.stackTraceLimit = stackTraceLimit;
    Error.prepareStackTrace = prepareStackTrace;
  }
}

/** The raw frames of the running code, without Node's own and the tool's. */
export function framesOf(sites = callSites()): Frame[] {
  return sites.flatMap((site) => {
    const file = site.getFileName() ?? site.getScriptNameOrSourceURL();
    const line = site.getLineNumber();
    if (!file || !line || file.startsWith('node:') || ownFolders.some((folder) => file.startsWith(folder))) return [];
    return [{ file, line, column: site.getColumnNumber() ?? 1, script: site }];
  });
}

/** The address in the last comment of this kind. */
function lastAddress(kind: 'sourceMappingURL' | 'sourceURL', source: string): string | null {
  const start = `//# ${kind}=`;
  const at = source.lastIndexOf(start);
  return at < 0 ? null : source.slice(at + start.length).split(/\s/, 1)[0] || null;
}

/** Remembers the source map of a file while it loads: later, a file beside it may already hold a newer one. `text` is what runs of it. */
export function keepSource(file: string, source: string, text = source, isGuess = false): void {
  if (inPackage(file)) return;
  const address = lastAddress('sourceMappingURL', source);
  const base = urlOf(file).split('?')[0]!;
  let bytes: Buffer | null = null;
  try {
    if (address) bytes = address.startsWith('data:') ? bytesIn(address) : readFileSync(new URL(address, base));
  } catch {
    // the map is not there: the file counts as one without
  }
  const name = file.includes('?') ? file : pathOf(file);
  const before = kept.get(name);
  const now = hash('sha256', text);
  const older = new Set(before && [...before.older, before.hash]);
  older.delete(now);                                         // the same text again, perhaps after an edit was taken back
  const saved = savedAt(chunkOf(file)), sources = holdsTexts(bytes) ? undefined : textsFor(bytes, base, source, isGuess ? saved : Infinity);
  kept.set(name, { base, bytes, sources, read: new Map(), spots: new Map(), isGuess, saved, hash: now, older });
}

/** Without parsing it: a map can have megabytes. */
function holdsTexts(map: Buffer | null): boolean {
  const at = map?.indexOf('"sourcesContent"') ?? -1;
  return at >= 0 && map!.toString('latin1', at, at + 30).includes('["');
}

/** The maps of `tsx` and `tsc` do not hold the texts, but their files still do while the code loads. `source`: for a file without a map. */
function textsFor(bytes: Buffer | null, base: string, source: string, until: number): Map<string | null, string | null> {
  const texts = new Map<string | null, string | null>([[null, source]]);
  try {
    const payload: SourceMapPayload = JSON.parse(bytes?.toString() ?? '{}');
    for (const [name, text] of textsIn(payload)) {
      const file = originalOf(name, { base, root: payload.sourceRoot });
      const now = text === null && !inPackage(file) ? onDisk(file) : null;                 // a bundle can name thousands of files of packages
      texts.set(name, now && now.mtimeMs <= until ? now.text : text);
    }
  } catch {
    // a broken map is the app's business
  }
  return texts;
}

function savedAt(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** The content of a `data:` address. */
function bytesIn(address: string): Buffer {
  const comma = address.indexOf(',');
  const data = address.slice(comma + 1);
  return address.slice(0, comma).endsWith(';base64') ? Buffer.from(data, 'base64') : Buffer.from(decodeURIComponent(data));
}

/** The text of a module that Next.js replaces while it runs. Its frames carry the address behind `sourceURL`. */
export function hot(code: string): string {
  const file = lastAddress('sourceURL', code);
  const text = transformSource(file ?? '', code);
  if (file) keepSource(file, code, `(require) => ${text}`);  // this is what Next.js gives to `eval`
  return text;
}

const chunkOf = (file: string): string => pathOf(file.split('?')[0]!);

function keptOf(file: string): Kept | null {
  receiveTexts();
  const name = kept.has(file) ? file : chunkOf(file);
  if (!kept.has(name)) {
    try {
      const source = readFileSync(name, 'utf8');
      keepSource(name, source, source, true);
    } catch {
      kept.set(name, null);
    }
  }
  const own = kept.get(name) ?? null;
  if (own && own.map === undefined) read(own);
  return own;
}

function read(own: Kept): void {
  own.map = null;
  try {
    if (own.bytes) {
      const payload: SourceMapPayload = JSON.parse(own.bytes.toString());
      own.root = payload.sourceRoot;
      own.map = new SourceMap(payload);
    }
  } catch {
    // a broken map is the app's business
  }
  own.bytes = null;
}

/** What is known of the text that runs. Vite and others run code under the name of a file that holds another text. */
function ownOf(raw: Frame): Kept | null {
  const { file, script } = raw, own = inPackage(file) ? null : keptOf(file);
  if (inPackage(file) || !script || (own && !own.isGuess && !script.isEval())) return own;
  const hash = script.getScriptHash();
  return own && (own.hash === hash || own.older.has(hash)) ? own : unheardOf(raw, hash);
}

const MOST_UNHEARD = 300;                                    // texts. Each edit in Vite brings a new one
const unheard = new Map<string, Kept>(), taken = new WeakSet<SourceMap>();

/**
 * A text that only Node knows. Under each name it keeps nothing but the map of the last text, while older ones can still run. So a map belongs to
 * the first text that fits: in which the call is as far from the start as in the text of the map.
 */
function unheardOf({ file, line, column, script }: Frame, hash: string): Kept | null {
  const name = `${hash} ${file}`, known = unheard.get(name);
  if (known) {
    unheard.delete(name);                                    // behind all others, so that the first one is the one that nobody has used for longest
    unheard.set(name, known);
    return known;
  }
  const map = findSourceMap(file) as SourceMap & { lineLengths?: number[] } | undefined;
  const at = map?.lineLengths?.slice(0, line - 1).reduce((sum, length) => sum + length + 1, column - 1);
  if (!map || taken.has(map) || at !== script!.getPosition()) return null;
  taken.add(map);
  // Vite writes a space in the name as "%20", and Node encodes that once more.
  const { sources = [], ...more } = map.payload, payload = { ...more, sources: sources.map((source) => source?.replaceAll('%2520', '%20') ?? '') };
  const own: Kept = { base: urlOf(file), bytes: null, root: payload.sourceRoot, map: new SourceMap(payload), read: new Map(), spots: new Map(), saved: 0, hash, older: new Set() };
  if (unheard.size === MOST_UNHEARD) unheard.delete(unheard.keys().next().value!);
  unheard.set(name, own);
  return own;
}

/** The place as it stands when no source map tells the one in the code. */
export function mapFrame(raw: Frame): Mapped {
  const { file, line, column } = raw, own = ownOf(raw);
  const entry = (own && (own.map ?? findSourceMap(file)))?.findEntry(line - 1, column - 1);
  if (entry && 'originalSource' in entry && entry.originalSource) {
    const { originalSource: source, originalLine, originalColumn, generatedColumn } = entry;
    const original = originalOf(source, own?.map ? own : { base: urlOf(file) });
    // Some maps only know the start of a line. What comes after it is as far from it in both texts.
    if (isAbsolute(original)) return { file: original, line: originalLine + 1, column: originalColumn + column - generatedColumn, source, own };
  }
  return { file: pathOf(file), line, column, source: null, own };
}

function originalOf(source: string, { base, root = '' }: Pick<Kept, 'base' | 'root'>): string {
  return isAbsolute(root + source) ? slashes(root + source) : pathOf(addressOf(root + source, base));
}

/** The sources of a map with the texts that it holds. Next.js writes maps in sections. */
function textsIn(payload: Partial<SourceMapPayload>): [string, string | null][] {
  const { sections = [], ...whole } = payload as Partial<SourceMapPayload> & { sections?: { map: SourceMapPayload }[] };
  return [whole, ...sections.map(({ map }) => map)].flatMap(({ sources = [], sourcesContent }) =>
    sources.map((source, i): [string, string | null] => [source ?? '', sourcesContent?.[i] ?? null]));
}

/** The text that this place is from. Null: nobody knows it. */
function textOf({ file, source }: Mapped, own: Kept): string | null {
  own.sources ??= new Map<string | null, string | null>(textsIn(own.map?.payload ?? {}));
  // A loader that comes after the tool: only Node has its map, and the tool was told the text that the person wrote.
  const isTold = !own.map && file === pathOf(own.base);
  return own.sources.get(isTold ? null : source) ?? null;
}

/**
 * Names a call by the code around it that stands at the left edge, the function or statement in there, and its place. After an edit, another call can
 * stand in the line where this one was, and this one in another line.
 */
function spotOf(place: Mapped): Spot {
  const { line, column, source, own } = place;
  if (!own) return { block: '', spot: `${line}:${column}`, texts: { own: [], named: [] } };
  const id = `${line}:${column} ${source}`, known = own.spots.get(id);
  if (known) return known;
  const text = textOf(place, own) ?? '', lines = text.split('\n'), isStart = (line = ''): boolean => /^[^\s)}\]]/.test(line);
  const offsetOf = (index: number): number => lines.slice(0, index).reduce((sum, { length }) => sum + length + 1, 0);
  if (!own.read.has(source)) own.read.set(source, readSource(text));
  const code = own.read.get(source), at = offsetOf(line - 1) + column - 1;
  let from = line - 1, to = line;
  while (from > 0 && !isStart(lines[from])) from--;
  while (to < lines.length && !isStart(lines[to])) to++;
  // Without the source, the text that runs stands for all of it.
  const around = text ? hash('sha256', lines.slice(from, to).join('\n').trimEnd()) : own.hash, top = offsetOf(from);
  const spot = { block: `${around.slice(0, 8)}:${Math.max((code ? unitAround(code, at, top) : -1) - top, -1)}`, spot: `${line - from}:${column}`,
    texts: code ? textsAt(code, at) : { own: [], named: [] } };
  own.spots.set(id, spot);
  return spot;
}

/** The text of a file now, and what `lineIn` found in it. `blocks`: of this text and of those that it was compared with. */
interface OnDisk { mtimeMs: number; size: number; text: string; lines: Map<string, number | null>; blocks: Map<string, Block[]> }
const disk = new Map<string, OnDisk>();

/** Every query asks for this. Opening a file can take a millisecond on Windows, so it is read again only after a change. */
function onDisk(file: string): OnDisk | null {
  try {
    const { mtimeMs, size } = statSync(file);
    let last = disk.get(file);
    if (last?.mtimeMs !== mtimeMs || last.size !== size) disk.set(file, last = { mtimeMs, size, text: readFileSync(file, 'utf8'), lines: new Map(), blocks: new Map() });
    return last;
  } catch {
    return null;
  }
}

/**
 * The line of this place in the file as it is now: code keeps running after its file was edited. Null: it is not there any more, or nothing
 * proves it. Which text was loaded last does not tell this, a dev server also reads older ones again.
 */
function lineNow({ script }: Frame, place: Mapped): number | null {
  const { file, line, column, source, own } = place;
  if (!own) return script ? null : line;
  if (own.older.size && script && own.hash !== script.getScriptHash()) return null;         // the map belongs to a later text
  const now = onDisk(file), then = textOf(place, own);
  if (then === null && (now || source === null)) return null;
  if (!now || then === null || then === now.text) return line;
  const key = `${line}:${column} ${own.hash} ${source}`;
  let found = now.lines.get(key);
  if (found === undefined) {
    // A loader made this text and gave no map. Some of them keep the lines.
    const isAsLong = !own.map && source === null && now.mtimeMs <= own.saved && then.split('\n').length === now.text.split('\n').length;
    now.lines.set(key, found = isAsLong ? line : lineIn(now, then, place));
  }
  return found;
}

/** What begins at the left edge of a file and in no brackets, most often a function. `from`: where in `code` each of its lines begins. */
interface Block { code: string; lines: { line: number; from: number }[] }

const COMMENT = /(?:^|\s)\/\/.*|\/\*.*?(?:\*\/|$)|^\s*\*.*/g;
/** A line without comments and without what a formatter changes. */
const codeOf = (text: string): string => text.replace(COMMENT, '').replace(/[\s;,]/g, '').replace(/["`]/g, "'");

function blocksOf(text: string): Block[] {
  const blocks: Block[] = [], bare = readSource(text)?.code;    // without what stands in texts, SQL for example
  if (bare === undefined) return blocks;
  let at = 0, depth = 0;
  for (const [i, each] of text.split('\n').entries()) {
    const code = codeOf(each), end = at + each.length + 1;
    if (code) {
      if (!blocks.length || (depth === 0 && /[\w$@]/.test(bare.charAt(at)))) blocks.push({ code: '', lines: [] });
      const block = blocks.at(-1)!;
      block.lines.push({ line: i + 1, from: block.code.length });
      block.code += code;
    }
    for (; at < end; at++) depth += '([{'.includes(bare[at] ?? ' ') ? 1 : ')]}'.includes(bare[at] ?? ' ') ? -1 : 0;
  }
  return blocks;
}

/** The line in the file now of the call that stood at this place in `then`. */
function lineIn({ text: now, blocks: known }: OnDisk, then: string, { line, column }: Mapped): number | null {
  for (const text of [then, now]) if (!known.has(text)) known.set(text, blocksOf(text));    // reading a large file takes a tenth of a second
  const blocks = known.get(then)!, own = blocks.find(({ lines }) => lines.some((each) => each.line === line));
  if (!own) return null;
  // By all the code from the left edge up to it: a save that only moves or formats lines brings no new code, and then a dev server tells nothing.
  const at = own.lines.findIndex((each) => each.line === line), end = own.lines[at + 1]?.from ?? own.code.length, start = own.code.slice(0, end);
  const [old, same] = [blocks, known.get(now)!].map((all) => all.filter(({ code }) => code.startsWith(start))) as [Block[], Block[]];
  if (old.length === 1 && same.length === 1) {
    const place = own.lines[at]!.from + codeOf(then.split('\n')[line - 1]!.slice(0, column - 1)).length;
    return same[0]!.lines.filter(({ from }) => from <= Math.min(place, end - 1)).at(-1)!.line;
  }
  // The text of a loader that gives no map differs without any edit. Those that mark the elements of a page only add to the lines.
  const [before, after] = [then, now].map((text) => text.split('\n').map((each) => each.trim())) as [string[], string[]];
  return before.length === after.length && before[line - 1] === after[line - 1] && before.every((text, i) => holds(text, after[i]!)) ? line : null;
}

/** Whether `text` is `part` with something added, at any places. */
function holds(text: string, part: string): boolean {
  let found = 0;
  for (let i = 0; i < text.length; i++) if (text[i] === part[found]) found++;
  return found === part.length;
}

function addressOf(source: string, base: string): string {
  try {
    return new URL(source, base).href;
  } catch {
    return source;
  }
}

const MOST_CALLS = 3;                                        // a helper, one on top of it, and the line that called that

// Beside the line, not in it: most of the tool only hands a line on.
const stacks = new WeakMap<Site, { places: Place[]; texts: Texts[]; near: number }>();

/**
 * The calls that led to this line, itself first. In many apps one function sends every query, and only what called it tells something. Behind a
 * library that can be anything, the `next()` of a middleware for example. So a call there only counts when it holds the text of the query itself.
 * From the inside: a call around the one that wrote the query can hold a text that fits too.
 */
export function stackOf(site: Site | null, query?: string): Place[] | undefined {
  const known = site && stacks.get(site);
  if (!known) return undefined;
  const { places, texts, near } = known;
  const author = query === undefined || places.length < 2 ? -1 : authorOf(texts.map(({ own, named }, i) => (i < near ? [...own, ...named] : own)), query);
  return places.flatMap((place, i) => (i === author ? { ...place, wrote: true as const } : i < near ? place : []));
}

/** The first frame in the app's own code. `libraryFirst`: the file of the first frame belongs to a library. */
export function siteFromFrames(frames: Frame[], root: string, libraryFirst = false): Site | null {
  const library = libraryFirst && frames[0] ? mapFrame(frames[0]).file : null, places: Place[] = [], texts: Texts[] = [];
  let near = 0, isBehind = false;                            // behind a library
  for (const raw of frames) {
    if (places.length === MOST_CALLS) break;
    // By the raw name first: the maps of Next.js's own files make them look like the app's.
    const place = inPackage(raw.file) ? null : mapFrame(raw);
    if (!place || place.file === library || inPackage(place.file) || !isAbsolute(place.file) || (!place.source && place.file.includes('/.next/'))) {
      isBehind ||= places.length > 0;
      continue;
    }
    const line = lineNow(raw, place);
    if (line === null) break;                                // the frame after it did not call the one before it
    const { block, spot, texts: its } = spotOf(place);
    places.push({ file: relative(root, place.file), line, block, spot });
    texts.push(its);
    if (!isBehind) near++;
  }
  if (!places[0]) return null;
  const { file, line } = places[0], site = { file, line };
  stacks.set(site, { places, texts, near });
  return site;
}

function relative(root: string, file: string): string {
  const style = onWindows(root).windows ? path.win32 : path.posix;
  return slashes(style.relative(root, file));
}
