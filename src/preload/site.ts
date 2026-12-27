import { readFileSync } from 'node:fs';
import { findSourceMap, SourceMap, type SourceMapPayload } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Site } from '../shared/protocol.js';
import { transformSource } from './transform.js';

export interface Frame { file: string; line: number; column: number }
interface Kept { base: string; ref?: string; payload?: SourceMapPayload; map?: SourceMap }

export const projectRoot = process.env.BUT_WHY_ROOT ?? process.cwd();
const ownFolder = new URL('.', import.meta.url).href;
const ownPath = fileURLToPath(ownFolder);

// By the file name as it stands in a frame. Null: seen, has no source map.
const kept = new Map<string, Kept | null>();

const slashes = (file: string): string => file.replaceAll('\\', '/');
const inPackage = (file: string): boolean => /[\\/]node_modules[\\/]/.test(file);
const isUrl = (file: string): boolean => /^[a-z][a-z+.-]+:/i.test(file);
const urlOf = (file: string): string => (isUrl(file) ? file : pathToFileURL(file).href);

function pathOf(file: string): string {
  try {
    return slashes(file.startsWith('file:') ? fileURLToPath(file.split('?')[0]!) : file);
  } catch {
    return file;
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

/** Remembers the source map of a file while it loads: later the map may be a newer one. */
export function keepSource(file: string, source: string): void {
  if (inPackage(file)) return;
  const at = source.lastIndexOf('//# sourceMappingURL=');
  const ref = at < 0 ? '' : source.slice(at + 21).split(/\s/, 1)[0]!;
  if (!ref) return void kept.set(file, null);
  const base = urlOf(file).split('?')[0]!;
  try {
    kept.set(file, ref.startsWith('data:') ? { base, ref } : { base, payload: payloadOf(ref, base) });
  } catch {
    kept.set(file, null);
  }
}

/** The text of a module that Next.js replaces while it runs. Its frames carry the name behind `sourceURL`. */
export function hot(code: string): string {
  const name = /\n\/\/# sourceURL=(\S+)/.exec(code)?.[1];
  if (name) keepSource(name, code);
  return transformSource(name ?? '', code);
}

function payloadOf(ref: string, base: string): SourceMapPayload {
  if (!ref.startsWith('data:')) return JSON.parse(readFileSync(new URL(ref, base), 'utf8'));
  const comma = ref.indexOf(',');
  const data = ref.slice(comma + 1);
  return JSON.parse(ref.slice(0, comma).includes(';base64') ? Buffer.from(data, 'base64').toString('utf8') : decodeURIComponent(data));
}

function mapOf(file: string): { map: SourceMap; base: string } | null {
  if (!kept.has(file)) {
    try {
      keepSource(file, readFileSync(pathOf(file), 'utf8'));
    } catch {
      kept.set(file, null);
    }
  }
  const entry = kept.get(file);
  if (entry) {
    entry.map ??= new SourceMap(entry.payload ?? payloadOf(entry.ref!, entry.base));
    entry.payload = entry.ref = undefined;
    return { map: entry.map, base: entry.base };
  }
  const map = findSourceMap(file);
  return map ? { map, base: urlOf(file).split('?')[0]! } : null;
}

/** The place in the code the person wrote. */
export function mapFrame(frame: Frame): { file: string; line: number; mapped: boolean } {
  const found = mapOf(frame.file);
  const entry = found?.map.findEntry(frame.line - 1, frame.column - 1);
  if (!found || !entry || !('originalSource' in entry) || !entry.originalSource) return { file: pathOf(frame.file), line: frame.line, mapped: false };
  let source = entry.originalSource;
  try {
    source = new URL(source, found.base).href;
  } catch {
    // not an address: used as it is
  }
  return { file: pathOf(source), line: entry.originalLine + 1, mapped: true };
}

/** The first frame in the app's own code. `libraryFirst`: the file of the first frame belongs to a library. */
export function siteFromFrames(frames: Frame[], root: string, libraryFirst = false): Site | null {
  const library = libraryFirst && frames[0] ? mapFrame(frames[0]).file : null;
  for (const raw of frames) {
    // By the raw name first: the maps of Next.js's own files make them look like the app's.
    if (inPackage(raw.file)) continue;
    const { file, line, mapped } = mapFrame(raw);
    if (file === library || inPackage(file) || /^(?:node|turbopack):/.test(file) || (!mapped && file.includes('/.next/'))) continue;
    return { file: relative(root, file), line };
  }
  return null;
}

function relative(root: string, file: string): string {
  const style = /^[a-z]:[\\/]/i.test(root) ? path.win32 : path.posix;
  return slashes(style.relative(root, file));
}
