import type { Stored } from '../shared/protocol.js';

const SET = /^\s*set\s+(?:(local|session)\s+)?(?:schema\s|"?search_path"?\s*(?:=|to\b)\s*(default\b)?)/i;
const RESET = /^\s*(?:reset\s+(?:"?search_path\b|all\b)|discard\s+all\b)/i;
/** An argument, perhaps with calls in it, one inside another. */
const ANY = String.raw`(?:[^()]|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))*?`;
/** The first argument is the name, the third says whether it is only for this transaction. Each may be a parameter. */
const SET_CONFIG = new RegExp(String.raw`\bset_config\s*\(\s*(?:'search_path'|\$(\d+))(?:\s*::\s*\w+)?\s*,(?:${ANY},\s*(?:'?(\w+)'?|\$(\d+))(?:\s*::\s*\w+)?\s*\))?`, 'gi');
const YES = /^(?:true|t|yes|y|on|1)$/i;

/** False: no statement in this text changes a search path. */
export const mayChangePath = (text: string): boolean =>
  /search_path|\bset_config\b|\bset\s+(?:local\s+|session\s+)?schema\b|\b(?:reset|discard)\s+all\b/i.test(text);

/** What one statement, without comments, does to the search path. `local`: only until the transaction ends. */
function changeOf(statement: string, params: Stored[]): { own: boolean; local: boolean } | null {
  if (RESET.test(statement)) return { own: false, local: false };
  const [set, scope, start] = SET.exec(statement) ?? [];
  if (set) return { own: !start, local: scope?.toLowerCase() === 'local' };
  const param = (number: string): string => String(params[Number(number) - 1]);
  const calls = [...statement.matchAll(SET_CONFIG)].filter(([, name]) => !name || param(name).toLowerCase() === 'search_path');
  return calls.length ? { own: true, local: calls.every(([, , local = '', number]) => YES.test(number ? param(number) : local)) } : null;
}

/**
 * Whether a connection has another search path than the one it began with. Then the name of a table without its schema
 * tells nothing. A text outside of a transaction is one by itself.
 */
export class SearchPath {
  own = false;                                               // now
  private kept = false;                                      // after a COMMIT
  private before = false;                                    // after a ROLLBACK
  private savepoints: { name: string | null; own: boolean; kept: boolean }[] = [];          // the newest first

  follow(statement: string, params: Stored[]): void {
    const change = changeOf(statement, params);
    if (!change) return;
    this.own = change.own;
    if (!change.local) this.kept = change.own;
  }

  savepoint(name: string | null): void {
    this.savepoints.unshift({ name, own: this.own, kept: this.kept });
  }

  /** The savepoints after this one are gone then. */
  rollbackTo(name: string | null): void {
    const at = this.indexOf(name);
    if (at < 0) return this.savepoint(name);                 // it comes from a text that has failed, see `lose`
    this.savepoints.splice(0, at);
    ({ own: this.own, kept: this.kept } = this.savepoints[0]!);
  }

  release(name: string | null): void {
    this.savepoints.splice(0, this.indexOf(name) + 1);
  }

  /** Several can have one name: the newest counts. */
  private indexOf(name: string | null): number {
    return this.savepoints.findIndex((savepoint) => savepoint.name === name);
  }

  end(committed: boolean): void {
    this.own = this.kept = this.before = committed ? this.kept : this.before;
    this.savepoints = [];
  }

  /**
   * A text of several statements has failed, and how far it came is not known. So each path may be any of those that were
   * there before, or a new one if a statement `moves` it.
   */
  lose(moves: boolean): void {
    this.kept ||= moves || this.before || this.savepoints.some(({ kept }) => kept);
    this.own ||= this.kept || this.savepoints.some(({ own }) => own);
    this.before ||= this.kept;
    for (const savepoint of this.savepoints) ({ own: savepoint.own, kept: savepoint.kept } = this);
  }
}
