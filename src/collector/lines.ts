import { hash } from 'node:crypto';
import type { DocsEvent } from '../shared/docs.js';
import type { ObjectsEvent, Place, Site, SqlEvent } from '../shared/protocol.js';
import { isWrite, readSql, type Sent } from './sql.js';

type Query = SqlEvent | ObjectsEvent | DocsEvent;

/**
 * A call in the app's code, or one together with the block of code that led to it, wherever its line is after an edit. `kinds`: what it sent.
 * `stacks`: those it stands in.
 */
interface Code { id: string; kinds: Set<string>; stacks: Set<Stack> }
/** The calls that led to some queries, the innermost first. `pairs`: each with the block around the next one. `site`: the line of these queries. */
interface Stack { calls: Code[]; pairs: Code[]; places: Place[]; site: Site }

const MOST_STACKS = 10_000;
const MOST_KINDS = 100;                                      // of one call or block: a table for each tenant would never end
const MOST_TEXTS = 10_000;
const HEAD = 5_000;                                          // characters: a long text is a list of values, its command and table come first

/**
 * Which line of the app a query belongs to. In most apps on plain `pg` one function sends every query, as the docs of `pg` recommend.
 * Its line would stand for all of them. Who wrote the text of a query is known at once. Without a text, a line is such a function when it
 * sends queries of a kind that never came from the code which called it now: then that call counts. A loop over some tables sends all
 * of them for whoever calls it.
 * That shows only after some queries. So everything the history keeps holds the one `site` of its stack, and that changes in place.
 */
export class Lines {
  private readonly codes = new Map<string, Code>();
  private readonly stacks = new Map<string, Stack>();        // those that were used last come last
  private readonly kinds = new Map<string, string | null>(); // by the hash of the text

  /** The event with the line it belongs to. */
  async place(event: Query): Promise<Query> {
    const { stack: known, ...query } = event, places = known ?? (query.site ? [{ ...query.site, block: '', spot: `${query.site.line}` }] : []);
    if (!places.length) return query;
    const stack = this.stackOf(places), kind = await this.kindOf(query);
    // After a line has waited, V8 only knows who called it when that one waits for it. So the outermost call proves nothing.
    if (kind !== null) for (const { kinds, stacks } of [...stack.pairs, ...stack.calls.slice(0, -1)]) {
      if (kinds.has(kind) || kinds.size === MOST_KINDS) continue;
      kinds.add(kind);
      for (const each of stacks) choose(each);
    }
    return { ...query, site: stack.site };
  }

  private stackOf(places: Place[]): Stack {
    const id = JSON.stringify(places), known = this.stacks.get(id);
    const stack = known ?? { places, site: { file: '', line: 0 }, calls: places.map(({ file, block, spot }) => this.codeOf(file, block, spot)),
      pairs: places.slice(1).map((next, i) => this.codeOf(places[i]!.file, places[i]!.block, places[i]!.spot, next.file, next.block)) };
    this.stacks.delete(id);
    this.stacks.set(id, stack);
    if (known) return known;
    for (const { stacks } of [...stack.calls, ...stack.pairs]) stacks.add(stack);
    choose(stack);
    if (this.stacks.size > MOST_STACKS) this.forget(this.stacks.entries().next().value!);
    return stack;
  }

  private codeOf(...names: string[]): Code {
    const id = JSON.stringify(names);
    let code = this.codes.get(id);
    if (!code) this.codes.set(id, code = { id, kinds: new Set(), stacks: new Set() });
    return code;
  }

  private forget([id, stack]: [string, Stack]): void {
    this.stacks.delete(id);
    for (const { id, stacks } of [...stack.calls, ...stack.pairs]) {
      stacks.delete(stack);
      if (!stacks.size) this.codes.delete(id);
    }
  }

  /** The command and its main table. The rest of the text may change where a query is built. Null: it says nothing about the line. */
  private async kindOf(event: Query): Promise<string | null> {
    if (event.t === 'docs') return `${event.does} ${event.collection}`;
    // A relational query of Drizzle comes as SQL too. What raw SQL does in Prisma 5 and 6 is not in the event.
    if (event.t === 'objects') return event.via === 'prisma' && event.model !== null ? `${event.action} ${event.model}` : null;
    const id = hash('sha256', (event.dialect ?? '') + event.text.slice(0, HEAD));
    let kind = this.kinds.get(id);
    if (kind === undefined) {
      kind = await kindOfSql(event);
      if (this.kinds.size === MOST_TEXTS) this.kinds.clear();
      this.kinds.set(id, kind);
    }
    return kind;
  }
}

/** The call that wrote the text of the query. If none is known to, the innermost that sent only what the code around the next call sent through it. */
function choose({ calls, pairs, places, site }: Stack): void {
  const isAll = (kinds: Set<string>, next: Set<string>): boolean => next.size === MOST_KINDS || [...kinds].every((kind) => next.has(kind));
  const at = calls.findIndex(({ kinds }, i) => !pairs[i] || isAll(kinds, pairs[i].kinds));
  const { file, line } = places.find(({ wrote }) => wrote) ?? places[at]!;
  Object.assign(site, { file, line });
}

/** Null: no table, as in `BEGIN`, `SET` or `select 1`. */
async function kindOfSql(sent: Sent): Promise<string | null> {
  const query = await readSql({ ...sent, params: [] });
  const kinds = [...query?.inWith ?? [], ...query?.statements ?? []].flatMap((statement) => {
    const table = isWrite(statement) ? statement.target?.table ?? '' : statement.sources[0]?.table;
    return table === undefined ? [] : [`${statement.verb} ${table}`];
  });
  return [...new Set(kinds)].join(', ') || null;
}
