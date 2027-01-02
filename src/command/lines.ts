import { DRIVERS } from '../preload/transform.js';
import { texts } from '../shared/text.js';
import { PYTHON_UNWATCHED, PYTHON_WATCHED } from './python-packages.js';
import type { Watching } from './shared-collector.js';

/** What a page uses to ask a database by itself. The collector says so once it has heard of a request. */
export const IN_PAGE = 'supabase-js (browser)';
/** Libraries the tool watches: package name, shown name. */
const LIBRARIES = [...[...DRIVERS].map(([shown, name]) => [name, shown] as const), ['drizzle-orm', 'Drizzle'], ['@prisma/client', 'Prisma'], ['@supabase/supabase-js', IN_PAGE]] as const;
/** Those of Python: the frameworks, and the drivers that talk to a database. `sqlite3` comes with Python, so no project asks for it. */
const FRAMEWORKS = ['Django', 'Flask', 'FastAPI', 'Starlette'], PYTHON_DRIVERS = ['sqlite3', 'psycopg', 'psycopg2', 'PyMySQL', 'mysqlclient'];
const PYTHON = [...FRAMEWORKS, ...PYTHON_DRIVERS];
/** The shown names in the order of the line. */
const SHOWN = [...LIBRARIES.map(([, shown]) => shown), ...PYTHON];
/** Packages that are watched in one place and not in another: what is said of them when a server loads one. */
const ON_SERVER = new Map([['@supabase/supabase-js', 'supabase-js (server)']]);
/** Drizzle can run its queries with these packages too, where the tool does not see them. */
const OTHER_DRIVERS = ['@neondatabase/serverless', '@libsql/client'];
const startsWithOne = (names: string[]): RegExp => new RegExp(`^(?:${names.map((name) => name.replace(/[.()]/g, '\\$&')).join('|')})(?![\\w.-])`);
/** The name of a library that talks to a database, as a process tells it. A framework of Python is none. */
export const LIBRARY = startsWithOne([...LIBRARIES.map(([, shown]) => shown), ...PYTHON_DRIVERS]);
const NAMED = startsWithOne(SHOWN), OF_PYTHON = startsWithOne(PYTHON), OF_NODE = startsWithOne(LIBRARIES.map(([, shown]) => shown));
/** One of Python with its version, as only a process of Python tells it. */
export const PYTHON_LOADED = new RegExp(`^(?:${PYTHON.join('|')}) \\d`);
/** The name of a host, with or without its port. A long one comes shortened: `…` stands for what is left out. */
const HOST = /^…?[\w.:[\]-]{1,100}…?$/;
/** What a line cannot be steered with. */
const shown = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, '?');
/** Whether this is the library `shown`, with or without its version. */
const isOf = (name: string, shown: string): boolean => name === shown || name.startsWith(`${shown} `);
const PATIENCE = 30_000;                                     // ms until it says what it did not see
const SOON = 4_000;                                          // ms after the first answer: by then the app has loaded what this page needs
const TOGETHER = 1_000;                                      // ms: what is loaded in this time shares a line

/** Whether a Node of this version can load the tool. If one did not, a switch of its own is the reason. */
export function isNew(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 15);
}

/** Says in the terminal what is watched, what is not and what to do next, every line once. An ordinary project gets four lines at most. */
export class Lines {
  private readonly said = new Set<string>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly seen = new Set<string>();                 // every name that was heard, and 'server'
  private readonly named = new Set<string>();                // libraries and packages that have been in a line
  private readonly settled = new Set<string>();              // libraries with a line that says why they are not watched
  private libraries: string[] = [];
  private fresh: Watching[] = [];                            // loaded a moment ago, the line about them is still to come
  private explained = false;                                 // a line has said why the tool may not see what the app reads
  private isPython = false;                                  // the project is one of Python
  private held: Watching[] | null = null;                    // a process of Python has switched off: drivers of Python that wait for a framework

  private readonly tool: (typeof texts)['en']['tool'];      // in the language of `text`

  constructor(private readonly text: (typeof texts)['en']['command'], private readonly write: (line: string) => void) {
    this.tool = text === texts.tr.command ? texts.tr.tool : texts.en.tool;
  }

  /** `packages`: the dependencies of the project. `python`: for a project of Python, those that `pythonPackagesOf` gives. */
  start(packages: string[], unwatched: readonly string[], python?: string[]): void {
    const has = (name: string): boolean => packages.includes(name), onOther = ![...DRIVERS.values()].some(has) && OTHER_DRIVERS.some(has);
    this.libraries = LIBRARIES.filter(([name]) => has(name) && !(name === 'drizzle-orm' && onOther)).map(([, shown]) => shown);
    this.isPython = python !== undefined;
    const ofPython = new Set((python ?? []).flatMap((name) => PYTHON_WATCHED.get(name) ?? []));
    if (ofPython.has('FastAPI')) ofPython.delete('Starlette');       // FastAPI brings it along
    this.list(this.text.willWatch, [...this.libraries, ...PYTHON.filter((shown) => ofPython.has(shown))],
      [...unwatched.filter((name) => has(name) && !ON_SERVER.has(name)), ...PYTHON_UNWATCHED.filter((name) => python?.includes(name))]);
    this.later(() => {
      if (!this.seen.has('server')) this.say(this.isPython ? this.text.noPythonServer : this.text.noServer);
    });
  }

  /** Something about the processes of this command. The names come from the preload and from the collector's `notice`. */
  heard({ name, known }: Watching): void {
    const { text, seen } = this, isFirst = !seen.has('server');
    seen.add(name);
    if (/^(?:http2?$|production$|switched off$|Node |gevent$|Django DEBUG$|noScript |otherName |otherAddress )/.test(name)) seen.add('server');
    const [, reason] = /^switched off: (.+)$/s.exec(name) ?? [];       // a process of Python writes nothing itself
    const [, file] = /^file (.+)$/s.exec(reason ?? '') ?? [];          // of the app, in the place of a module of Python
    if (reason) return seen.add('server'), this.switchedOff(this.tool.off(reason === 'production' ? this.tool.production : file ? this.tool.ownFile(shown(file)) : shown(reason)));
    if (this.ofPython(name)) return;
    switch (name) {
      case 'http': case 'other page': case 'other library': case 'other command': case 'Drizzle query': case 'Prisma query': return;
      case 'switched off': return;                           // the process has said why
      case 'page': case 'library': return this.ready();
      case 'response': case 'elsewhere': return this.later(() => this.nothing(), SOON);
      case 'call': return this.later(() => this.noPage(), SOON);
      case 'query': return this.later(() => this.noQuery());
      case 'production': return isFirst ? this.explain(text.production) : undefined;       // else a helper next to the app
      case 'http2': return this.explain(text.http2);
      case 'Next.js (webpack)': return this.explain(text.webpack);
      case 'Drizzle on another driver':
        return this.later(() => {                            // an app may load several drivers, and use one that is watched here
          if (![...this.named].some((one) => one.startsWith('Drizzle'))) this.explain(text.drizzle, 'Drizzle');
        }, TOGETHER);
    }
    const [, node] = /^Node (.+)/.exec(name) ?? [], [library] = NAMED.exec(name) ?? [];
    if (node) this.explain(isNew(node) ? text.switchedOut(node) : text.oldNode(node));
    else if (library && !known) this.explain(name === library ? text.unknownVersion(name) : library === 'Prisma' ? text.prisma : text.unsupportedVersion(name), library);
    else this.gather({ name: ON_SERVER.get(name) ?? name, known });
  }

  /** What only a process of Python says. False: this is nothing of that. */
  private ofPython(name: string): boolean {
    const { text, tool } = this, [kind, ...rest] = name.split(' '), word = rest.join(' ');
    const [, sqlite] = /^SQLite (\S+)$/.exec(name) ?? [];
    if (name === 'gevent') this.switchedOff(text.gevent);
    // Django is only named by a process that watches: then what waits is that one's, not of the process with DEBUG = False.
    else if (name === 'Django DEBUG') this.switchedOff(text.djangoDebug, this.hasFramework());
    else if (name === 'sqlite3 :memory:') this.explain(text.memory);
    else if (sqlite) this.explain(text.oldSqlite(sqlite));
    else if (!word) return false;
    // The path and the names come with a request. Once is enough for the path, as in Node; its query can hold a token.
    else if (kind === 'noScript') {
      if (!this.seen.has('noScript')) this.explain(tool.noScript(shown(word.split('?')[0]!)));
      this.seen.add('noScript');
    // Who asked has sent these names: the terminal gets nothing that is none.
    } else if (kind === 'otherName') {
      if (rest.length === 2 && rest.every((one) => HOST.test(one))) this.explain(tool.otherName(rest[0]!, rest[1]!));
    } else if (kind === 'otherAddress') {
      if (HOST.test(word)) this.explain(tool.otherAddress(word));
    }
    // From the collector: a word for why the catalog of a database could not be read.
    else if (kind === 'noReader' || kind === 'noWay') {
      const reason = word === 'pglite' ? tool.pglite : Object.hasOwn(tool.reasons, word) ? tool.reasons[word as keyof typeof tool.reasons] : tool.errorCode(shown(word));
      this.say(kind === 'noWay' ? tool.nothing(reason) : tool.noReader(reason));
    } else return false;
    return true;
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
  }

  /**
   * A process of Python watches nothing: what it had loaded before it knew, as `runserver` of Django opens the database first, is not said to be watched, and neither
   * is a driver that is heard after this line. The collector passes each name on once, so they are kept, and named with the framework of a process that does watch.
   * What a process of Node beside it has loaded stays.
   */
  private switchedOff(line: string, isOthers = false): void {
    const taken = isOthers ? [] : this.fresh.filter(({ name }) => OF_PYTHON.test(name));
    for (const { name } of taken) this.named.delete(name);
    this.held = [...this.held ?? [], ...taken];
    this.fresh = this.fresh.filter((one) => !taken.includes(one));
    this.explain(line);
  }

  /** Whether a framework of Python has been named, or waits to be. */
  private hasFramework(): boolean {
    return [...this.named].some((name) => FRAMEWORKS.some((framework) => isOf(name, framework)));
  }

  private explain(line: string, library?: string): void {
    this.explained = true;
    if (library) this.settled.add(library);
    this.fresh = this.fresh.filter(({ name }) => !library || !isOf(name, library));
    this.say(line);
  }

  private gather(loaded: Watching): void {
    if (this.named.has(loaded.name)) return;
    if (this.held && OF_PYTHON.test(loaded.name) && !this.hasFramework()) {       // behind a framework there is none to wait for
      if (!FRAMEWORKS.some((framework) => isOf(loaded.name, framework))) return void this.held.push(loaded);
      const held = this.held;
      this.held = null;
      for (const one of [loaded, ...held]) this.gather(one);
      return;
    }
    this.named.add(loaded.name);
    if (this.fresh.push(loaded) > 1) return;
    this.later(() => {
      const loaded = this.fresh.filter(({ known }) => known).map(({ name }) => name), packages = this.fresh.filter(({ known }) => !known).map(({ name }) => name);
      this.list(this.text.watching, SHOWN.flatMap((shown) => loaded.filter((name) => isOf(name, shown))), packages);
      this.fresh = [];
      this.ready();
    }, TOGETHER);
  }

  private list(watched: (names: string) => string, libraries: string[], packages: string[]): void {
    for (const name of packages) this.named.add(name);
    const parts = [...(libraries.length ? [watched(libraries.join(', '))] : []), ...(packages.length ? [this.text.notWatched(packages.join(', '))] : [])];
    if (parts.length) this.say(parts.join('; '));
  }

  /** The next step, once a page has the tool's script and there is something to show on it. */
  private ready(): void {
    if (this.seen.has('page') && this.seen.has('library') && !this.fresh.length) this.say(this.text.ready);
  }

  /** Nothing in this app is for the tool so far. */
  private nothing(): void {
    if (this.seen.has('library') || this.explained) return;
    if (this.seen.has('elsewhere')) this.say(this.text.elsewhere);
    else if (!this.seen.has('other library')) {
      const heard = [...this.seen], ofPython = heard.some((name) => OF_PYTHON.test(name)) && !heard.some((name) => OF_NODE.test(name));
      this.say(this.isPython || ofPython ? this.text.noPythonLibrary : this.text.noLibrary);
    }
  }

  /** A page of another server asks this one, and none came past here. Not when another command runs under the tool: that one may well have it. */
  private noPage(): void {
    if (this.seen.has('library') && !['page', 'other page', 'other command'].some((name) => this.seen.has(name))) this.say(this.text.noPage);
  }

  private noQuery(): void {
    if (this.seen.has('Next.js (webpack)')) return;          // there the queries come through `pg`, and the line about webpack has said enough
    for (const library of ['Drizzle', 'Prisma']) {
      if (this.libraries.includes(library) && !this.settled.has(library) && !this.seen.has(`${library} query`)) this.say(this.text.noQuery(library));
    }
  }

  private later(step: () => void, wait = PATIENCE): void {
    this.timers.add(setTimeout(step, wait));
  }

  private say(line: string): void {
    if (this.said.has(line)) return;
    this.said.add(line);
    this.write(line);
  }
}
