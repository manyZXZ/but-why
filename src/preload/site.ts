import { hash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { findSourceMap, SourceMap, type SourceMapPayload } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { Place, Site } from '../shared/protocol.js';
import { authorOf, functionAround, readSource, textsAt, type Source, type Texts } from './author.js';
import { receiveTexts } from './loader.js';
import { transformSource } from './transform.js';

export interface Frame { file: string; line: number; column: number; script?: NodeJS.CallSite }     // script: knows which text it is from

/** What is known of the last text of a file. Its source map is unread until somebody needs it; the sources are relative to `base`, behind `root`. */
interface Kept { base: string; bytes: Buffer | null; root?: string; map?: SourceMap | null;
  sources?: Map<string | null, string | null>;               // by their names in the map: the texts they had, if it holds them. Null: a file without a map
  read: Map<string | null, Source | null>; spots: Map<string, Spot>;                  // of the same texts: what `spotOf` found
  isGuess?: boolean;                                         // nobody told the text that runs. This one is from the disk
  hash: string; older: Set<string> }                         // of the text that runs, as V8 makes it, and of those before it
/** One call in the code: where it is, and the texts that it is made of. */
interface Spot { block: string; spot: string; texts: Texts }
/** A place in the code that the person wrote. `source`: the name of the file in the map. */
interface Mapped { file: string; line: number; column: number; source: string | null; own: Kept | null }

export const projectRoot = realPath(process.env.BUT_WHY_ROOT ?? process.cwd());
const ownFolder = new URL('.', import.meta.url).href;
const ownPath = fileURLToPath(ownFolder);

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

/** The raw frames of the running code, without Node's own and the tool's. */
export function framesOf(): Frame[] {
  const { stackTraceLimit, prepareStackTrace } = Error;
  const holder: { stack?: NodeJS.CallSite[] } = {};
  try {
    Error.stackTraceLimit = 50;
    Error.prepareStackTrace = (_error, sites) => sites;
    Error.captureStackTrace(holder, framesOf);
    return (holder.stack ?? []).flatMap((site) => {
      const file = site.getFileName() ?? site.getScriptNameOrSourceURL();
      const line = site.getLineNumber();
      if (!file || !line || file.startsWith('node:') || file.startsWith(ownFolder) || file.startsWith(ownPath)) return [];
      return [{ file, line, column: site.getColumnNumber() ?? 1, script: site }];
    });
  } finally {
    Error.stackTraceLimit = stackTraceLimit;
    Error.prepareStackTrace = prepareStackTrace;
  }
}

/** The address in the last comment of this kind. */
function lastAddress(kind: 'sourceMappingURL' | 'sourceURL', source: string): string | null {
  const start = `//# ${kind}=`;
  const at = source.lastIndexOf(start);
  return at < 0 ? null : source.slice(at + start.length).split(/\s/, 1)[0] || null;
}

/** Remembers the source map of a file while it loads: later, a file beside it may already hold a newer one. `text` is what runs of it. */
export function keepSource(file: string, source: string, text = source): void {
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
  kept.set(name, { base, bytes, ...(!address && { sources: new Map([[null, source]]) }), read: new Map(), spots: new Map(), hash: now, older });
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
      keepSource(name, readFileSync(name, 'utf8'));
      kept.get(name)!.isGuess = true;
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
function ownOf({ file, script }: Frame): Kept | null {
  const own = inPackage(file) ? null : keptOf(file);
  if (!own || !script || !(own.isGuess || script.isEval())) return own;
  const hash = script.getScriptHash();
  return own.hash === hash || own.older.has(hash) ? own : null;
}

/** The place as it stands when no source map tells the one in the code. */
export function mapFrame(raw: Frame): Mapped {
  const { file, line, column } = raw, own = ownOf(raw);
  const entry = (own?.map ?? (inPackage(file) ? null : findSourceMap(file)))?.findEntry(line - 1, column - 1);
  if (entry && 'originalSource' in entry && entry.originalSource) {
    const { originalSource: source, originalLine, originalColumn, generatedColumn } = entry;
    const address = originalOf(source, own?.map ? own : { base: urlOf(file) });
    const original = own ? address : address.replaceAll('%20', ' ');                       // as Vite writes a space, but nothing else
    // Some maps only know the start of a line. What comes after it is as far from it in both texts.
    if (isAbsolute(original)) return { file: original, line: originalLine + 1, column: originalColumn + column - generatedColumn, source, own };
  }
  return { file: pathOf(file), line, column, source: null, own };
}

function originalOf(source: string, { base, root = '' }: Pick<Kept, 'base' | 'root'>): string {
  return isAbsolute(root + source) ? slashes(root + source) : pathOf(addressOf(root + source, base));
}

/** Next.js writes maps in sections. */
function sourcesOf(own: Kept): Map<string | null, string | null> {
  if (own.sources) return own.sources;
  const { sections = [], ...whole } = (own.map?.payload ?? {}) as Partial<SourceMapPayload> & { sections?: { map: SourceMapPayload }[] };
  return own.sources = new Map([whole, ...sections.map(({ map }) => map)].flatMap(({ sources = [], sourcesContent }) =>
    sources.map((source, i) => [source, sourcesContent?.[i] ?? null] as const)));
}

/**
 * Names a call by the statement around it that stands at the left edge, the function in there, and its place. After an edit, another call can
 * stand in the line where this one was, and this one in another line.
 */
function spotOf({ line, column, source, own }: Mapped): Spot {
  if (!own) return { block: '', spot: `${line}:${column}`, texts: { own: [], named: [] } };
  const id = `${line}:${column} ${source}`, known = own.spots.get(id);
  if (known) return known;
  const text = sourcesOf(own).get(source) ?? '', lines = text.split('\n'), isStart = (line = ''): boolean => /^[^\s)}\]]/.test(line);
  const offsetOf = (index: number): number => lines.slice(0, index).reduce((sum, { length }) => sum + length + 1, 0);
  if (!own.read.has(source)) own.read.set(source, readSource(text));
  const code = own.read.get(source), at = offsetOf(line - 1) + column - 1;
  let from = line - 1, to = line;
  while (from > 0 && !isStart(lines[from])) from--;
  while (to < lines.length && !isStart(lines[to])) to++;
  // Without the source, the text that runs stands for all of it.
  const statement = text ? hash('sha256', lines.slice(from, to).join('\n').trimEnd()) : own.hash, inside = code ? functionAround(code, at) ?? -1 : -1;
  const spot = { block: `${statement.slice(0, 8)}:${Math.max(inside - offsetOf(from), -1)}`, spot: `${line - from}:${column}`,
    texts: code ? textsAt(code, at) : { own: [], named: [] } };
  own.spots.set(id, spot);
  return spot;
}

/** The text of a file now, and what `lineIn` found in it. */
interface OnDisk { mtimeMs: number; size: number; text: string; lines: Map<string, number | null> }
const disk = new Map<string, OnDisk>();

/** Every query asks for this. Opening a file can take a millisecond on Windows, so it is read again only after a change. */
function onDisk(file: string): OnDisk | null {
  try {
    const { mtimeMs, size } = statSync(file);
    let last = disk.get(file);
    if (last?.mtimeMs !== mtimeMs || last.size !== size) disk.set(file, last = { mtimeMs, size, text: readFileSync(file, 'utf8'), lines: new Map() });
    return last;
  } catch {
    return null;
  }
}

/**
 * The line of this place in the file as it is now: code keeps running after its file was edited. Null: it is not there any more. Which
 * text was loaded last does not tell this, a dev server also reads older ones again.
 */
function lineNow({ script }: Frame, place: Mapped): number | null {
  const { file, line, column, source, own } = place;
  if (!own) return script && source === null ? null : line;
  if (own.older.size && script && own.older.has(script.getScriptHash())) return null;       // the map belongs to a later text
  const then = (source && sourcesOf(own).get(source)) ?? null;
  const now = then === null ? null : onDisk(file);
  if (then === null || now === null || then === now.text) return line;
  const key = `${line}:${column} ${own.hash} ${source}`;
  let found = now.lines.get(key);
  if (found === undefined) now.lines.set(key, found = lineIn(now.text, then, place));
  return found;
}

/** What begins at the left edge of a file, most often a function. `from`: where in `code` each of its lines begins. */
interface Block { code: string; lines: { line: number; from: number }[] }

const COMMENT = /(?:^|\s)\/\/.*|\/\*.*?(?:\*\/|$)|^\s*\*.*/g;
/** A line without comments and without what a formatter changes. */
const codeOf = (text: string): string => text.replace(COMMENT, '').replace(/[\s;,]/g, '').replace(/["`]/g, "'");

function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  for (const [i, each] of text.split('\n').entries()) {
    const code = codeOf(each);
    if (!code) continue;
    if (!blocks.length || /^[\w$@]/.test(each)) blocks.push({ code: '', lines: [] });
    const block = blocks.at(-1)!;
    block.lines.push({ line: i + 1, from: block.code.length });
    block.code += code;
  }
  return blocks;
}

/** The line in `now` of the call that stood at this place in `then`. */
function lineIn(now: string, then: string, { line, column }: Mapped): number | null {
  const blocks = blocksOf(then), own = blocks.find(({ lines }) => lines.some((each) => each.line === line));
  if (!own) return null;
  // By all the code from the left edge up to it: a save that only moves or formats lines brings no new code, and then a dev server tells nothing.
  const at = own.lines.findIndex((each) => each.line === line), end = own.lines[at + 1]?.from ?? own.code.length, start = own.code.slice(0, end);
  const [old, same] = [blocks, blocksOf(now)].map((all) => all.filter(({ code }) => code.startsWith(start))) as [Block[], Block[]];
  if (old.length === 1 && same.length === 1) {
    const place = own.lines[at]!.from + codeOf(then.split('\n')[line - 1]!.slice(0, column - 1)).length;
    return same[0]!.lines.filter(({ from }) => from <= Math.min(place, end - 1)).at(-1)!.line;
  }
  // Something before it is another one. The line can be the same by chance, so all after it has to be the same too, in a file of the same length.
  const [before, after] = [then, now].map((text) => text.split('\n').map((each) => each.trim())) as [string[], string[]];
  if (before.length !== after.length || [own.lines[0]!.line, line].some((each) => before[each - 1] !== after[each - 1])) return null;
  // The text of a loader that gives no map differs without any edit. Those that mark the elements of a page only add to the lines.
  return isDeepStrictEqual(before.slice(line), after.slice(line)) || before.every((text, i) => holds(text, after[i]!)) ? line : null;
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
 */
export function stackOf(site: Site | null, query?: string): Place[] | undefined {
  const known = site && stacks.get(site);
  if (!known) return undefined;
  const { places, texts, near } = known;
  let author = -1;
  if (query !== undefined && places.length > 1) {
    author = authorOf(texts.map(({ own }) => own), query);
    if (author < 0) author = authorOf(texts.slice(0, near).map(({ named }) => named), query);
  }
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
