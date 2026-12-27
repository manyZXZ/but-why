import { hash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { findSourceMap, SourceMap, type SourceMapPayload } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { Place, Site } from '../shared/protocol.js';
import { receiveTexts } from './loader.js';
import { transformSource } from './transform.js';

export interface Frame { file: string; line: number; column: number; script?: NodeJS.CallSite }     // script: knows which text it is from

/** What is known of the last text of a file. Its source map is unread until somebody needs it; the sources are relative to `base`, behind `root`. */
interface Kept { base: string; bytes: Buffer | null; root?: string; map?: SourceMap | null;
  sources?: Map<string | null, string | null>;               // by their names in the map: the texts they had, if the map holds them. Null: the file itself, if it has no map
  spots: Map<string, string>;                                // what `spotOf` found
  hash: string; older: Set<string> }                         // of the text that runs, as V8 makes it, and of those before it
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
  kept.set(name, { base, bytes, ...(!address && { sources: new Map([[null, source]]) }), spots: new Map(), hash: now, older });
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

/** The place as it stands when no source map tells the one in the code. */
export function mapFrame({ file, line, column }: Frame): Mapped {
  const own = inPackage(file) ? null : keptOf(file);
  const entry = (own?.map ?? (inPackage(file) ? null : findSourceMap(file)))?.findEntry(line - 1, column - 1);
  if (entry && 'originalSource' in entry && entry.originalSource) {
    const original = originalOf(entry.originalSource, own?.map ? own : { base: urlOf(file) });
    // Some maps only know the start of a line. What comes after it is as far from it in both texts.
    const behind = column - 1 - entry.generatedColumn;
    if (isAbsolute(original)) return { file: original, line: entry.originalLine + 1, column: entry.originalColumn + 1 + behind, source: entry.originalSource, own };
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
 * Names a call by the statement around it that stands at the left edge, most often a function, and by its place in there. After an edit, another
 * call can stand in the line where this one was, and this one in another line.
 */
function spotOf({ line, column, source, own }: Mapped): string {
  if (!own) return `${line}:${column}`;
  const at = `${line}:${column} ${source}`, known = own.spots.get(at);
  if (known !== undefined) return known;
  const lines = sourcesOf(own).get(source)?.split('\n'), isStart = (text: string): boolean => /^[^\s)}\]]/.test(text);
  let from = lines ? line - 1 : 0, to = line, block = own.hash;
  if (lines) {
    while (from > 0 && !isStart(lines[from] ?? '')) from--;
    while (to < lines.length && !isStart(lines[to]!)) to++;
    block = hash('sha256', lines.slice(from, to).join('\n').trimEnd());
  }
  const spot = `${block.slice(0, 8)}:${line - from}:${column}`;
  own.spots.set(at, spot);
  return spot;
}

const onDisk = new Map<string, { mtimeMs: number; size: number; text: string }>();

/** Every query asks for this. Opening a file can take a millisecond on Windows, so it is read again only after a change. */
function textOnDisk(file: string): string | null {
  try {
    const { mtimeMs, size } = statSync(file);
    let last = onDisk.get(file);
    if (last?.mtimeMs !== mtimeMs || last.size !== size) onDisk.set(file, last = { mtimeMs, size, text: readFileSync(file, 'utf8') });
    return last.text;
  } catch {
    return null;
  }
}

/**
 * Whether this line is not the same any more in the file on the disk: code keeps running after its file was edited. Which text
 * was loaded last does not tell this, a dev server also reads older ones again.
 */
function hasMoved({ script }: Frame, { file, line, source, own }: Mapped): boolean {
  if (!own) return false;
  if (own.older.size && script && own.older.has(script.getScriptHash())) return true;       // the map belongs to a later text
  const then = (source && sourcesOf(own).get(source)) ?? null;
  const now = then === null ? null : textOnDisk(file);
  if (then === null || now === null || then === now) return false;
  const [before, after] = [then, now].map((text) => text.split('\n').map((each) => each.trim())) as [string[], string[]];
  const isSame = (from: number, to?: number): boolean => isDeepStrictEqual(before.slice(from, to), after.slice(from, to));
  // One line alone can be the same by chance. So this asks for all lines up to it, or for all after it in a file of the same length.
  if (isSame(0, line)) return false;
  if (before.length !== after.length || !isSame(line - 1, line)) return true;
  // The text of a loader that gives no map differs without any edit. Those that mark the elements of a page only add to the lines.
  return !isSame(line) && !before.every((text, i) => holds(text, after[i]!));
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
const stacks = new WeakMap<Site, Place[]>();

/** The calls that led to this line, itself first. In many apps one function sends every query, and only what called it tells something. */
export function stackOf(site: Site | null): Place[] | undefined {
  return site ? stacks.get(site) : undefined;
}

/** The first frame in the app's own code. `libraryFirst`: the file of the first frame belongs to a library. */
export function siteFromFrames(frames: Frame[], root: string, libraryFirst = false): Site | null {
  const library = libraryFirst && frames[0] ? mapFrame(frames[0]).file : null, stack: Place[] = [];
  for (const raw of frames) {
    if (stack.length === MOST_CALLS) break;
    // By the raw name first: the maps of Next.js's own files make them look like the app's.
    if (inPackage(raw.file)) continue;
    const place = mapFrame(raw);
    const { file, line, source } = place;
    if (file === library || inPackage(file) || !isAbsolute(file) || (!source && file.includes('/.next/'))) continue;
    if (hasMoved(raw, place)) break;                         // the frame after it did not call the one before it
    stack.push({ file: relative(root, file), line, spot: spotOf(place) });
  }
  if (!stack[0]) return null;
  const { file, line } = stack[0], site = { file, line };
  stacks.set(site, stack);
  return site;
}

function relative(root: string, file: string): string {
  const style = onWindows(root).windows ? path.win32 : path.posix;
  return slashes(style.relative(root, file));
}
