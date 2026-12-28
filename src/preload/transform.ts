/** Packages that talk to a database in a way the tool cannot see. */
export const UNWATCHED: readonly string[] = ['pg-native', 'ioredis', 'redis',
  '@neondatabase/serverless', '@libsql/client', '@supabase/supabase-js'];

/** Libraries that talk to a database for the app and are watched themselves: the name the tool shows, and the package. */
export const DRIVERS: ReadonlyMap<string, string> = new Map([['pg', 'pg'], ['postgres.js', 'postgres'], ['mysql2', 'mysql2'], ['better-sqlite3', 'better-sqlite3'], ['MongoDB', 'mongodb']]);
/** The sessions of Drizzle on them, without the word `Session`. */
const WATCHED_SESSIONS = /^(?:NodePg|PostgresJs|MySql2|BetterSQLite)$/;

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
const drizzleSession = patch(/static \[ (?:entityKind|[\w$]+ \. entityKind|[\w$]+ \[ "entityKind" \]) \] = "(\w+)Session"/, '').find;
// In a block of its own: the rest of this minified function may use the name `bw` for something else.
const prismaRuns = patch(/(_request \( ([\w$]+) \) \{)(?= \2 \. otelParentCtx = this \. _tracingHelper \. getActiveContext \( \) ;)/,
  '$1{const bw=globalThis.__BUT_WHY__?.prisma(this,$2);if(bw)return bw;}');
const creator =
  /(return\s+function \( ([\w$]+) (?:, [\w$]+ )?\) \{)(?= let\s+[\w$]+ , [\w$]+ = \( ([\w$]+) = [\w$]+ \) => \{ try \{ return\s+\3 === void\s+0 \|\| \3 \?\. kind === "itx")/;
const prismaCreated = patch(creator, '$1$2=globalThis.__BUT_WHY__?.prismaBorn($2)??$2;');
// Around it is a function that every client calls in its constructor. Only 5 and 6 may read their address from a variable.
const prismaMade = patch(new RegExp(`(?<=\\{ )${creator.source}(?=[^]*inlineDatasources)`),
  'const butWhy=globalThis.__BUT_WHY__?.prismaMade?.();$1$2=globalThis.__BUT_WHY__?.prismaBorn($2,butWhy)??$2;');
const hotUpdate = patch(/(\( 0 , eval \) \( `\(require\) => \$\{ )(code)(?= \}` \) \( require \))/,
  '$1globalThis.__BUT_WHY__?.hot($2) ?? $2');

/** The places in the driver `mongodb`, by the end of the path. An app can have the package under another name, so that does not count. */
const mongoRuns = patch(/(async\s+function\s+executeOperation \( client , operation , timeoutContext \) \{)([^]*?return\s+await\s+)((?:tryOperation|executeOperationWithRetries) \( operation , \{[^{}]*\} \))( ; \} finally \{ if \([^{}]*\{ await\s+session \. endSession \( \) ; \} \})( \})/,
  '$1const bw=globalThis.__BUT_WHY__?.mongo(client,operation,require);try{$2[bw?.enter(),$3,bw?.leave()][1]$4}catch(error){bw?.failed(error);throw error;}finally{bw?.done();}$5');
const mongoSends = patch(/(this \. makeSections \( buffers , command \)[^]*?)(return\s+buffers ;)/, '$1globalThis.__BUT_WHY__?.mongoSent(this.requestId,buffers);$2');
const mongoGets = patch(/(class\s+OpMsgResponse[^]*?const\s+bin = this \. data \. subarray \([^()]*\) ;)/, '$1globalThis.__BUT_WHY__?.mongoGot(this.responseTo,bin);');
const mongoCursorMade = patch(/(constructor \( client , namespace , options = \{ \} \) \{ super \( \) ;)/, '$1globalThis.__BUT_WHY__?.mongoCursor(this);');
const mongoCursorOpens = patch(/(= await\s+)(this \. _initialize \( this \. cursorSession \))/, '$1(globalThis.__BUT_WHY__?.mongoOpens(this),$2)');
const mongoCursorGoesOn = patch(/(executeOperation \) \( )(this \. cursorClient , getMoreOperation)/, '$1(globalThis.__BUT_WHY__?.mongoMore(this,getMoreOperation),this.cursorClient),getMoreOperation');

const inFiles: { file: RegExp; name: string; needs: Patch[] }[] = [
  { file: /\/lib\/operations\/execute_operation\.js$/, name: 'MongoDB', needs: [mongoRuns] },
  { file: /\/lib\/cmap\/commands\.js$/, name: 'MongoDB', needs: [mongoSends, mongoGets] },
  { file: /\/lib\/cursor\/abstract_cursor\.js$/, name: 'MongoDB', needs: [mongoCursorMade, mongoCursorOpens, mongoCursorGoesOn] },
];

const anywhere: [library: string, patch: Patch][] = [
  ['Drizzle', queryCreated], ['Drizzle', queryRuns], ['Drizzle', selectCreated], ['Prisma', prismaRuns],
  ['Prisma', prismaMade], ['Prisma', prismaCreated],         // the second one only where the first did not fit
];

const atEnd: [path: string, code: string][] = [
  ['/pg/lib/client.js', ';globalThis.__BUT_WHY__?.pgClient(module.exports,typeof defaults==="object"?defaults:{},typeof Connection==="function"?Connection:null);'],
  ['/pg-pool/index.js', ';globalThis.__BUT_WHY__?.pgPool(module.exports);'],
];

/** Files that always hold the text the tool looks for. Without it, this version of the library cannot be watched. */
const known: { file: RegExp; name: string; needs: Patch[] }[] = [
  { file: /\/@prisma\/client\/runtime\/(?:library|binary|client)\.m?js$/, name: 'Prisma', needs: [prismaRuns, prismaCreated] },
  { file: /\/drizzle-orm\/query-promise\.c?js$/, name: 'Drizzle', needs: [queryCreated, queryRuns] },
  { file: /\/drizzle-orm\/pg-core\/query-builders\/select\.c?js$/, name: 'Drizzle', needs: [selectCreated] },
  ...inFiles,
];

const isPatched = (source: string): boolean => source.includes('__BUT_WHY__');
const slashes = (file: string): string => file.replaceAll('\\', '/');

/**
 * The source with the tool's calls added, and the libraries they watch. The same text when there is nothing to add. Also what Drizzle runs
 * its queries with: 'Drizzle on a driver' that is watched and 'Drizzle on another driver', not for `pg-proxy`, where a function of the app does it.
 */
export function patchSource(file: string, source: string): { text: string; libraries: string[] } {
  // Half a patch would miss queries without a word, so a library that cannot be watched stays as it is.
  if (isPatched(source) || unwatched(file, source)) return { text: source, libraries: [] };
  const path = slashes(file);
  const libraries = new Set<string>();
  let text = source;
  for (const [library, { find, put }] of anywhere) {
    const before = text;
    text = text.replace(find, put);
    if (text !== before) libraries.add(library);
  }
  for (const { find, put } of inFiles.find(({ file }) => file.test(path))?.needs ?? []) {
    text = text.replace(find, put);
    libraries.add('MongoDB');
  }
  if (path.endsWith('/[turbopack]_runtime.js')) text = text.replace(hotUpdate.find, hotUpdate.put);
  const end = atEnd.find(([name]) => path.endsWith(name));
  for (const [, driver = ''] of source.matchAll(drizzleSession)) {
    if (!/^(?:Pg|MySql|SQLite|SingleStore|Gel|PgRemote)$/.test(driver)) libraries.add(WATCHED_SESSIONS.test(driver) ? 'Drizzle on a driver' : 'Drizzle on another driver');
  }
  // An ES module at such a path is not the library, and has no `module`.
  if (end && /\bmodule\s*\.\s*exports\b/.test(source)) {
    const endsInComment = /\/\/.*$/.test(text);      // compilers leave one there, with a source map
    text += endsInComment ? `\n${end[1]}` : end[1];
    libraries.add('pg');
  }
  return { text, libraries: [...libraries] };
}

export const transformSource = (file: string, source: string): string => patchSource(file, source).text;

/** The library this file belongs to, if the tool cannot watch it. */
export function unwatched(file: string, source: string): string | null {
  const path = slashes(file);
  const library = known.find((candidate) => candidate.file.test(path));
  if (library) return isPatched(source) || library.needs.every(({ find }) => source.search(find) >= 0) ? null : library.name;
  const inPackage = path.split('/node_modules/').slice(1).pop();
  return UNWATCHED.find((name) => inPackage?.startsWith(`${name}/`)) ?? null;
}
