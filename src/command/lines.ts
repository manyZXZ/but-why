import { DRIVERS } from '../preload/transform.js';
import type { texts } from '../shared/text.js';
import type { Watching } from './shared-collector.js';

/** What a page uses to ask a database by itself. The collector says so once it has heard of a request. */
export const IN_PAGE = 'supabase-js (browser)';
/** Libraries the tool watches: package name, shown name. */
const LIBRARIES = [...[...DRIVERS].map(([shown, name]) => [name, shown] as const), ['drizzle-orm', 'Drizzle'], ['@prisma/client', 'Prisma'], ['@supabase/supabase-js', IN_PAGE]] as const;
/** Packages that are watched in one place and not in another: what is said of them when a server loads one. */
const ON_SERVER = new Map([['@supabase/supabase-js', 'supabase-js (server)']]);
/** Drizzle can run its queries with these packages too, where the tool does not see them. */
const OTHER_DRIVERS = ['@neondatabase/serverless', '@libsql/client'];
/** The name of one of them, as a process tells it. */
export const LIBRARY = new RegExp(`^(?:${LIBRARIES.map(([, shown]) => shown.replace(/[.()]/g, '\\$&')).join('|')})(?![\\w.-])`);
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

  constructor(private readonly text: (typeof texts)['en']['command'], private readonly write: (line: string) => void) {}

  /** `packages`: the dependencies of the project. */
  start(packages: string[], unwatched: readonly string[]): void {
    const has = (name: string): boolean => packages.includes(name), onOther = ![...DRIVERS.values()].some(has) && OTHER_DRIVERS.some(has);
    this.libraries = LIBRARIES.filter(([name]) => has(name) && !(name === 'drizzle-orm' && onOther)).map(([, shown]) => shown);
    this.list(this.text.willWatch, this.libraries, unwatched.filter((name) => has(name) && !ON_SERVER.has(name)));
    this.later(() => {
      if (!this.seen.has('server')) this.say(this.text.noServer);
    });
  }

  /** Something about the processes of this command. The names come from the preload and from the collector's `notice`. */
  heard({ name, known }: Watching): void {
    const { text, seen } = this, isFirst = !seen.has('server');
    seen.add(name);
    if (/^(?:http2?$|production$|switched off$|Node )/.test(name)) seen.add('server');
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
    const [, node] = /^Node (.+)/.exec(name) ?? [], [library] = LIBRARY.exec(name) ?? [];
    if (node) this.explain(isNew(node) ? text.switchedOut(node) : text.oldNode(node));
    else if (library && !known) this.explain(name === library ? text.unknownVersion(name) : library === 'Prisma' ? text.prisma : text.unsupportedVersion(name), library);
    else this.gather({ name: ON_SERVER.get(name) ?? name, known });
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
  }

  private explain(line: string, library?: string): void {
    this.explained = true;
    if (library) this.settled.add(library);
    this.fresh = this.fresh.filter(({ name }) => !library || !name.startsWith(library));
    this.say(line);
  }

  private gather(loaded: Watching): void {
    if (this.named.has(loaded.name)) return;
    this.named.add(loaded.name);
    if (this.fresh.push(loaded) > 1) return;
    this.later(() => {
      const loaded = this.fresh.filter(({ known }) => known).map(({ name }) => name), packages = this.fresh.filter(({ known }) => !known).map(({ name }) => name);
      this.list(this.text.watching, LIBRARIES.flatMap(([, shown]) => loaded.filter((name) => name.startsWith(shown))), packages);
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
    else if (!this.seen.has('other library')) this.say(this.text.noLibrary);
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
