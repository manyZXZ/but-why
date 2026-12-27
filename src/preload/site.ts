import { readFileSync, realpathSync } from 'node:fs';
import { findSourceMap, SourceMap, type SourceMapPayload } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Site } from '../shared/protocol.js';
import { receiveTexts } from './loader.js';
import { transformSource } from './transform.js';

export interface Frame { file: string; line: number; column: number }

/** A source map, unread until somebody needs it. Its sources are relative to `base`, behind `root`. */
interface Kept { base: string; bytes: Buffer; root?: string; map?: SourceMap | null }

export const projectRoot = realPath(process.env.BUT_WHY_ROOT ?? process.cwd());
const ownFolder = new URL('.', import.meta.url).href;
const ownPath = fileURLToPath(ownFolder);

// By path with "/", and by address for a module that Next.js replaced while it ran. Null: seen, has no source map.
const kept = new Map<string, Kept | null>();
const none = Buffer.alloc(0);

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
      return [{ file, line, column: site.getColumnNumber() ?? 1 }];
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

/** Remembers the source map of a file while it loads: later, a file beside it may already hold a newer one. */
export function keepSource(file: string, source: string): void {
  if (inPackage(file)) return;
  const address = lastAddress('sourceMappingURL', source);
  const base = urlOf(file).split('?')[0]!;
  let bytes: Buffer | null = null;
  try {
    if (address) bytes = address.startsWith('data:') ? bytesIn(address) : readFileSync(new URL(address, base));
  } catch {
    // the map is not there: the file counts as one without
  }
  kept.set(file.includes('?') ? file : pathOf(file), bytes && { base, bytes });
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
  if (file) keepSource(file, code);
  return transformSource(file ?? '', code);
}

function mapOf(file: string): Kept & { map: SourceMap } | null {
  receiveTexts();
  const name = kept.has(file) ? file : pathOf(file.split('?')[0]!);
  if (!kept.has(name)) {
    try {
      keepSource(name, readFileSync(name, 'utf8'));
    } catch {
      kept.set(name, null);
    }
  }
  const own = kept.get(name);
  if (own && own.map === undefined) read(own);
  const map = own?.map ?? findSourceMap(file);
  return map ? { base: urlOf(file), bytes: none, ...own, map } : null;
}

function read(own: Kept): void {
  try {
    const payload: SourceMapPayload = JSON.parse(own.bytes.toString());
    own.root = payload.sourceRoot;
    own.map = new SourceMap(payload);
  } catch {
    own.map = null;                                          // a broken map is the app's business
  }
  own.bytes = none;
}

/** The place in the code that the person wrote; the place as it stands when no source map tells it. */
export function mapFrame({ file, line, column }: Frame): { file: string; line: number; mapped: boolean } {
  const found = inPackage(file) ? null : mapOf(file);
  const entry = found?.map.findEntry(line - 1, column - 1);
  if (found && entry && 'originalSource' in entry && entry.originalSource) {
    const source = (found.root ?? '') + entry.originalSource;
    const original = isAbsolute(source) ? slashes(source) : pathOf(addressOf(source, found.base));
    if (isAbsolute(original)) return { file: original, line: entry.originalLine + 1, mapped: true };
  }
  return { file: pathOf(file), line, mapped: false };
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
    return { file: relative(root, file), line };
  }
  return null;
}

function relative(root: string, file: string): string {
  const style = onWindows(root).windows ? path.win32 : path.posix;
  return slashes(style.relative(root, file));
}
