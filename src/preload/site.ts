import { hash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { findSourceMap, SourceMap, type SourceMapPayload } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Site } from '../shared/protocol.js';
import { receiveTexts } from './loader.js';
import { transformSource } from './transform.js';

export interface Frame { file: string; line: number; column: number; script?: NodeJS.CallSite }     // script: knows which text it is from

/** What is known of the last text of a file. Its source map is unread until somebody needs it; the sources are relative to `base`, behind `root`. */
interface Kept { base: string; bytes: Buffer | null; root?: string; map?: SourceMap | null;
  sources?: Map<string, string | null>;                      // the files it was made from, with their text at that time if the map holds it
  no: number;                                                // of this load; the next one has a higher number
  hash: string; older: Set<string> }                         // of the text that runs, as V8 makes it, and of those before it

export const projectRoot = realPath(process.env.BUT_WHY_ROOT ?? process.cwd());
const ownFolder = new URL('.', import.meta.url).href;
const ownPath = fileURLToPath(ownFolder);

// By path with "/", and by address for a module that Next.js replaced while it ran. Null: cannot be read.
const kept = new Map<string, Kept | null>();
/** The files of the app that Next.js replaced while it ran, with the last text for each. */
const replaced = new Map<string, Kept>();
let loads = 0;

// All of this handles paths as text, so that it does the same on every system.
const slashes = (file: string): string => file.replaceAll('\\', '/');
const inPackage = (file: string): boolean => /[\\/]node_modules[\\/]/.test(file);
const isAbsolute = (file: string): boolean => /^(?:[a-z]:)?[\\/]/i.test(file);
const onWindows = (file: string): { windows: boolean } => ({ windows: /^(?:file:\/\/\/)?[a-z]:/i.test(file) });
const urlOf = (file: string): string => (isAbsolute(file) ? pathToFileURL(file, onWindows(file)).href : file);

function pathOf(file: string): string {
  if (!file.startsWith('file:')) return slashes(file);
  try {
    return slashes(fileURLToPath(file, onWindows(file)));
  } catch {
    return file;
  }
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
  kept.set(name, { base, bytes, no: ++loads, hash: now, older });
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
  if (file && !inPackage(file)) {
    keepSource(file, code, `(require) => ${text}`);          // this is what Next.js gives to `eval`
    const own = kept.get(file)!;
    for (const source of sourcesOf(own).keys()) replaced.set(source, own);
  }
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

/** The place in the code that the person wrote; the place as it stands when no source map tells it. */
export function mapFrame({ file, line, column }: Frame): { file: string; line: number; mapped: boolean } {
  const own = inPackage(file) ? null : keptOf(file);
  const entry = (own?.map ?? (inPackage(file) ? null : findSourceMap(file)))?.findEntry(line - 1, column - 1);
  if (entry && 'originalSource' in entry && entry.originalSource) {
    const original = originalOf(entry.originalSource, own?.map ? own : { base: urlOf(file) });
    if (isAbsolute(original)) return { file: original, line: entry.originalLine + 1, mapped: true };
  }
  return { file: pathOf(file), line, mapped: false };
}

function originalOf(source: string, { base, root = '' }: Pick<Kept, 'base' | 'root'>): string {
  return isAbsolute(root + source) ? slashes(root + source) : pathOf(addressOf(root + source, base));
}

/** Next.js writes maps in sections. */
function sourcesOf(own: Kept): Map<string, string | null> {
  if (own.map === undefined) read(own);
  if (own.sources) return own.sources;
  const { sections = [], ...whole } = (own.map?.payload ?? { sources: [] }) as SourceMapPayload & { sections?: { map: SourceMapPayload }[] };
  return own.sources = new Map([whole, ...sections.map(({ map }) => map)].flatMap(({ sources, sourcesContent }) =>
    sources.flatMap((source, i) => (source ? [[originalOf(source, own), sourcesContent?.[i] ?? null] as const] : []))));
}

function textOnDisk(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** Whether this is code of an older version of its file that still runs: after the edit, its lines are others. */
function isOutdated({ file, script }: Frame, original: string): boolean {
  const own = keptOf(file);
  if (!own) return false;
  if (own.older.size && script && own.older.has(script.getScriptHash())) return true;
  // A later text is not always a newer version: after an update Next.js reads the whole chunk, with the same code in it or, for a
  // moment, the code before.
  const later = [replaced.get(original), kept.get(chunkOf(file))].flatMap((text) => (text && text.no > own.no ? [text] : []));
  const version = later.length ? sourcesOf(own).get(original) : null;
  if (typeof version !== 'string' || version === textOnDisk(original)) return false;
  return later.some((text) => (sourcesOf(text).get(original) ?? version) !== version);
}

function addressOf(source: string, base: string): string {
  try {
    return new URL(source, base).href;
  } catch {
    return source;
  }
}

/** The first frame in the app's own code. `libraryFirst`: the file of the first frame belongs to a library. */
export function siteFromFrames(frames: Frame[], root: string, libraryFirst = false): Site | null {
  const library = libraryFirst && frames[0] ? mapFrame(frames[0]).file : null;
  for (const raw of frames) {
    // By the raw name first: the maps of Next.js's own files make them look like the app's.
    if (inPackage(raw.file)) continue;
    const { file, line, mapped } = mapFrame(raw);
    if (file === library || inPackage(file) || !isAbsolute(file) || (!mapped && file.includes('/.next/'))) continue;
    return isOutdated(raw, file) ? null : { file: relative(root, file), line };
  }
  return null;
}

function relative(root: string, file: string): string {
  const style = onWindows(root).windows ? path.win32 : path.posix;
  return slashes(style.relative(root, file));
}
