import { mongoFiles } from './mongo-patches.js';

/** Packages that talk to a database in a way the tool cannot see. */
export const UNWATCHED: readonly string[] = ['pg-native', 'ioredis', 'redis',
  '@neondatabase/serverless', '@libsql/client', '@supabase/supabase-js'];

/** Libraries that talk to a database for the app and are watched themselves: the name the tool shows, and the package. */
export const DRIVERS: ReadonlyMap<string, string> = new Map([['pg', 'pg'], ['postgres.js', 'postgres'], ['mysql2', 'mysql2'], ['better-sqlite3', 'better-sqlite3'], ['MongoDB', 'mongodb'], ['Mongoose', 'mongoose']]);
/** The sessions of Drizzle on them, without the word `Session`. */
const WATCHED_SESSIONS = /^(?:NodePg|PostgresJs|MySql2|BetterSQLite)$/;

/** word: stands in the same file of the library. A text without it is not searched, because some searches take long. */
export interface Patch { find: RegExp; put: string; word?: string }

/** A space in the pattern stands for any white space or none: the same code arrives formatted, bundled and minified. */
const patch = (pattern: RegExp, put: string, word = ''): Patch => ({ find: new RegExp(pattern.source.replaceAll(' ', '\\s*'), 'g'), put, word });

// Every `put` keeps the matched text ($1, $2) and adds to it without a line break, so that line numbers stay right.
const queryCreated = patch(/(\[ Symbol \. toStringTag \] = )("QueryPromise")(?= ;)/,
  '$1(globalThis.__BUT_WHY__?.born(this), $2)');
const queryRuns = patch(/(then \( onFulfilled , onRejected \) \{ return\s+)(this \. execute \( \))(?= \. then \()/,
  '$1(globalThis.__BUT_WHY__?.run(this, () => this.execute()) ?? $2)');
const selectCreated = patch(/(static \[ (?:entityKind|[\w$]+ \. entityKind|[\w$]+ \[ "entityKind" \]) \] = "(?:Pg|MySql|SQLite)Select" ;)/,
  '$1 #butWhy = globalThis.__BUT_WHY__?.born(this);');
const drizzleSession = patch(/static \[ (?:entityKind|[\w$]+ \. entityKind|[\w$]+ \[ "entityKind" \]) \] = "(\w+)Session"/, '').find;
// `mysql2` is often bundled into the app, so its files are known by what is in them. Older versions call the first two classes `Connection` and `Pool`.
// esbuild writes `module2.exports` and `var Pool = class`. Webpack may keep a module as text between quotes, so what is added has none.
const mysqlConnection = patch(/(module\d* \. exports = ((?:Base)?Connection\d*) ;)(?<=static\s+createQuery \([^]*?)/, '$1globalThis.__BUT_WHY__?.mysql(`connection`,$2);');
const mysqlPool = patch(/(module\d* \. exports = ((?:Base)?Pool\d*) ;)(?<=(?:class\s+(?:Base)?Pool\d*|\b(?:Base)?Pool\d* = class(?:\s+\w+)?)\s+extends\s+[\w$.]+ \{[^]*?_connectionQueue[^]*?)/, '$1globalThis.__BUT_WHY__?.mysql(`pool`,$2);');
const mysqlCluster = patch(/(module\d* \. exports = PoolCluster\d* ;)(?<=(?:class\s+(PoolNamespace\d*)|\b(PoolNamespace\d*) = class(?:\s+\w+)?) \{[^]*?)/, '$1globalThis.__BUT_WHY__?.mysql(`cluster`,$2$3);');
const mysqlStatement = patch(/(module\d* \. exports = Prepare\d* ;)(?<=(?:class\s+(PreparedStatementInfo\d*)|\b(PreparedStatementInfo\d*) = class(?:\s+\w+)?) \{[^]*?)/, '$1globalThis.__BUT_WHY__?.mysql(`statement`,$2$3);');
// From 3.12 on these two files only add `promise` to the classes in `base`.
const mysqlDerived = patch(/require \( ["']\.\/base\/(?:connection|pool)(?:\.js)?["'] \)/, '');
const mysqlOlder = (own: Patch): Patch => ({ find: new RegExp(`${own.find.source}|${mysqlDerived.find.source}`), put: '' });
// In a block of its own: the rest of this minified function may use the name `bw` for something else.
const prismaRuns = patch(/(_request \( ([\w$]+) \) \{)(?= \2 \. otelParentCtx = this \. _tracingHelper \. getActiveContext \( \) ;)/,
  '$1{const bw=globalThis.__BUT_WHY__?.prisma(this,$2);if(bw)return bw;}');
const creator =
  /(return\s+function \( ([\w$]+) (?:, [\w$]+ )?\) \{)(?= let\s+[\w$]+ , [\w$]+ = \( ([\w$]+) = [\w$]+ \) => \{ try \{ return\s+\3 === void\s+0 \|\| \3 \?\. kind === "itx")/;
const prismaCreated = patch(creator, '$1$2=globalThis.__BUT_WHY__?.prismaBorn($2)??$2;');
// Around it is a function that every client calls in its constructor. Only 5 and 6 may read their address from a variable.
const prismaMade = patch(new RegExp(`(?<=\\{ )${creator.source}(?=[^]*inlineDatasources)`),
  'const butWhy=globalThis.__BUT_WHY__?.prismaMade?.();$1$2=globalThis.__BUT_WHY__?.prismaBorn($2,butWhy)??$2;');
// The end of the constructor.
const sqliteOpened = patch(/(\[ ([\w$]+) \. cppdb \] : \{ value : new\s+[\w$]+ \. Database \([^;]*?\) \} , \. \. \. [\w$]+ \. getters ,? \} \))(?= [;}])/,
  '$1;globalThis.__BUT_WHY__?.sqlite(this,this[$2.cppdb],options)');
const hotUpdate = patch(/(\( 0 , eval \) \( `\(require\) => \$\{ )(code)(?= \}` \) \( require \))/,
  '$1globalThis.__BUT_WHY__?.hot($2) ?? $2');

// postgres.js, versions 3 and 4. A client takes its options before anything else, and each transaction in it has a handler of its own for its queries.
const postgresBorn = patch(/(this \. tagged = )(Array \. isArray \( ([\w$]+) \) && Array \. isArray \( \3 \. raw \)(?= [;,]? this \.|$)|Array \. isArray \( ([\w$]+) \. raw \)(?= [;,]? this \. strings = \4 [;,]? this \. args = [\w$]+ [;,]? this \. handler =))/,
  '$1(globalThis.__BUT_WHY__?.postgresJs.born(this), $2)', 'tagged');
const postgresMade = patch(/(([\w$]+) \. no_subscribe)(?= \|\| [^;]{0,200}?\( ([\w$]+) , \{ \.\.\. \2\b)/,
  '(globalThis.__BUT_WHY__?.postgresJs.made($3, $2), $1)', 'no_subscribe');
const postgresSql = patch(/(function\s+[\w$]+ \( ([\w$]+)(?: , [\w$]+)? \) \{ (?:return\s+)?\2 \. debug = )(([\w$]+) \. debug)(?= [;,]? (?:Object \. entries \( \4 \. types \)|\2 \. options = \4\b))/,
  '$1(globalThis.__BUT_WHY__?.postgresJs.sql($2, $4), $3)', 'no_subscribe');
// The text of `sql.file`: in version 3 its handler is one without options, version 4 copies them.
const postgresFile = patch(/(([\w$]+) \. strings = \[ [\w$]+ \])(?= [;,]? ([\w$]+) \( \2 \))/,
  '$1, globalThis.__BUT_WHY__?.postgresJs.file($2, $3)', 'no_subscribe');
const postgresFiles = patch(new RegExp(`${postgresFile.find.source}|Object \\. assign \\( [\\w$]+ , [\\w$]+ \\) [;,]? return\\s+new\\s+[^;(]+\\( \\[ \\]`), '');
// Without these patches nothing is missed but the end of a lost connection, and callbacks of a connection may count for the request that opened it.
const postgresOpens = patch(/(function\s+[\w$]+ \( \) \{ )(setTimeout \( ([\w$]+) , ([\w$]+) \? (?:Math \. max \( 0 , )?\4 \+ [\w$]+ - (?:[\w$."'\[\]]+ \. now \( \)|Number \( process \. hrtime \. bigint \( \) \/ 1000000n \)) (?:\) )?: 0 \))/,
  '$1globalThis.__BUT_WHY__ ? globalThis.__BUT_WHY__.postgresJs.open(() => $2) : $2', 'CONNECTION_CLOSED');
const postgresLease = patch(/([\w$]+ \. lease \( (?:'(?:reserve|transaction)'|"(?:reserve|transaction)")(?: , [\w$]+)? \))/,
  '(globalThis.__BUT_WHY__ ? globalThis.__BUT_WHY__.postgresJs.open(() => $1) : $1)', 'no_subscribe');
const postgresClosed = patch(/(([\w$]+) \. closed = [\w$]+ = )([\w$."'\[\]]+)(?= \. connection \()/,
  '$1(globalThis.__BUT_WHY__?.postgresJs.closed($2.backend), $3)', 'CONNECTION_CLOSED');
const postgresClosed4 = patch(/(([\w$]+) = )([\w$."'\[\]]+)(?= \. connection \( [^;]{1,180}? \) [;,]? \2 \. cause = ([\w$]+) \. fatal)/,
  '$1(globalThis.__BUT_WHY__?.postgresJs.closed($4.backend), $3)', 'CONNECTION_CLOSED');
const postgresClosed3 = patch(/([\w$]+ = )([\w$."'\[\]]+ \. now \( \)|Number \( process \. hrtime \. bigint \( \) \/ 1000000n \))(?= [;,]? [\w$]+ && [\w$]+ \. shared \. retries \+\+)(?<=\b([\w$]+) = \{ pid : null , secret : null \}[^]*?)/,
  '$1(globalThis.__BUT_WHY__?.postgresJs.closed($3), $2)', 'CONNECTION_CLOSED');
const mongo = mongoFiles(patch);

const anywhere: [library: string, patch: Patch][] = [
  ['Drizzle', queryCreated], ['Drizzle', queryRuns], ['Drizzle', selectCreated], ['Prisma', prismaRuns],
  ['Prisma', prismaMade], ['Prisma', prismaCreated],         // the second one only where the first did not fit
  ['mysql2', mysqlConnection], ['mysql2', mysqlPool], ['mysql2', mysqlCluster], ['mysql2', mysqlStatement],
  ['better-sqlite3', sqliteOpened],
  ...[postgresBorn, postgresMade, postgresSql, postgresFile, postgresOpens, postgresLease, postgresClosed, postgresClosed4, postgresClosed3].map((patch): [string, Patch] => ['postgres.js', patch]),
];

const atEnd: [path: string, code: string][] = [
  ['/pg/lib/client.js', ';globalThis.__BUT_WHY__?.pgClient(module.exports,typeof defaults==="object"?defaults:{},typeof Connection==="function"?Connection:null);'],
  ['/pg-pool/index.js', ';globalThis.__BUT_WHY__?.pgPool(module.exports);'],
];

/** Files that always hold the text the tool looks for. Without it, this version of the library cannot be watched. */
const known: { file: RegExp; name: string; needs: Patch[] }[] = [
  { file: /\/@prisma\/client\/runtime\/(?:library|binary|client)\.m?js$/, name: 'Prisma', needs: [prismaRuns, prismaCreated] },
  { file: /\/drizzle-orm\/query-promise\.c?js$/, name: 'Drizzle', needs: [queryCreated, queryRuns] },
  { file: /\/drizzle-orm\/(?:pg|mysql|sqlite)-core\/query-builders\/select\.c?js$/, name: 'Drizzle', needs: [selectCreated] },
  { file: /\/mysql2\/lib\/base\/connection\.js$/, name: 'mysql2', needs: [mysqlConnection] },
  { file: /\/mysql2\/lib\/base\/pool\.js$/, name: 'mysql2', needs: [mysqlPool] },
  { file: /\/mysql2\/lib\/connection\.js$/, name: 'mysql2', needs: [mysqlOlder(mysqlConnection)] },
  { file: /\/mysql2\/lib\/pool\.js$/, name: 'mysql2', needs: [mysqlOlder(mysqlPool)] },
  { file: /\/mysql2\/lib\/pool_cluster\.js$/, name: 'mysql2', needs: [mysqlCluster] },
  { file: /\/mysql2\/lib\/commands\/prepare\.js$/, name: 'mysql2', needs: [mysqlStatement] },
  { file: /\/better-sqlite3\/lib\/database\.js$/, name: 'better-sqlite3', needs: [sqliteOpened] },
  { file: /\/postgres\/(?:cjs\/)?src\/query\.js$/, name: 'postgres.js', needs: [postgresBorn] },
  { file: /\/postgres\/(?:cjs\/)?src\/index\.js$/, name: 'postgres.js', needs: [postgresMade, postgresSql, postgresFiles] },
  ...mongo,
];

const isPatched = (source: string): boolean => source.includes('__BUT_WHY__');
/** Turbopack can put Query in a chunk of its own. Never apply its patches across other modules. */
function sourcePath(file: string, source: string): string {
  const path = file.replaceAll('\\', '/');
  if (!path.includes('/node_modules_mongoose_lib_query_')) return path;
  const wrapper = '((__turbopack_context__';
  if (source.startsWith('module.exports=["[project]/node_modules/mongoose/lib/query.js [app-')
    && source.indexOf(wrapper) > 0 && source.indexOf(wrapper) === source.lastIndexOf(wrapper)) return '/mongoose/lib/query.js';
  return path;
}

/**
 * The source with the tool's calls added, and the libraries they watch. The same text when there is nothing to add. Also what Drizzle runs
 * its queries with: 'Drizzle on a driver' that is watched and 'Drizzle on another driver', not for `pg-proxy`, where a function of the app does it.
 */
export function patchSource(file: string, source: string): { text: string; libraries: string[] } {
  // Half a patch would miss queries without a word, so a library that cannot be watched stays as it is.
  if (isPatched(source) || unwatched(file, source)) return { text: source, libraries: [] };
  const path = sourcePath(file, source);
  const libraries = new Set<string>();
  let text = source;
  for (const [library, { find, put, word = '' }] of anywhere) {
    if (!source.includes(word)) continue;
    const before = text;
    text = text.replace(find, put);
    if (text !== before) libraries.add(library);
  }
  const own = mongo.find(({ file }) => file.test(path));
  if (own) {
    text = [...own.needs, ...(own.more ?? [])].reduce((all, { find, put }) => all.replace(find, put), text);
    libraries.add(own.name);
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
  const path = sourcePath(file, source);
  const library = known.find((candidate) => candidate.file.test(path));
  if (library) return isPatched(source) || library.needs.every(({ find }) => source.search(find) >= 0) ? null : library.name;
  const inPackage = path.split('/node_modules/').slice(1).pop();
  return UNWATCHED.find((name) => inPackage?.startsWith(`${name}/`)) ?? null;
}
