/** Packages that talk to a database in a way the tool cannot see. */
export const UNWATCHED: readonly string[] = ['mongodb', 'mongoose', 'postgres', 'mysql2', 'better-sqlite3', 'ioredis', 'redis',
  '@neondatabase/serverless', '@libsql/client', '@supabase/supabase-js'];

interface Patch { find: RegExp; put: string }

/** A space in the pattern stands for any white space or none: the same code arrives formatted, bundled and minified. */
const patch = (pattern: RegExp, put: string): Patch => ({ find: new RegExp(pattern.source.replaceAll(' ', '\\s*'), 'g'), put });

// Every `put` keeps the matched text ($1, $2) and adds to it without a line break, so that line numbers stay right.
const queryCreated = patch(/(\[ Symbol \. toStringTag \] = )("QueryPromise")(?= ;)/,
  '$1(globalThis.__BUT_WHY__?.born(this), $2)');
const queryRuns = patch(/(then \( onFulfilled , onRejected \) \{ return\s+)(this \. execute \( \))(?= \. then \()/,
  '$1(globalThis.__BUT_WHY__?.run(this, () => this.execute()) ?? $2)');
const selectCreated = patch(/(static \[ (?:entityKind|[\w$]+ \. entityKind|[\w$]+ \[ "entityKind" \]) \] = "PgSelect" ;)/,
  '$1 #butWhy = globalThis.__BUT_WHY__?.born(this);');
// In a block of its own: the rest of this minified function may use the name `bw` for something else.
const prismaRuns = patch(/(_request \( ([\w$]+) \) \{)(?= \2 \. otelParentCtx = this \. _tracingHelper \. getActiveContext \( \) ;)/,
  '$1{const bw=globalThis.__BUT_WHY__?.prisma(this,$2);if(bw)return bw;}');
const prismaCreated = patch(
  /(return\s+function \( ([\w$]+) (?:, [\w$]+ )?\) \{)(?= let\s+[\w$]+ , [\w$]+ = \( ([\w$]+) = [\w$]+ \) => \{ try \{ return\s+\3 === void\s+0 \|\| \3 \?\. kind === "itx")/,
  '$1$2=globalThis.__BUT_WHY__?.prismaBorn($2)??$2;');
const hotUpdate = patch(/(\( 0 , eval \) \( `\(require\) => \$\{ )(code)(?= \}` \) \( require \))/,
  '$1globalThis.__BUT_WHY__?.hot($2) ?? $2');

const anywhere = [queryCreated, queryRuns, selectCreated, prismaRuns, prismaCreated];

const atEnd: [path: string, code: string][] = [
  ['/pg/lib/client.js', ';globalThis.__BUT_WHY__?.pgClient(module.exports);'],
  ['/pg-pool/index.js', ';globalThis.__BUT_WHY__?.pgPool(module.exports);'],
];

/** Files that always hold the text the tool looks for. Without it, this version of the library cannot be watched. */
const known: { file: RegExp; name: string; needs: Patch[] }[] = [
  { file: /\/@prisma\/client\/runtime\/(?:library|binary|client)\.m?js$/, name: 'Prisma', needs: [prismaRuns, prismaCreated] },
  { file: /\/drizzle-orm\/query-promise\.c?js$/, name: 'Drizzle', needs: [queryCreated, queryRuns] },
  { file: /\/drizzle-orm\/pg-core\/query-builders\/select\.c?js$/, name: 'Drizzle', needs: [selectCreated] },
];

const isPatched = (source: string): boolean => source.includes('__BUT_WHY__');
const slashes = (file: string): string => file.replaceAll('\\', '/');

/** The source with the tool's calls added; the same text when there is nothing to add. */
export function transformSource(file: string, source: string): string {
  if (isPatched(source)) return source;
  const path = slashes(file);
  let text = source;
  for (const { find, put } of anywhere) text = text.replace(find, put);
  if (path.endsWith('/[turbopack]_runtime.js')) text = text.replace(hotUpdate.find, hotUpdate.put);
  const end = atEnd.find(([name]) => path.endsWith(name));
  // An ES module at such a path is not the library, and has no `module`.
  if (end && /\bmodule\s*\.\s*exports\b/.test(source)) {
    const endsInComment = /\/\/.*$/.test(text);      // compilers leave one there, with a source map
    text += endsInComment ? `\n${end[1]}` : end[1];
  }
  return text;
}

/** The library this file belongs to, if the tool cannot watch it. */
export function unwatched(file: string, source: string): string | null {
  const path = slashes(file);
  const library = known.find((candidate) => candidate.file.test(path));
  if (library) return isPatched(source) || library.needs.every(({ find }) => source.search(find) >= 0) ? null : library.name;
  const inPackage = path.split('/node_modules/').slice(1).pop();
  return UNWATCHED.find((name) => inPackage?.startsWith(`${name}/`)) ?? null;
}
