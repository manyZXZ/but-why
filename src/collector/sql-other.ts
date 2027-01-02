import type { SqlDialect, SqlEvent, Scalar, Stored } from '../shared/protocol.js';
import { fail, tokenize, understood } from './sql-tokens.js';
import { asksSecret, isPath, namesOnPath } from './sql-secrets.js';
import type { Token } from './sql-tokens.js';
import type { Asked, Assignment, Equality, Given, ListItem, Named, Query, Source, Statement, TableRef, Term, Write } from './sql.js';
import { amountOf, IS_DATE } from './stored.js';

/** The same as `readSql` for a database that is not Postgres. Never throws. */
export function readOther(text: string, params: Stored[], dialect: SqlDialect, names?: string[], charset = 'utf8'): Query | null {
  return understood(() => ({ statements: new Reader(tokenize(text, dialect, params, names), params, dialect, !/^(?:utf|cesu)/.test(charset)).statements(), inWith: [] }));
}

/**
 * What a result column may be called that gives a secret one: `password note`, also in a query inside of the text, in any half of a UNION and behind a name of WITH. In small letters.
 * '*': every name. '?': every name with a parameter in it, which SQLite makes of the text. Null: the text could not be read.
 */
export function secretNames({ text, params, dialect, names }: SqlEvent & { dialect: SqlDialect }, isSecret: (name: string) => boolean): Set<string> | null {
  return understood(() => {
    const reader = new Reader(tokenize(text, dialect, params, names), params, dialect, false, isSecret);
    reader.statements();
    return reader.secrets;
  });
}

/** A result's name as Python shows it when it takes the type off: `stock as "stock [int]"`. */
export const withoutType = (name: string): string => name.replace(/ ?\[[^]*$/, '');

type Range = readonly [from: number, to: number];            // of tokens, without the last one
type Ctes = (name: string) => (() => Source[]) | undefined;  // the tables behind a name of WITH
interface From { tables: Map<string, TableRef>; only: TableRef | null; sources: Source[]; hides?: Set<string>; merges?: true }
/** A column of a result: what it is called there, and whether it may hold a secret. */
interface Shown { name: string; isSecret: boolean }
const STAR: Shown[] = [{ name: '*', isSecret: false }];
/** Where a value goes. fresh: how the text calls the new row that met another one. */
interface Goal { column: string; table: string; fresh: Fresh | null }
interface Fresh { name: string | null; columns: Map<string, string> | null }                    // columns: names of their own, and those in the list

/** They neither read nor write a row that somebody could click, or only make and drop tables. */
const HARMLESS = new Set(`ALTER ATTACH CHANGE CHECK CHECKSUM COMMIT CREATE DEALLOCATE DESC DESCRIBE DETACH DO DROP END EXPLAIN FLUSH GET GRANT HANDLER HELP INSTALL KILL LOCK OPTIMIZE
  PRAGMA PREPARE PURGE REINDEX RELEASE RENAME REPAIR RESET RESIGNAL REVOKE ROLLBACK SAVEPOINT SET SHOW SIGNAL START STOP UNINSTALL UNLOCK USE VACUUM XA`.split(/\s+/));
const SETS = new Set(['UNION', 'INTERSECT', 'EXCEPT']);
const JOINS = new Set(['NATURAL', 'LEFT', 'RIGHT', 'FULL', 'INNER', 'CROSS', 'OUTER']);
/** Words behind a table that are not another name for it. */
const NO_ALIAS = new Set([...JOINS, 'JOIN', 'STRAIGHT_JOIN', 'ON', 'USING', 'USE', 'IGNORE', 'FORCE', 'INDEXED', 'NOT', 'PARTITION', 'FOR', 'SET', 'VALUES', 'SELECT', 'WHERE', 'TABLESAMPLE']);
/** Words between SELECT and its list. */
const BEFORE_LIST = ['DISTINCT', 'ALL'];
const BEFORE_LIST_OF_MYSQL = [...BEFORE_LIST, 'DISTINCTROW', 'HIGH_PRIORITY', 'STRAIGHT_JOIN', 'SQL_SMALL_RESULT', 'SQL_BIG_RESULT', 'SQL_BUFFER_RESULT', 'SQL_CACHE', 'SQL_NO_CACHE', 'SQL_CALC_FOUND_ROWS'];
const SELECT = new Set(['FROM', 'WHERE', 'GROUP', 'HAVING', 'WINDOW', 'ORDER', 'LIMIT', 'INTO', 'FOR', 'LOCK']);
const CHANGE = new Set(['WHERE', 'ORDER', 'LIMIT', 'RETURNING']), CHANGE_FROM = new Set([...CHANGE, 'FROM']);
/** Words that are a value of their own. */
const NO_COLUMN = new Set(['NULL', 'TRUE', 'FALSE', 'DEFAULT', 'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME', 'LOCALTIME', 'LOCALTIMESTAMP']);
/** The others of MySQL. In SQLite a column can have these names. */
const VALUES_OF_MYSQL = ['CURRENT_USER', 'UTC_DATE', 'UTC_TIME', 'UTC_TIMESTAMP'];
/** Signs aside: words between two values, or between a value and what belongs to it. */
const BETWEEN = new Set(['AND', 'OR', 'XOR', 'IS', 'NOT', 'LIKE', 'IN', 'BETWEEN', 'REGEXP', 'RLIKE', 'GLOB', 'MATCH', 'ESCAPE', 'DIV', 'MOD', 'COLLATE', 'SOUNDS', 'MEMBER', 'FROM', 'OVER', 'FILTER', 'AGAINST']);
const BEFORE = new Set(['EXISTS', 'BINARY', 'INTERVAL', 'DISTINCT', 'ROW', 'ANY', 'ALL', 'SOME']);
const BEHIND = /^(?:ISNULL|NOTNULL|(?:MICROSECOND|SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|QUARTER|YEAR)(?:_\w+)?)$/;
/** A query can name the same tables again and again, each time twice as often. More than two of one say no more than two. */
const MOST_SOURCES = 500, DEEPEST = 200;

const NO_CTES: Ctes = () => undefined;
const NOWHERE: TableRef = { schema: null, table: '' };       // two tables with one name
const low = (name: string) => name.toLowerCase();

class Reader {
  private readonly isMysql: boolean;
  private depth = 0;
  readonly secrets = new Set<string>();                      // see `secretNames`
  private readonly shown = new WeakMap<Statement, Shown[]>();
  private readonly answers = new Map<Token, boolean>();        // a list is read again with each one around it
  private readonly hasCase: boolean;

  constructor(private readonly tokens: Token[], private readonly params: Stored[], dialect: SqlDialect, private readonly lacksLetters: boolean,
    private readonly isSecret?: (name: string) => boolean) {
    this.isMysql = dialect === 'mysql';
    this.hasCase = isSecret !== undefined && tokens.some(({ is }) => is === 'CASE');
  }

  statements(): Statement[] {
    const found: Statement[] = [];
    let count = 0;
    for (let from = 0, to; from < this.tokens.length; from = to + 1) {
      to = this.endOf(from);
      if (to === from) continue;
      found.push(...this.statement(from, to, NO_CTES));
      count++;
    }
    // Nobody knows which of several gave the rows.
    if (count > 1) for (const statement of found) statement.list = null;
    return found;
  }

  private is(at: number, ...what: string[]): boolean {
    const token = this.tokens[at];
    return token !== undefined && token.is !== '' && what.includes(token.is);
  }

  /** The next token on the same level. */
  private after(at: number): number {
    const { close } = this.tokens[at]!;
    return close < 0 ? at + 1 : close + 1;
  }

  private find(from: number, to: number, ...what: string[]): number {
    for (let at = from; at < to; at = this.after(at)) if (this.is(at, ...what)) return at;
    return -1;
  }

  private split(from: number, to: number, ...by: string[]): Range[] {
    const parts: Range[] = [];
    let start = from;
    for (let at = from; at < to; at = this.after(at)) if (this.is(at, ...by)) {
      parts.push([start, at]);
      start = at + 1;
    }
    return [...parts, [start, to]];
  }

  /** Without the brackets around all of it. */
  private bare(from: number, to: number): Range {
    while (this.is(from, '(') && this.tokens[from]!.close === to - 1) [from, to] = [from + 1, to - 1];
    return [from, to];
  }

  /** The end of a statement. Inside a trigger or a procedure stand statements of its own. */
  private endOf(from: number): number {
    const end = (start: number) => { const at = this.find(start, this.tokens.length, ';'); return at < 0 ? this.tokens.length : at; };
    let to = end(from);
    if (!this.is(from, 'CREATE')) return to;
    const what = this.find(from, to, 'TABLE', 'VIEW', 'INDEX', 'TRIGGER', 'PROCEDURE', 'FUNCTION', 'EVENT', 'PACKAGE');
    if (what < 0 || this.is(what, 'TABLE', 'VIEW', 'INDEX') || this.find(what, to, 'BEGIN') < 0) return to;
    if (this.isMysql) return this.tokens.length;
    while (to < this.tokens.length && !this.is(to - 1, 'END')) to = end(to + 1);
    return to;
  }

  private statement(from: number, to: number, outer: Ctes): Statement[] {
    if (this.is(from, 'WITH')) {
      const [ctes, next] = this.with(from, to, outer);
      return this.statement(next, to, ctes);
    }
    if (this.isQuery(from)) return [this.query(from, to, outer)];
    if (this.is(from, 'INSERT', 'REPLACE')) return [this.insert(from, to)];
    if (this.is(from, 'UPDATE')) return this.update(from, to, outer);
    if (this.is(from, 'DELETE')) return this.remove(from, to, outer);
    return this.other(from, to);
  }

  /** Writes whose rows cannot be told, and what is no write. */
  private other(from: number, to: number): Statement[] {
    const into = this.is(from, 'LOAD') ? this.find(from, to, 'INTO') : -1;
    if (this.is(from, 'TRUNCATE')) return [this.unknown(this.table(this.is(from + 1, 'TABLE') ? from + 2 : from + 1).ref)];
    if (into > 0 && this.is(into + 1, 'TABLE')) return [this.unknown(this.table(into + 2).ref)];
    // What a procedure does cannot be seen, only that it ran.
    if (this.is(from, 'CALL', 'EXECUTE')) return [this.unknown(null)];
    const isMore = this.is(from, 'BEGIN') && this.tokens.slice(from + 1, to).some(({ is }) => !['WORK', 'TRANSACTION', 'DEFERRED', 'IMMEDIATE', 'EXCLUSIVE', 'CONCURRENT'].includes(is))
      // MariaDB runs what stands behind these.
      || this.is(from, 'ANALYZE') && this.tokens.slice(from + 1, to).some(({ is }) => ['INSERT', 'UPDATE', 'DELETE', 'REPLACE'].includes(is)) || this.is(from, 'SET') && this.is(from + 1, 'STATEMENT');
    return !isMore && (this.is(from, 'BEGIN', 'ANALYZE') || into > 0 || HARMLESS.has(this.tokens[from]!.is)) ? [] : fail();
  }

  private write(verb: Write['verb'], target: TableRef | null, { tables, only, sources }: From): Write {
    return { verb, target, tables, only, sources, equalities: [], columns: null, sets: [], lists: null, conflict: null, asked: [], ifMissing: false, isOther: () => false };
  }

  private unknown(target: TableRef | null): Write {
    return this.write('other', target, { tables: new Map(), only: target, sources: target ? [{ ...target, written: false }] : [] });
  }

  /** Whether a query stands here. */
  private isQuery(at: number): boolean {
    while (this.is(at, '(')) at++;
    return this.is(at, 'SELECT', 'WITH', 'VALUES') || this.isMysql && this.is(at, 'TABLE');
  }

  private query(from: number, to: number, outer: Ctes): Statement {
    if (++this.depth > DEEPEST) fail();
    const found = this.anyQuery(from, to, outer);
    this.depth--;
    return found;
  }

  private anyQuery(from: number, to: number, outer: Ctes): Statement {
    const nothing: Statement = { verb: 'select', tables: new Map(), only: null, sources: [], equalities: [], list: null };
    if (this.is(from, 'WITH')) {
      const [ctes, next] = this.with(from, to, outer);
      return this.query(next, to, ctes);
    }
    const halves = this.split(from, to, ...SETS);
    if (halves.length > 1) {
      // Which half a row comes from is not known, also when the driver names the columns of one of them.
      const queries = halves.map(([start, end]) => this.query(this.is(start, 'ALL', 'DISTINCT') ? start + 1 : start, end, outer));
      const sources = queries.flatMap((query) => query.sources), isComputed = queries.every(({ list }) => list?.every((item) => 'computed' in item));
      const all: Statement = { ...nothing, sources: fewer(sources.map((source) => ({ ...source, mixed: true }))), list: isComputed ? queries[0]!.list : null };
      if (this.isSecret) this.shown.set(all, this.together(queries.map((query) => this.shown.get(query) ?? STAR)));
      return all;
    }
    if (this.is(from, '(')) {
      const end = this.tokens[from]!.close;
      return end + 1 === to || this.is(end + 1, 'ORDER', 'LIMIT', 'INTO', 'FOR', 'LOCK') ? this.query(from + 1, end, outer) : fail();
    }
    if (this.is(from, 'VALUES')) {
      const row = from + (this.is(from + 1, 'ROW') ? 2 : 1), found: Statement = { ...nothing, list: this.is(row, '(') ? this.list(row).map(() => ({ computed: true })) : null };
      if (this.isSecret) {
        // The database counts these columns: `column2`. What is only a text or a parameter was given by the app.
        const rows = this.split(from + 1, to, ',').map(([start]) => (this.is(start, 'ROW') ? start + 1 : start)).filter((start) => this.is(start, '('));
        const values = rows.flatMap((start) => this.list(start)).filter(([start, end]) => end - start > 1);
        this.shown.set(found, this.kept([{ name: '*', isSecret: this.shownBy(values).some(({ isSecret }) => isSecret) }]));
      }
      return found;
    }
    const isTable = this.isMysql && this.is(from, 'TABLE');
    if (!isTable && !this.is(from, 'SELECT')) fail();
    const clauses = this.clauses(from + 1, to, SELECT), [start, end] = isTable ? clauses.get('')! : clauses.get('FROM') ?? [to, to];
    const inFrom = start < end ? this.from(start, end, outer) : nothing;
    const query: Statement = { verb: 'select', ...inFrom, sources: fewer([...inFrom.sources, ...isTable ? [] : this.inItems(clauses.get(''), outer)]),
      equalities: this.equalities(clauses.get('WHERE')), list: isTable ? [{ star: null }] : this.items(clauses.get('')) };
    if (this.isSecret) this.shown.set(query, isTable ? STAR : this.shownBy(this.parts(clauses.get('')!)));
    return query;
  }

  /** Keeps the names that may hold a secret. One without a name counts for a star behind it. */
  private kept(columns: Shown[]): Shown[] {
    for (const { name, isSecret } of columns) if (isSecret) for (const one of [name, ...this.isMysql ? [] : [withoutType(name)]]) this.secrets.add(low(one));
    return columns;
  }

  /**
   * What a list shows. The queries inside of it were read before, so their names that may hold a secret are known.
   * name: '' is one that the database makes of the text, '?' one where a parameter stands for the secret word.
   */
  private shownBy(parts: Range[]): Shown[] {
    return this.kept(parts.map(([from, to]) => {
      if (this.is(to - 1, '*')) return STAR[0]!;
      const last = to > from ? this.tokens[to - 1] : undefined, before = to - from > 1 ? this.tokens[to - 2] : undefined, tokens = this.givers(from, to);
      const isName = last?.kind === 'word' || last?.kind === 'name' || last?.kind === 'text' && before !== undefined;
      const hasName = isName && (before?.kind !== 'sign' || before.is === ')' || before.is === '.');
      const isOnlyAsked = !this.isQuery(from) && tokens.some(({ is }) => ['COUNT', 'LENGTH', 'EXISTS', 'IS'].includes(is));
      // In front of a dot stands a table: `api_keys.id` is no secret. And a text can be the name.
      const isStep = !isOnlyAsked && tokens.some((_, i) => this.stepsToSecret(tokens, i));
      const isSecret = isStep || (!isOnlyAsked && tokens.some((token, i) => tokens[i + 1]?.is !== '.' && !(token === last && hasName && token.kind === 'text') && this.namesSecret(token)));
      const isAsked = !hasName && isSecret && tokens.length > 1 && tokens.some((token) => token.kind === 'param' && (isStep || this.namesSecret(token)));
      return { name: hasName ? last!.text : isAsked ? '?' : '', isSecret };
    }));
  }

  /** What a value can come from. Of a CASE these are its results, not what it asks. Django asks for JSON so. A result that is only a text or a parameter was given by the app. */
  private givers(from: number, to: number, found: Token[] = []): Token[] {
    if (!this.hasCase) return this.tokens.slice(from, to);
    for (let at = from; at < to; at++) {
      if (this.tokens[at]!.is !== 'CASE') {
        found.push(this.tokens[at]!);
        continue;
      }
      const end = this.tokens[at]!.close;
      for (let start = at + 1, isResult = false; start <= end;) {
        const next = this.find(start, end, 'WHEN', 'THEN', 'ELSE'), stop = next < 0 ? end : next, { kind } = this.tokens[start]!;
        if (isResult && !(stop - start === 1 && (kind === 'text' || kind === 'param'))) this.givers(start, stop, found);
        isResult = !this.is(stop, 'WHEN');
        start = stop + 1;
      }
      at = end;
    }
    return found;
  }

  /** Whether the token here is a step into JSON that gives a secret, by its name or together with the step before: `config -> 'security' ->> 'answer'`. */
  private stepsToSecret(tokens: Token[], at: number): boolean {
    const isStep = (i: number): boolean => i > 0 && (tokens[i - 1]!.is === '->' || tokens[i - 1]!.is === '->>');
    const text = isStep(at) ? this.textOf(tokens[at]!) : null, before = text !== null && isStep(at - 2) ? this.textOf(tokens[at - 2]!) : null;
    return typeof text === 'string' && asksSecret([...typeof before === 'string' ? namesOnPath(before) : [], ...namesOnPath(text)], this.isSecret!);
  }

  /** The text that stands there, or that the app gives for it. */
  private textOf({ kind, param, text }: Token): unknown {
    return kind === 'param' ? this.params[param] : kind === 'text' ? text : null;
  }

  /** A column by its name, or a field in JSON by its path, which can be a parameter: `config ->> '$.password'`. */
  private namesSecret(token: Token): boolean {
    const { kind } = token, isName = kind === 'word' || kind === 'name';
    if (!isName && kind !== 'text' && kind !== 'param') return false;
    if (isName && this.secrets.size && this.secrets.has(low(token.text))) return true;
    let is = this.answers.get(token);
    if (is === undefined) {
      const text = kind === 'param' ? this.params[token.param] : token.text;
      is = typeof text === 'string' && ((isName ? [text] : text.match(/[\p{L}_][\p{L}\p{N}_$-]*/gu) ?? []).some((name) => this.isSecret!(name))
        || (!isName && isPath(text) && asksSecret(namesOnPath(text), this.isSecret!)));
      this.answers.set(token, is);
    }
    return is;
  }

  /** Several lists, of which the first one gives the names. Behind a star nobody can count them, nor see whether one of the secrets before it is among them. */
  private together(lists: Shown[][]): Shown[] {
    const first = lists[0]!, isCounted = lists.every((list) => list.length === first.length && list.every(({ name }) => name !== '*'));
    const isAny = lists.some((list) => list.some(({ name, isSecret }) => isSecret || (name === '*' && this.secrets.size > 0)));
    return this.kept(first.map(({ name }, i) => ({ name: name || '*', isSecret: isCounted ? lists.some((list) => list[i]!.isSecret) : isAny })));
  }

  /** The names that stand in brackets for the columns of a query. */
  private renamed(query: Statement, names: Range | null): void {
    const shown = this.shown.get(query);
    if (names && shown) this.together([this.split(...names, ',').map(([at]) => ({ name: this.name(at), isSecret: false })), shown]);
  }

  /** The columns that SELECT or RETURNING lists. */
  private items(range: Range | undefined): ListItem[] | null {
    if (!range) return null;
    const parts = this.parts(range);
    if (this.isSecret) this.shownBy(parts);
    return parts.map((part) => this.item(...part));
  }

  private parts([from, to]: Range): Range[] {
    while (from + 1 < to && this.is(from, ...this.isMysql ? BEFORE_LIST_OF_MYSQL : BEFORE_LIST) && !this.is(from + 1, ',', '.', 'AS')) from++;
    return this.split(from, to, ',');
  }

  private item(from: number, to: number): ListItem {
    if (this.is(to - 1, '*') && (to - from === 1 || this.is(to - 2, '.'))) return { star: to - from === 1 ? null : low(this.tokens[to - 3]!.text) };
    let first = from;
    while (this.is(first, '(')) first++;
    if (this.isMysql && this.is(first, ...VALUES_OF_MYSQL)) return { computed: true };
    const plain = this.named(from, to);
    if (plain) return { column: plain.column, table: plain.name, schema: plain.schema, name: plain.column };
    const hasAs = this.is(to - 2, 'AS'), called = this.named(from, to - (hasAs ? 2 : 1)), last = this.tokens[to - 1];
    if (!called || last?.kind !== 'word' && last?.kind !== 'name' && last?.kind !== 'text' || !hasAs && this.isOneValue(from, to - 1)) return { computed: true };
    return { column: called.column, table: called.name, schema: called.schema, name: last.text };
  }

  /** Whether the word at `from` and what stands at `last` are a value together, and not a column and its other name: `BINARY name`, `DATE '2026-01-01'`, `stock ISNULL`. */
  private isOneValue(from: number, last: number): boolean {
    const { kind, is } = this.tokens[from]!;
    if (is === 'NOT' || this.isMysql && BEFORE.has(is)) return true;                  // SQLite knows no `BINARY`, `INTERVAL`, `ROW`, `ANY` and `SOME`
    return this.isMysql ? kind === 'word' && /^(?:DATE|TIME|TIMESTAMP|_\w+)$/.test(is) && this.tokens[last]!.kind === 'text' : this.is(last, 'ISNULL', 'NOTNULL');
  }

  /** The tables of `(SELECT …)` in the place of a result column. SQLite names their columns, although the values come from other rows. */
  private inItems(items: Range | undefined, ctes: Ctes): Source[] {
    if (!items) return [];
    return this.split(...items, ',').flatMap(([from, to]) => {
      if (this.is(from, 'DISTINCT', 'ALL')) from++;
      const end = this.is(from, '(') ? this.tokens[from]!.close : 0;
      return end && this.isQuery(from) && (to - end < 3 || this.is(end + 1, 'AS')) ? this.query(from + 1, end, ctes).sources : [];
    });
  }

  /** Reads WITH. The result knows its names, and where the statement goes on. */
  private with(from: number, to: number, outer: Ctes): [Ctes, number] {
    const own = new Map<string, () => Source[]>(), ctes: Ctes = (name) => own.get(name) ?? outer(name), bodies: { name: string; body: Range; names: Range | null }[] = [];
    const isRecursive = this.is(from + 1, 'RECURSIVE');
    let at = from + (isRecursive ? 1 : 0);
    do {
      const name = low(this.name(at + 1));
      at += 2;
      const names = this.inBrackets(at);
      if (names) at = this.after(at);
      if (!this.is(at++, 'AS')) fail();
      if (this.is(at, 'NOT')) at++;
      if (this.is(at, 'MATERIALIZED')) at++;
      if (!this.is(at, '(')) fail();
      bodies.push({ name, body: [at + 1, this.tokens[at]!.close], names });
      at = this.after(at);
    } while (this.is(at, ','));
    const read = (body: Range, names: Range | null): Source[] => {
      const query = this.query(...body, ctes);
      this.renamed(query, names);
      return query.sources;
    };
    // In SQLite a body can use itself and those behind it, also without RECURSIVE.
    if (!this.isMysql) for (const { name, body, names } of bodies) own.set(name, once(() => read(body, names)));
    for (const { name, body, names } of bodies) {
      if (!this.isMysql) { own.get(name)!(); continue; }
      if (isRecursive) own.set(name, () => []);
      const sources = read(body, names);
      own.set(name, () => sources);
    }
    return at < to ? [ctes, at] : fail();
  }

  private inBrackets(at: number): Range | null {
    return this.is(at, '(') ? [at + 1, this.tokens[at]!.close] : null;
  }

  /** The clauses of a statement on its own level, by the word they begin with. '': what stands before the first one. */
  private clauses(from: number, to: number, words: Set<string>): Map<string, Range> {
    const found = new Map<string, Range>();
    let word = '', start = from;
    const end = (at: number) => { if (!found.has(word)) found.set(word, [start, at]); else if (word !== 'FOR') fail(); };
    for (let at = from; at < to; at = this.after(at)) {
      const { is } = this.tokens[at]!, hasBy = is === 'GROUP' || is === 'ORDER';
      if (!words.has(is) || hasBy && (!this.is(at + 1, 'BY') || this.is(at - 1, 'FOR')) || is === 'FROM' && this.is(at - 1, 'DISTINCT') && this.is(at - 2, 'IS', 'NOT')) continue;
      if (is === 'WINDOW' && !this.is(at + 2, 'AS') || is === 'FOR' && !this.is(at + 1, 'UPDATE', 'SHARE') || is === 'LOCK' && !this.is(at + 1, 'IN') || is === 'RETURNING' && this.is(at + 1, '=')) continue;
      end(at);
      [word, start] = [is, at + (hasBy ? 2 : 1)];
    }
    end(to);
    return found;
  }

  /** Any name: of a table, a column, a query. */
  private name(at: number): string {
    const token = this.tokens[at];
    return token?.kind === 'word' || token?.kind === 'name' ? token.text : fail();
  }

  private table(at: number): { ref: TableRef; next: number } {
    const first = this.name(at);
    return this.is(at + 1, '.') ? { ref: { schema: first, table: this.name(at + 2) }, next: at + 3 } : { ref: { schema: null, table: first }, next: at + 1 };
  }

  private from(from: number, to: number, ctes: Ctes): From {
    const tables = new Map<string, TableRef>(), sources: Source[] = [];
    const marks: Pick<From, 'hides' | 'merges'> = {};
    const hide = (behind: Source[], name: string | null) => {
      marks.hides ??= new Set();
      if (name !== null) marks.hides.add(low(name));
      sources.push(...behind);
    };
    const alias = (at: number): { name: string | null; next: number; names: Range | null } => {
      const hasAs = this.is(at, 'AS'), token = this.tokens[hasAs ? at + 1 : at];
      if (at >= to || !hasAs && (token?.kind !== 'name' && (token?.kind !== 'word' || NO_ALIAS.has(token.is)))) return { name: null, next: at, names: null };
      const name = token?.kind === 'text' ? token.text : this.name(hasAs ? at + 1 : at), next = at + (hasAs ? 2 : 1);
      return { name, next: this.is(next, '(') ? this.after(next) : next, names: this.inBrackets(next) };
    };
    const hints = (at: number): number => {
      for (;;) {
        if (this.is(at, 'INDEXED') && this.is(at + 1, 'BY')) at += 3;
        else if (this.is(at, 'NOT') && this.is(at + 1, 'INDEXED')) at += 2;
        else if (this.isMysql && this.is(at, 'USE', 'IGNORE', 'FORCE') && this.is(at + 1, 'INDEX', 'KEY')) {
          const list = this.find(at, to, '(');
          at = list < 0 ? fail() : this.after(list);
          if (this.is(at, ',') && this.is(at + 1, 'USE', 'IGNORE', 'FORCE')) at++;
        } else return at;
      }
    };
    const one = (at: number): number => {
      if (this.is(at, 'LATERAL')) at++;
      if (at >= to) fail();
      if (this.is(at, '(')) {
        const end = this.tokens[at]!.close;
        if (!this.isQuery(at)) {
          list(at + 1, end);
          return end + 1;
        }
        const query = this.query(at + 1, end, ctes), { name, next, names } = alias(end + 1);
        hide(query.sources, name);
        this.renamed(query, names);
        return next;
      }
      if (this.isMysql && this.is(at, 'DUAL')) return at + 1;
      const { ref, next } = this.table(at);
      if (this.is(next, '(')) {                              // a function that gives rows
        const called = alias(this.after(next));
        hide([], called.name ?? ref.table);
        return called.next;
      }
      const called = alias(this.is(next, 'PARTITION') ? this.after(next + 1) : next), behind = ref.schema === null ? ctes(low(ref.table)) : undefined;
      if (behind) hide(behind(), called.name ?? ref.table);
      else {
        const name = low(called.name ?? ref.table);
        tables.set(name, tables.has(name) ? NOWHERE : ref);
        sources.push({ ...ref, written: false });
      }
      return hints(called.next);
    };
    /** Behind the words of a join. 0: there is none. */
    const join = (at: number): number => {
      if (this.is(at, 'STRAIGHT_JOIN')) return at + 1;
      for (; at < to && JOINS.has(this.tokens[at]!.is); at++) if (this.is(at, 'NATURAL')) marks.merges = true;
      return this.is(at, 'JOIN') ? at + 1 : 0;
    };
    const list = (start: number, end: number): void => {
      let at = one(start);
      while (at < end) {
        const next = this.is(at, ',') ? at + 1 : join(at);
        if (next) at = one(next);
        else if (this.is(at, 'USING') && this.is(at + 1, '(')) {
          marks.merges = true;
          at = alias(this.after(at + 1)).next;
        } else if (this.is(at, 'ON')) do at = this.after(at); while (at < end && !this.is(at, ',', 'ON') && !(this.is(at, 'USING') && this.is(at + 1, '(')) && !join(at));
        else fail();
      }
      if (at > end) fail();
    };
    list(from, to);
    if (sources.length > MOST_SOURCES) fail();
    return { tables, sources: fewer(sources), only: !marks.hides && sources.length === 1 ? sources[0]! : null, ...marks };
  }

  private update(from: number, to: number, outer: Ctes): Write[] {
    let at = from + 1, isSure = true;                        // isSure: every row that is counted got what SET says, and no other one changed
    if (!this.isMysql && this.is(at, 'OR')) {
      isSure = !this.is(at + 1, 'REPLACE');
      at += 2;
    }
    for (; this.isMysql && this.is(at, 'LOW_PRIORITY', 'IGNORE'); at++) if (this.is(at, 'IGNORE')) isSure = false;
    const set = this.find(at, to, 'SET');
    if (set < 0) fail();
    // The target is always a real table, also when WITH uses the same name.
    const own = this.from(at, set, this.isMysql ? outer : NO_CTES), clauses = this.clauses(set + 1, to, this.isMysql ? CHANGE : CHANGE_FROM), more = clauses.get('FROM');
    if (!this.isMysql && (!own.only || own.tables.size !== 1)) fail();
    const others = more ? this.from(...more, outer) : null, assigned = this.assigned(clauses.get('')!), names = [...own.tables.keys()];
    const owners = new Set(assigned.map(({ to: { name } }) => name === null ? names.length === 1 ? names[0]! : null : own.tables.has(name) ? name : fail()));
    this.check(clauses);
    // SET names a column of one of several tables, and only the catalog could say of which.
    if (owners.has(null)) return [this.unknown(null)];
    const tables = joined(others?.tables, own.tables), sources = [...own.sources, ...others?.sources ?? [], ...this.inItems(clauses.get('RETURNING'), outer)], where = clauses.get('WHERE');
    const list = this.items(clauses.get('RETURNING'));
    return ([...owners] as string[]).map((name) => {
      const target = tables.get(name) === NOWHERE && others ? own.tables.get(name)! : tables.get(name)!;
      if (!isSure || target === NOWHERE) return { ...this.unknown(target === NOWHERE ? null : target), list };
      return { ...this.write('update', target, { tables, only: others ? null : own.only, sources }), list, equalities: this.equalities(where),
        sets: this.sets(assigned.filter(({ to: one }) => one.name === null || one.name === name), name, null), asked: this.asked(where).filter((one) => one.name === null || one.name === name) };
    });
  }

  private remove(from: number, to: number, outer: Ctes): Write[] {
    let at = from + 1;
    while (this.isMysql && this.is(at, 'LOW_PRIORITY', 'QUICK', 'IGNORE')) at++;
    const clauses = this.clauses(at, to, CHANGE), [, end] = clauses.get('')!, where = clauses.get('WHERE');
    const isFirst = this.is(at, 'FROM'), first = this.find(isFirst ? at + 1 : at, end, isFirst ? 'USING' : 'FROM');
    this.check(clauses);
    if (!isFirst && (!this.isMysql || first < 0)) fail();
    // MySQL: DELETE a, b FROM a JOIN b … and DELETE FROM a, b USING a JOIN b …
    const several = first > 0 && !this.is(first + 1, '(') ? this.split(isFirst ? at + 1 : at, first, ',') : null;
    const own = several ? this.from(first + 1, end, outer) : this.from(at + 1, end, NO_CTES);
    if (!several && !own.only) fail();
    const sources = [...own.sources, ...this.inItems(clauses.get('RETURNING'), outer)];
    const targets = several?.map(([start, stop]) => own.tables.get(low(this.named(start, this.is(stop - 1, '*') ? stop - 2 : stop)?.column ?? fail())) ?? fail()) ?? [own.only!];
    return targets.map((target) => target === NOWHERE ? this.unknown(null) : { ...this.write('delete', target, { ...own, sources }), equalities: this.equalities(where), list: this.items(clauses.get('RETURNING')) });
  }

  private insert(from: number, to: number): Write {
    let at = from + 1, replaces = this.is(from, 'REPLACE'), isIgnored = false;
    if (!this.isMysql && this.is(at, 'OR')) {
      [replaces, isIgnored] = [this.is(at + 1, 'REPLACE'), this.is(at + 1, 'IGNORE')];
      at += 2;
    }
    for (; this.isMysql && this.is(at, 'LOW_PRIORITY', 'DELAYED', 'HIGH_PRIORITY', 'IGNORE'); at++) if (this.is(at, 'IGNORE')) isIgnored = true;
    if (this.is(at, 'INTO')) at++;
    const { ref: target, next } = this.table(at), hasAlias = !this.isMysql && this.is(next, 'AS'), table = low(hasAlias ? this.name(next + 1) : target.table);
    at = hasAlias ? next + 2 : this.isMysql && this.is(next, 'PARTITION') ? this.after(next + 1) : next;
    const hasList = this.is(at, '(') && !this.isQuery(at);
    let columns = hasList ? this.list(at).map((item) => this.named(...item)?.column ?? fail()) : null;
    if (hasList) at = this.after(at);
    const tail = this.tail(at, to), returning = tail.find(({ word }) => word === 'RETURNING'), end = tail[0]?.at ?? to;
    const write = this.write('insert', target, { tables: new Map([[table, target]]), only: target, sources: [{ ...target, written: false }, ...this.inItems(returning && [returning.at + 1, returning.end], NO_CTES)] });
    let lists: Term[][] | null = null, fresh: Fresh = { name: this.isMysql ? null : 'excluded', columns: null }, ifMissing = false;
    if (this.isMysql && this.is(at, 'SET')) {
      const as = this.find(at, end, 'AS'), pairs = this.assigned([at + 1, as < 0 ? end : as]);
      columns = pairs.map(({ to: { column } }) => column);
      lists = [pairs.map(({ value }) => value ? this.term(...value, null) : 'computed')];
      if (as > 0) fresh = this.fresh(as, end, columns);
    } else if (this.is(at, 'DEFAULT') && this.is(at + 1, 'VALUES') && at + 2 === end) lists = [[]];
    else if (this.is(at, 'VALUES') || this.isMysql && this.is(at, 'VALUE')) {
      lists = [];
      do {
        at += this.is(at + 1, 'ROW') ? 2 : 1;
        lists.push(this.is(at, '(') ? this.list(at).map((item) => this.term(...item, null)) : fail());
        at = this.after(at);
      } while (this.is(at, ',') && at < end);
      if (at < end && SETS.has(this.tokens[at]!.is)) lists = null;
      else if (at < end) fresh = this.isMysql ? this.fresh(at, end, columns) : fail();
    } else {
      if (!this.isQuery(at)) fail();
      const [start, stop] = this.bare(at, end), where = this.find(start, stop, 'WHERE');
      const conditions = where < 0 ? [] : this.conditions(where + 1, Math.min(...[this.find(where, stop, 'GROUP', 'ORDER', 'LIMIT')].map((one) => one < 0 ? stop : one)));
      ifMissing = conditions.some(([one, last]) => this.is(one, 'NOT') && this.is(this.bare(one + 1, last)[0], 'EXISTS'));
    }
    return { ...this.withConflict({ ...write, columns, lists, ifMissing, ...(this.hasOwnNumber(from, to) && { hasOwnNumber: true }) }, tail, { replaces, isIgnored, table, fresh }),
      list: this.items(returning && [returning.at + 1, returning.end]) };
  }

  /** What stands behind the rows of an INSERT. */
  private tail(from: number, to: number): { word: string; at: number; end: number }[] {
    const found: { word: string; at: number; end: number }[] = [];
    for (let at = from; at < to; at = this.after(at)) {
      const word = this.is(at, 'ON') && this.is(at + 1, 'CONFLICT') && this.is(at + 2, '(', 'DO') || this.is(at, 'ON') && this.is(at + 1, 'DUPLICATE') && this.is(at + 2, 'KEY') ? this.tokens[at + 1]!.is
        : this.is(at, 'RETURNING') ? 'RETURNING' : '';
      if (!word) continue;
      if (found.length) found.at(-1)!.end = at;
      found.push({ word, at, end: to });
    }
    return found;
  }

  private withConflict(write: Write, tail: { word: string; at: number; end: number }[], { replaces, isIgnored, table, fresh }: { replaces: boolean; isIgnored: boolean; table: string; fresh: Fresh }): Write {
    const updates: { on: string[]; sets: Assignment[] }[] = [];
    for (const { word, at, end } of tail) {
      if (word === 'DUPLICATE') {
        if (!this.isMysql || !this.is(at + 3, 'UPDATE')) fail();
        updates.push({ on: [], sets: this.sets(this.assigned([at + 4, end]), table, fresh) });
      } else if (word === 'CONFLICT') {
        const start = this.find(at + 2, end, 'DO'), on = this.is(at + 2, '(') ? this.list(at + 2).map((item) => this.named(...item)?.column ?? '') : [];
        if (start < 0 || this.isMysql) fail();
        if (this.is(start + 1, 'NOTHING')) {
          if (start + 2 !== end) fail();
          isIgnored = true;
          continue;
        }
        if (!this.is(start + 1, 'UPDATE') || !this.is(start + 2, 'SET')) fail();
        const clauses = this.clauses(start + 3, end, CHANGE);
        this.check(clauses);
        updates.push({ on, sets: this.sets(this.assigned(clauses.get('')!), table, fresh) });
      }
    }
    const [first] = updates;
    // Each clause changes other columns, or a row is taken away where another one is changed: which it was is not known.
    if (updates.length > 1 || first && (replaces || this.isMysql && isIgnored)) return this.unknown(write.target);
    if (!first && !replaces && !isIgnored) return write;
    return { ...write, sets: first?.sets ?? [], conflict: { update: first !== undefined, on: first?.on ?? [], constraint: null, ...(replaces && { replaces }) } };
  }

  /** LAST_INSERT_ID(…) gives the driver a number of its own. */
  private hasOwnNumber(from: number, to: number): boolean {
    return this.isMysql && this.tokens.slice(from, to).some(({ is }, index) => is === 'LAST_INSERT_ID' && this.is(from + index + 1, '(') && this.tokens[from + index + 1]!.close > from + index + 2 && !this.isKept(from + index));
  }

  /** `id = LAST_INSERT_ID(id)`: the driver gets the number of the row that was there. */
  private isKept(at: number): boolean {
    const column = this.named(at + 2, this.tokens[at + 1]!.close);
    return column !== null && this.is(at - 1, '=') && low(this.tokens[at - 2]?.text ?? '') === low(column.column);
  }

  /** MySQL: `AS new` or `AS new(a, b)`. */
  private fresh(at: number, end: number, columns: string[] | null): Fresh {
    if (!this.is(at, 'AS')) fail();
    const name = low(this.name(at + 1)), own = this.is(at + 2, '(') ? this.list(at + 2).map((item) => this.named(...item)?.column ?? fail()) : null;
    if ((own ? this.after(at + 2) : at + 2) !== end) fail();
    return { name, columns: own && new Map(own.map((one, index) => [low(one), columns?.[index] ?? ''])) };
  }

  /** The items between two brackets. */
  private list(at: number): Range[] {
    const { close } = this.tokens[at]!;
    return at + 1 === close ? [] : this.split(at + 1, close, ',');
  }

  /** Fails on a clause that is not known: it would hide in the expression before it. */
  private check(clauses: Map<string, Range>): void {
    const where = clauses.get('WHERE'), limit = clauses.get('LIMIT'), order = clauses.get('ORDER');
    const items = [...where ? [where] : [], ...limit ? this.split(...limit, ',', 'OFFSET') : [], ...order ? this.split(...order, ',').map(([from, to]): Range => {
      if (this.is(to - 2, 'NULLS')) to -= 2;
      return [from, this.is(to - 1, 'ASC', 'DESC') ? to - 1 : to];
    }) : []];
    if (!items.every((item) => this.isExpression(...item))) fail();
  }

  /** Whether no two things stand side by side that no sign or word connects. */
  private isExpression(from: number, to: number): boolean {
    let isFull = false;                                      // a value ends here
    for (let at = from; at < to; at = this.after(at)) {
      const { kind, is } = this.tokens[at]!, before = this.tokens[at - 1];
      if (is === ',' || is === ':' || is === '{') return false;
      if (kind === 'sign' && is !== '(' || BETWEEN.has(is)) isFull = false;
      else if (!isFull) isFull = !BEFORE.has(is);
      else if (this.isMysql && (kind === 'param' || kind === 'bytes') && before?.kind === 'word' && before.is.startsWith('_')) continue;     // `_binary ?`. MySQL refuses it behind a word that names no character set
      else if (!(is === '(' && (before?.kind === 'word' || before?.kind === 'name') || BEHIND.test(is) || kind === 'text' && (before?.kind === 'text' || before?.kind === 'word'))) return false;
    }
    return isFull;
  }

  /** `a = 1, b.c = 2`. value null: a part of `(SELECT …)`. */
  private assigned([from, to]: Range): { to: Named; value: Range | null }[] {
    return this.split(from, to, ',').flatMap(([start, end]) => {
      const sign = this.find(start, end, '=', ':='), value: Range = [sign + 1, end];
      if (sign < 0 || !this.isExpression(...value)) fail();
      const columns = this.is(start, '(') ? this.list(start) : [[start, sign] as const], values = this.is(start, '(') ? this.split(...this.bare(...value), ',') : [value];
      return columns.map((column, index) => ({ to: this.named(...column) ?? fail(), value: columns.length === values.length ? values[index]! : null }));
    });
  }

  private sets(assigned: { to: Named; value: Range | null }[], table: string, fresh: Fresh | null): Assignment[] {
    const found = new Map<string, Assignment>();
    for (const { to: { column }, value } of assigned) {
      const name = low(column), term = value ? this.term(...value, { column, table, fresh }) : 'computed';
      // Of two, SQLite takes the last one. MySQL lets each one see what the one before it did.
      found.set(name, { column, term: this.isMysql && found.has(name) && !isGiven(term) ? 'computed' : term });
    }
    return [...found.values()];
  }

  private term(from: number, to: number, goal: Goal | null): Term {
    if (from >= to) fail();
    if (to - from === 1 && this.is(from, 'DEFAULT')) return 'default';
    const plain = this.given(from, to) ?? (goal?.fresh ? this.excluded(from, to, goal) : null);
    if (plain || !goal) return plain ?? 'computed';
    [from, to] = this.bare(from, to);
    const isColumn = (start: number, end: number): boolean => {
      const named = this.named(start, end);
      return named !== null && low(named.column) === low(goal.column) && (named.name === null || named.name === goal.table);
    };
    if (isColumn(from, to)) return 'kept';
    const sign = this.find(this.after(from), to, '+', '-');
    if (sign > 0) {
      const amount = amountOf((isColumn(from, sign) ? this.given(sign + 1, to) : this.is(sign, '+') && isColumn(sign + 1, to) ? this.given(from, sign) : null)?.value);
      return amount === undefined ? 'computed' : { added: this.is(sign, '-') ? -amount : amount };
    }
    if (!this.is(from + 1, '(') || this.tokens[from + 1]!.close !== to - 1) return 'computed';
    const args = this.list(from + 1);
    if (this.isMysql && this.is(from, 'LAST_INSERT_ID') && args.length === 1 && isColumn(...args[0]!)) return 'kept';
    if (args.length < 2 || !this.is(from, 'COALESCE', 'IFNULL')) return 'computed';
    const first = this.given(...args[0]!), given = goal.fresh ? this.excluded(...args[0]!, goal) : null, orKept = args.length === 2 && isColumn(...args[1]!);
    if (first && first.value !== null) return first;
    if (first && orKept) return 'kept';
    return given !== null && typeof given === 'object' && orKept ? { ...given, orKept } : 'computed';
  }

  /** A column of the row that VALUES gave: `excluded.a`, `VALUES(a)`, `new.a`. */
  private excluded(from: number, to: number, { column, fresh }: Goal): { excluded: string; orKept: boolean } | 'computed' | null {
    [from, to] = this.bare(from, to);
    const isCall = this.isMysql && this.is(from, 'VALUES', 'VALUE') && this.is(from + 1, '(') && this.tokens[from + 1]!.close === to - 1;
    const named = isCall ? this.named(from + 2, to - 1) : this.named(from, to), own = named ? fresh?.columns?.get(low(named.column)) : undefined;
    if (!named || !fresh || named.schema) return null;
    if (isCall) return { excluded: named.column, orKept: false };
    if (named.name === null ? own === undefined : named.name !== fresh.name) return null;
    const name = fresh.columns ? own : named.column;
    return !name || named.name === null && low(named.column) === low(column) ? 'computed' : { excluded: name, orKept: false };
  }

  private named(from: number, to: number): Named | null {
    [from, to] = this.bare(from, to);
    const count = to - from, isName = (at: number) => this.tokens[at]!.kind === 'name' || this.tokens[at]!.kind === 'word';
    if (count !== 1 && count !== 3 && count !== 5 || NO_COLUMN.has(this.tokens[from]!.is)) return null;
    for (let at = from; at < to; at++) if ((at - from) % 2 ? !this.is(at, '.') : !isName(at)) return null;
    const name = (at: number) => at < from ? null : this.tokens[at]!.text, table = name(to - 3);
    return { schema: name(to - 5), name: table === null ? null : low(table), column: name(to - 1)! };
  }

  /** The value of a parameter, of a constant, or of one of them with a cast. */
  private given(from: number, to: number): Given | null {
    [from, to] = this.bare(from, to);
    const token = this.tokens[from], count = to - from;
    if (!token || count < 1) return null;
    if (count === 1) return this.single(token);
    const next = this.tokens[from + 1]!;
    if (count === 2 && next.kind === 'number' && this.is(from, '-', '+')) return next.text.startsWith('-') ? null : this.number(token.is === '-' ? `-${next.text}` : next.text);
    if (this.isMysql && next.kind === 'text' && this.tokens.slice(from + 1, to).every(({ kind }) => kind === 'text')) {
      const value = this.tokens.slice(token.kind === 'text' ? from : from + 1, to).map(({ text }) => text).join('');
      if (token.kind === 'text' || token.is === '_UTF8MB4' || token.is === '_UTF8') return this.text(value);
      return this.is(from, 'DATE', 'TIME', 'TIMESTAMP') ? { ...this.text(value), casts: [token.is.toLowerCase()] } : null;
    }
    const isCast = this.is(from, 'CAST'), isConvert = this.isMysql && this.is(from, 'CONVERT');
    if (!isCast && !isConvert || !this.is(from + 1, '(') || next.close !== to - 1) return null;
    const as = this.find(from + 2, to - 1, isCast ? 'AS' : ','), inner = as < 0 ? null : this.given(from + 2, as);
    return inner && { value: inner.value, casts: [...inner.casts, this.cast(as + 1, to - 1, inner.value)] };
  }

  /** MySQL moves a time with an offset into the time zone of the session. Only as a parameter it is a date of the app, which `mysql2` sends without one. */
  private text(value: string): Given {
    return { value: this.isMysql && IS_DATE.test(value) || this.isLost(value) ? undefined : value, casts: [] };
  }

  /** Whether another text may have reached the database. */
  private isLost(value: Stored | undefined): boolean {
    return this.lacksLetters && typeof value === 'string' && /[^\0-\x7f]/.test(value);
  }

  private single({ kind, text, is, param }: Token): Given | null {
    if (kind === 'text') return this.text(text);
    if (kind === 'number') return this.number(text);
    if (kind === 'bytes') return { value: undefined, casts: [] };
    if (is === 'NULL') return { value: null, casts: [] };
    if (is === 'TRUE' || is === 'FALSE') return { value: is === 'TRUE' ? 1 : 0, casts: [] };
    if (kind !== 'param' || param < 0) return null;
    const value = this.params[param];
    if (typeof value === 'boolean') return { value: value ? 1 : 0, casts: [] };
    return { value: typeof value === 'object' && value !== null || this.isLost(value) ? undefined : value, casts: [] };
  }

  private number(text: string): Given {
    if (text.length > 100) return { value: undefined, casts: [] };
    const isWhole = /^-?\d+$/.test(text), plain = plainNumber(text), short = Number(plain);
    // SQLite makes a float of what is not whole, and both do with an exponent. As a text it looks different then.
    const isFloat = /e/i.test(text) || !this.isMysql && (!isWhole || BigInt(text) !== BigInt.asIntN(64, BigInt(text)));
    return { value: String(short) === plain && !(isWhole && !Number.isSafeInteger(short)) ? short : plain, casts: isFloat ? ['float8'] : [] };
  }

  /** The type of Postgres that does the same to a value. With `()`: one that can cut it. */
  private cast(from: number, to: number, value: Scalar | undefined): string {
    const name = this.tokens.slice(from, to).map(({ is, text }) => is || text).join(' ').toLowerCase();
    if (this.isMysql) {
      if (/^signed( integer| int)?$/.test(name) || /^unsigned( integer| int)?$/.test(name) && Number(value) >= 0) return 'int8';
      return { char: 'text', nchar: 'text', double: 'float8', real: 'float8', float: 'float4', date: 'date' }[name] ?? `${name}()`;
    }
    if (name === 'text' && typeof value !== 'number') return name;
    return { integer: 'int8', int: 'int8', bigint: 'int8', real: 'float8', double: 'float8', float: 'float8', numeric: 'numeric', decimal: 'numeric' }[name] ?? `${name}()`;
  }

  /** The parts of the topmost ANDs. */
  private conditions(from: number, to: number): Range[] {
    [from, to] = this.bare(from, to);
    const parts = this.logic(from, to);
    return parts?.by === 'AND' ? parts.ranges.flatMap((range) => this.conditions(...range)) : [[from, to]];
  }

  /** Takes apart what AND and OR connect on this level. Null: nothing is connected, or a part of CASE is left over. */
  private logic(from: number, to: number): { by: 'AND' | 'OR'; ranges: Range[] } | null {
    const ranges: Range[] = [];
    let start = from, between = 0, by: 'AND' | 'OR' = 'AND';
    for (let at = from; at < to; at = this.after(at)) {
      const { is } = this.tokens[at]!;
      if (is === 'WHEN' || is === 'THEN' || is === 'ELSE' || is === 'XOR') return null;
      if (is === 'BETWEEN') between++;
      const isOr = is === 'OR' || this.isMysql && is === '||';
      if (!isOr && is !== 'AND' && !(this.isMysql && is === '&&')) continue;
      if (is === 'AND' && between) { between--; continue; }
      if (isOr) by = 'OR';
      ranges.push([start, at]);
      start = at + 1;
    }
    return ranges.length ? { by, ranges: [...ranges, [start, to]] } : null;
  }

  private equalities(where: Range | undefined): Equality[] {
    return where ? this.conditions(...where).flatMap(([from, to]) => {
      const at = this.find(from, to, '=', '==', '<=>', 'IS', 'IN');
      if (at < 0) return [];
      const left: Range = [from, at], right: Range = [at + 1, to];
      if (this.is(at, 'IN')) {
        const items = this.is(at + 1, '(') && this.after(at + 1) === to ? this.list(at + 1) : [];
        return items.length === 1 ? this.pair(left, items[0]!) : [];
      }
      if (!this.is(at, 'IS')) return [...this.pair(left, right), ...this.pair(right, left)];
      // SQLite: a IS 5, a IS NOT DISTINCT FROM 5
      if (this.isMysql) return [];
      const start = this.is(at + 1, 'NOT') && this.is(at + 2, 'DISTINCT') ? at + 4 : at + 1;
      return this.is(start, 'TRUE', 'FALSE', 'NULL') ? [] : this.pair(left, [start, to]).map((one): Equality => ({ ...one, byIs: true }));
    }) : [];
  }

  /** The column on the left has the value on the right. Of rows: each column its own. */
  private pair(left: Range, right: Range): Equality[] {
    const columns = this.split(...this.bare(...left), ','), values = this.split(...this.bare(...right), ',');
    if (columns.length > 1) return columns.length === values.length ? columns.flatMap((column, index) => this.pair(column, values[index]!)) : [];
    const column = this.named(...left), given = this.given(...right);
    return column && given ? [{ ...column, given }] : [];
  }

  /** The states WHERE wants columns to be in. `isNot`: a NOT stands around it. */
  private asked(where: Range | undefined, isNot = false): Asked[] {
    if (!where) return [];
    let [from, to] = this.bare(...where);
    const parts = this.logic(from, to);
    if (parts) return parts.ranges.flatMap((range) => this.asked(range, isNot));
    if (this.is(from, 'NOT', '!')) {
      while (this.is(from, 'NOT', '!')) [from, isNot] = [from + 1, !isNot];
      return this.asked([from, to], isNot);
    }
    const state = (column: Named | null, is: boolean, given: Given | null): Asked[] => column && given ? [{ ...column, is: is !== isNot, given }] : [];
    const at = this.find(from, to, '=', '==', '<=>', '<>', '!=', 'IS', 'ISNULL', 'NOTNULL', 'NOT'), empty: Given = { value: null, casts: [] };
    if (at < 0) return state(this.named(from, to), true, { value: 1, casts: [] });
    const left = this.named(from, at);
    if (this.is(at, 'ISNULL', 'NOTNULL', 'NOT')) return at + (this.is(at, 'NOT') ? 2 : 1) === to && (!this.is(at, 'NOT') || this.is(at + 1, 'NULL')) ? state(left, this.is(at, 'ISNULL'), empty) : [];
    if (!this.is(at, 'IS')) return [...state(left, !this.is(at, '<>', '!='), this.given(at + 1, to)), ...state(this.named(at + 1, to), !this.is(at, '<>', '!='), this.given(from, at))];
    const isNegated = this.is(at + 1, 'NOT'), start = at + (isNegated ? 2 : 1), isDistinct = this.is(start, 'DISTINCT') && this.is(start + 1, 'FROM');
    if (this.is(start, 'UNKNOWN')) return state(left, !isNegated, empty);
    return state(left, isNegated === isDistinct, this.given(isDistinct ? start + 2 : start, to));
  }
}

const isGiven = (term: Term): term is Given => typeof term === 'object' && 'casts' in term;

/** A number without an exponent as MySQL writes it into a text: `.5` is 0.5, `5.` is 5, and `1.50` stays. */
function plainNumber(text: string): string {
  const [all, sign, whole, rest] = /^(-?)0*(\d*)(?:\.(\d*))?$/.exec(text) ?? [];
  return all === undefined ? text : `${/[1-9]/.test(all) ? sign : ''}${whole || '0'}${rest ? `.${rest}` : ''}`;
}

/** At most two of each: a query can use another one twice, that one a third one twice, and so on. */
export function fewer(sources: Source[]): Source[] {
  const seen = new Map<string, number>();
  if (sources.length < 3) return sources;
  return sources.filter(({ schema, table, written, mixed }) => {
    const name = JSON.stringify([schema, table, written, mixed]), count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count <= 2;
  });
}

function joined(others: Map<string, TableRef> | undefined, own: Map<string, TableRef>): Map<string, TableRef> {
  const all = new Map(own);
  for (const [name, ref] of others ?? []) all.set(name, all.has(name) ? NOWHERE : ref);
  return all;
}

/** Remembers what `find` gives. While it is still at work: nothing. */
function once(find: () => Source[]): () => Source[] {
  let found: Source[] | null = null;
  return () => {
    if (found) return found;
    found = [];
    return found = find();
  };
}
