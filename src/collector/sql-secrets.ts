import { parse } from 'libpg-query';
import type { SelectStmt } from 'libpg-query';
import { isSecret as isSecretName, isSecretPath } from '../shared/value.js';

/** A column of a result, also of a query inside of the text. name '*': Postgres makes one of its own. Null: it is a star, which stands for many. of: the columns it is made of. */
interface Shown { name: string | null; isSecret: boolean; of: string[] }
type Rule = (name: string) => boolean;
type Fields = Record<string, unknown>;

const STAR: Shown = { name: null, isSecret: false, of: [] };
const COUNTS = /^(?:count|(?:char_|character_|octet_|bit_|array_|json_array_|jsonb_array_)?length|cardinality)$/;
const BUILDS = /^jsonb?_build_object$/;
/** What takes a field out of JSON. */
const STEPS = /^[-#]>>?$/;

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const field = (node: unknown, ...path: string[]): unknown => path.reduce((at, name) => (at as Fields | null | undefined)?.[name], node);
const textOf = (node: unknown): string => String(field(node, 'String', 'sval') ?? '');

/** The names on a path in JSON: `$.security.answer`, `{security,answer}`, `$."api key"`. Another text is one name: `config ->> 'api key'`. A name that is never closed goes on to the end. */
export const namesOnPath = (text: string): string[] => (isPath(text) ? Array.from(text.matchAll(/"((?:[^"\\]|\\[^])*)"?|[\p{L}_][\p{L}\p{N}_$-]*/gu), ([all, quoted]) => quoted ?? all) : [text]);
export const isPath = (text: string): boolean => /^\s*(?:(?:strict|lax)\s+)?\$(?:[.[*]|\s*$)|^\{[^]*\}$/i.test(text);

/** Whether a path asks for a secret, as `isSecretPath` tells it of a field: two names can be one together, `security` and `answer`. `key` says nothing, whatever stands before it. */
export const asksSecret = (names: string[], isSecret: Rule): boolean => names.some((name, i) => isSecret(name)
  || (i > 0 && !isSecretName(name) && !isSecretName(names[i - 1]!) && isSecretPath(`${names[i - 1]}.${name}`)));

/**
 * `secretNames` for Postgres, out of its own tree: what a result column may be called that gives a secret one, `config ->> $1 as x` with 'password' too. In small letters.
 * '*': every name. Null: the text could not be read. `params`: the texts in each of them. The text is read once for every rule.
 */
export async function secretNamesOfPostgres(text: string, params: string[][]): Promise<(isSecret: Rule) => Set<string> | null> {
  const tree = await parse(text).catch(() => null);
  return (isSecret) => {
    try {
      return tree && new Reader(params, isSecret).names((tree.stmts ?? []).map(({ stmt }) => stmt));
    } catch {
      return null;                                           // queries in queries without an end
    }
  };
}

class Reader {
  private readonly all: Shown[] = [];
  private isVague = false;                                   // somewhere nobody can count which column gets which name

  constructor(private readonly params: string[][], private readonly isSecret: Rule) {}

  names(statements: unknown[]): Set<string> {
    for (const one of statements) this.query(one);
    const found = new Set<string>(), users = new Map<string, Shown[]>(), left = this.all.filter(({ isSecret }) => isSecret);
    for (const one of this.all) for (const name of one.of) {
      const low = name.toLowerCase(), known = users.get(low);
      if (known) known.push(one);
      else users.set(low, [one]);
    }
    for (const { name } of left) {                           // it grows while it is read
      const low = (name ?? '*').toLowerCase();
      if (found.has(low)) continue;
      found.add(low);
      for (const one of users.get(low) ?? []) left.push(one);
    }
    return this.isVague && found.size ? found.add('*') : found;
  }

  /** The columns that a query or a write gives back. */
  private query(node: unknown): Shown[] {
    const select = field(node, 'SelectStmt') as SelectStmt | undefined;
    if (select) return this.select(select);
    const write = field(node, 'InsertStmt') ?? field(node, 'UpdateStmt') ?? field(node, 'DeleteStmt') ?? field(node, 'MergeStmt');
    this.with(field(write, 'withClause'));
    for (const source of [field(write, 'fromClause'), field(write, 'usingClause'), [field(write, 'sourceRelation')]]) this.from(listOf(source));
    return this.list(listOf(field(write, 'returningClause', 'exprs')));
  }

  private select(select: SelectStmt): Shown[] {
    this.with(select.withClause);
    if (select.larg && select.rarg) return this.together(this.select(select.larg), this.select(select.rarg));
    this.from(listOf(select.fromClause));
    const rows = listOf(select.valuesLists).map((row) => listOf(field(row, 'List', 'items')).map((value, i) => this.shown(`column${i + 1}`, [value])));
    return rows.length ? rows.reduce((one, other) => this.together(one, other)) : this.list(listOf(select.targetList));
  }

  private with(clause: unknown): void {
    for (const one of listOf(field(clause, 'ctes'))) {
      const named = field(one, 'CommonTableExpr');
      this.called(field(named, 'ctequery'), field(named, 'ctename'), field(named, 'aliascolnames'));
    }
  }

  private from(nodes: unknown[]): void {
    for (const node of nodes) {
      const join = field(node, 'JoinExpr'), inner = field(node, 'RangeSubselect');
      if (join) this.from([field(join, 'larg'), field(join, 'rarg')]);
      else if (inner) this.called(field(inner, 'subquery'), field(inner, 'alias', 'aliasname'), field(inner, 'alias', 'colnames'));
      else if (node && !field(node, 'RangeVar')) this.shown('*', [node]);      // a function can name its columns itself
    }
  }

  /** A query with a name: `(select …) t (a, b)`. The name alone is a whole row of it, and what is called like a secret in there stays visible as one. */
  private called(query: unknown, name: unknown, columns: unknown): void {
    const shown = this.query(query), names = listOf(columns).map((one) => this.kept({ name: textOf(one), isSecret: false, of: [] }));
    const all = names.length ? [...this.together(names, shown.slice(0, names.length)), ...shown.slice(names.length)] : shown;
    if (typeof name === 'string') this.all.push({ name, isSecret: false, of: all.flatMap((one) => (one.name !== null && !this.isSecret(one.name) ? one.name : [])) });
  }

  /** Two lists, of which the first one gives the names. */
  private together(first: Shown[], second: Shown[]): Shown[] {
    if (first.length !== second.length || [...first, ...second].some(({ name }) => name === null)) {
      this.isVague = true;
      return [STAR];
    }
    // Into the first list, not into a new one: a UNION can have thousands of halves.
    for (const [i, one] of first.entries()) {
      one.isSecret ||= second[i]!.isSecret;
      for (const name of second[i]!.of) one.of.push(name);
    }
    return first;
  }

  private list(targets: unknown[]): Shown[] {
    return targets.map((target) => {
      const value = field(target, 'ResTarget', 'val'), last = listOf(field(value, 'ColumnRef', 'fields') ?? field(value, 'FuncCall', 'funcname')).at(-1);
      return field(last, 'A_Star') ? STAR : this.shown(String(field(target, 'ResTarget', 'name') ?? (textOf(last) || '*')), [value]);
    });
  }

  private shown(name: string, values: unknown[]): Shown {
    const shown = { name, isSecret: false, of: [] };
    this.oneOf(values, shown);
    return this.kept(shown);
  }

  private kept(shown: Shown): Shown {
    this.all.push(shown);
    return shown;
  }

  /** The value is one of these. One that is only a text or a parameter was given by the app. */
  private oneOf(values: unknown[], shown: Shown): void {
    for (const value of values) if (!isGiven(value)) this.made(value, shown);
  }

  /** Looks for what a value is made of. What is only asked or counted is not in it. */
  private made(node: unknown, shown: Shown): void {
    if (typeof node !== 'object' || node === null) return;
    if (Array.isArray(node)) return void node.forEach((one) => this.made(one, shown));
    for (const [kind, content] of Object.entries(node)) {
      shown.isSecret ||= asksSecret(this.stepsInto(kind, content), this.isSecret);
      if (kind === 'String') shown.isSecret ||= this.isSecret(textOf(node));         // the field of a row, or a function
      else if (kind === 'A_Const') shown.isSecret ||= this.saysSecret(String(field(content, 'sval', 'sval') ?? ''));
      else if (kind === 'ParamRef') shown.isSecret ||= (this.params[Number(field(content, 'number')) - 1] ?? []).some((text) => this.saysSecret(text));
      else if (kind === 'ColumnRef') {
        const name = textOf(listOf(field(content, 'fields')).at(-1));
        shown.isSecret ||= this.isSecret(name);
        shown.of.push(name);
      } else if (kind === 'FuncCall') this.call(content, shown);
      else if (kind === 'CaseExpr') this.oneOf([...listOf(field(content, 'args')).map((one) => field(one, 'CaseWhen', 'result')), field(content, 'defresult')], shown);
      else if (kind === 'CoalesceExpr' || kind === 'MinMaxExpr') this.oneOf(listOf(field(content, 'args')), shown);
      else if (kind === 'SubLink') {
        if (/^(?:EXPR|ARRAY)_/.test(String(field(content, 'subLinkType')))) this.made(field(content, 'subselect'), shown);
      } else if (kind === 'SelectStmt') {
        for (const { isSecret, of } of this.query(node)) {
          shown.isSecret ||= isSecret;
          for (const name of of) shown.of.push(name);
        }
      } else if (kind !== 'NullTest' && kind !== 'BooleanTest' && kind !== 'typeName') this.made(content, shown);
    }
  }

  /** Where an expression goes one step or more into JSON: their names, with the step before. `config -> 'security' ->> 'answer'`, `config #>> array['security', 'answer']`. */
  private stepsInto(kind: string, content: unknown): string[] {
    if (kind === 'A_Expr') return STEPS.test(textOf(listOf(field(content, 'name'))[0])) ? [...this.steps(field(content, 'lexpr')), ...this.steps(field(content, 'rexpr'))] : [];
    if (kind === 'FuncCall') return /_extract_path(?:_text)?$/.test(textOf(listOf(field(content, 'funcname')).at(-1))) ? listOf(field(content, 'args')).flatMap((one) => this.steps(one)) : [];
    return kind === 'A_Indirection' ? [...this.steps(field(content, 'arg')), ...listOf(field(content, 'indirection')).flatMap((one) => this.steps(field(one, 'A_Indices', 'uidx')))] : [];
  }

  /** The last names on the path that this goes. */
  private steps(node: unknown): string[] {
    const expression = field(node, 'A_Expr'), cast = field(node, 'TypeCast', 'arg'), param = field(node, 'ParamRef', 'number'), text = field(node, 'A_Const', 'sval', 'sval');
    if (cast) return this.steps(cast);
    if (expression) return STEPS.test(textOf(listOf(field(expression, 'name'))[0])) ? this.steps(field(expression, 'rexpr')) : [];
    if (typeof text === 'string') return namesOnPath(text);
    return param ? (this.params[Number(param) - 1] ?? []).flatMap(namesOnPath) : listOf(field(node, 'A_ArrayExpr', 'elements')).flatMap((one) => this.steps(one));
  }

  private call(call: unknown, shown: Shown): void {
    const name = listOf(field(call, 'funcname')).at(-1), args = listOf(field(call, 'args'));
    if (COUNTS.test(textOf(name))) return;
    if (!BUILDS.test(textOf(name))) return this.made([name, ...args], shown);
    // A field that is called like a secret is found in the value by its name.
    for (let i = 0; i < args.length; i += 2) {
      const key: Shown = { name: '*', isSecret: false, of: [] };
      this.made(args[i], key);
      if (!key.isSecret) this.made(args[i + 1], shown);
    }
  }

  /** A field in JSON by its path, `{smtp,password}` or `$.password`. */
  private saysSecret(text: string): boolean {
    return (text.match(/[\p{L}_][\p{L}\p{N}_$-]*/gu) ?? []).some(this.isSecret) || (isPath(text) && asksSecret(namesOnPath(text), this.isSecret));
  }
}

const isGiven = (node: unknown): boolean => {
  const inner = field(node, 'TypeCast', 'arg');
  return inner ? isGiven(inner) : Boolean(field(node, 'A_Const') ?? field(node, 'ParamRef'));
};
