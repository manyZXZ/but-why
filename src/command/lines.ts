import type { texts } from '../shared/text.js';
import type { Watching } from './shared-collector.js';

/** Libraries the tool watches: package name, shown name. */
const LIBRARIES = [['pg', 'pg'], ['drizzle-orm', 'Drizzle'], ['@prisma/client', 'Prisma']] as const;
const PATIENCE = 30_000;                                     // ms until it says what it did not see
const SOON = 4_000;                                          // ms after the first answer: by then the app has loaded what this page needs

/** Says in the terminal what is watched and what is not, every line once. */
export class Lines {
  private readonly said = new Set<string>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly settled = new Set<string>();              // libraries with a query, or already named as not watched
  private libraries: string[] = [];
  private serverSeen = false;
  private pageSeen = false;
  private librarySeen = false;                               // also in another terminal of the project

  constructor(private readonly text: (typeof texts)['en']['command'], private readonly write: (line: string) => void) {}

  /** `packages`: the dependencies of the project. */
  start(packages: string[], unwatched: readonly string[]): void {
    this.libraries = LIBRARIES.filter(([name]) => packages.includes(name)).map(([, shown]) => shown);
    if (this.libraries.length) this.say(this.text.willWatch(this.libraries.join(', ')));
    for (const name of unwatched) if (packages.includes(name)) this.say(this.text.notWatched(name));
    this.later(() => {
      if (!this.serverSeen) this.say(this.text.noServer);
    });
  }

  /** Something about the processes of this command. */
  heard({ name, known }: Watching): void {
    const library = this.libraries.find((shown) => name.startsWith(shown));
    if (name === 'http') this.serverSeen = true;
    else if (name === 'http2') {
      this.serverSeen = true;
      this.say(this.text.http2);
    } else if (name.startsWith('Node ')) {
      this.serverSeen = true;                                // it may well run in there
      this.say(this.text.oldNode(name.slice(5)));
    } else if (name === 'request') {
      if (!this.pageSeen) this.later(() => this.missing());
      this.pageSeen = true;
    } else if (name === 'response') this.later(() => this.nothing(), SOON);
    else if (name === 'library') this.librarySeen = true;
    else if (name.endsWith(' query')) this.settled.add(name.slice(0, -6));
    else {
      this.say(known ? this.text.watched(name) : this.text.notWatched(name));
      if (!known && library) this.settled.add(library);
    }
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
  }

  private missing(): void {
    for (const library of ['Drizzle', 'Prisma']) {
      if (this.libraries.includes(library) && !this.settled.has(library)) this.say(this.text.noQuery(library));
    }
  }

  /** Nothing in this app is for the tool so far. Not after another line: that one names a library, or what may hide it. */
  private nothing(): void {
    const others = [...this.said].filter((line) => line !== this.text.noServer);
    if (!this.librarySeen && !others.length) this.say(this.text.noLibrary);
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
