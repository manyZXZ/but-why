import { parse } from 'libpg-query';
import type { ColumnRef, DeleteStmt, InsertStmt, Node, RangeVar, ReturningClause, SelectStmt, UpdateStmt, WithClause } from 'libpg-query';
import type { Scalar, SqlEvent, Stored } from '../shared/protocol.js';
import { fewer, readOther } from './sql-other.js';
import { amountOf } from './stored.js';

export interface TableRef { schema: string | null; table: string }                     // schema null: the search path decides
export interface Source extends TableRef { written: boolean; mixed?: true }            // written: its rows come out of a write in WITH. mixed: UNION puts them under those of other tables
/** A parameter or a constant. */
export interface Given { value: Scalar | undefined; casts: string[] }                  // undefined: the value was not kept; casts: from the inside out
/** What a column is set to. 'kept': `COALESCE(null, column)` writes nothing. 'default': the word DEFAULT, not told for Postgres. excluded: what VALUES gave this column. added: `column + 1`, `column - 1`. */
export type Term = Given | 'computed' | 'default' | 'kept' | { excluded: string; orKept: boolean } | { added: number };
export interface Named { schema: string | null; name: string | null; column: string }  // a column and the name in front of it
export interface Equality extends Named { given: Given; byIs?: true }                     // byIs: to IS of SQLite, NULL is equal to NULL
export interface Asked extends Named { is: boolean; given: Given }                     // WHERE wants rows where the column is (or is not) this
export interface Assignment { column: string; term: Term }
/** A column of the result: `*` or `star.*`, a column with what the text calls it there, or something that the database computes. */
export type ListItem = { star: string | null } | { column: string; table: string | null; schema: string | null; name: string } | { computed: true };

/** What a statement takes its rows from. */
export interface Statement {
  verb: 'select' | 'insert' | 'update' | 'delete' | 'other';                           // other: a write this file does not take apart
  tables: Map<string, TableRef>;                                                       // named by the statement itself, by the name that stands in front of their columns
  only: TableRef | null;                                                               // the table of a column without a name in front
  sources: Source[];                                                                   // every table whose columns the result can hold, once per reference
  equalities: Equality[];                                                              // of the topmost ANDs of WHERE
  list?: ListItem[] | null;                                                            // what SELECT or RETURNING lists. null: it could not be read. Not told for Postgres
  hides?: Set<string>;                                                                 // FROM holds more than `tables`: queries, names of WITH and functions, called so, with any columns
  merges?: true;                                                                       // USING or NATURAL makes one column of two
}
export interface Write extends Statement {
  verb: 'insert' | 'update' | 'delete' | 'other';
  target: TableRef | null;
  columns: string[] | null;                                                            // as listed; null: not listed
  sets: Assignment[];                                                                  // of UPDATE, or of DO UPDATE
  lists: Term[][] | null;                                                              // the rows of VALUES; null: they come from a SELECT
  conflict: { update: boolean; on: string[]; constraint: string | null; replaces?: true } | null;                       // ON CONFLICT. replaces: the rows it meets are deleted
  hasOwnNumber?: true;                                                                 // of MySQL: LAST_INSERT_ID(…) in it gives the driver a number of its own
  asked: Asked[];
  ifMissing: boolean;                                                                  // INSERT … SELECT … WHERE NOT EXISTS (…)
  isOther: (index: number, count: number) => boolean;                                  // the result column, one of `count`, is not of the row as the write left it
}
export interface Query { statements: Statement[]; inWith: Write[] }

type Kind = Node extends infer Each ? Each extends unknown ? keyof Each : never : never;
type Content<K extends Kind> = Extract<Node, Record<K, unknown>>[K];
type Ctes = Map<string, Source[]>;                                                     // the name in WITH: the tables behind it

function part<K extends Kind>(node: Node | undefined, kind: K): Content<K> | undefined {
  return (node as Partial<Record<K, Content<K>>> | undefined)?.[kind];
}

const word = (node: Node | undefined) => part(node, 'String')?.sval ?? '';
const refTo = (table: RangeVar | undefined): TableRef => ({ schema: table?.schemaname ?? null, table: table?.relname ?? '' });
const callName = (table: RangeVar | undefined) => table?.alias?.aliasname ?? table?.relname ?? '';
export const isWrite = (statement: Statement): statement is Write => statement.verb !== 'select';

/** The part of an event that says what was sent. */
export type Sent = Pick<SqlEvent, 'text' | 'params' | 'dialect' | 'names' | 'charset'>;

const known = new WeakMap<Sent, Query | null>();
/** Hands on what was read from this event, or from the one it was made of: `readSql` then reads it no more. */
export const keepQuery = (event: SqlEvent, query: Query | null): void => { known.set(event, query); };

/** What the text reads and writes, as far as the text alone can tell. Null: the parser does not know this syntax. */
export async function readSql(sent: Sent): Promise<Query | null> {
  const { text, params, dialect, names, charset } = sent, before = known.get(sent);
  if (before !== undefined) return before;
  if (dialect) return readOther(text, params, dialect, names, charset);
  const tree = await parse(text).catch(() => null);
  if (!tree) return null;
  const reader = new Reader(params);
  const statements = (tree.stmts ?? []).flatMap(({ stmt }) => reader.statement(stmt, new Map()) ?? []);
  return { statements, inWith: reader.inWith };
}

class Reader {
  readonly inWith: Write[] = [];

  constructor(private readonly params: Stored[]) {}

  statement(node: Node | undefined, outer: Ctes): Statement | null {
    const select = part(node, 'SelectStmt'), insert = part(node, 'InsertStmt'), update = part(node, 'UpdateStmt'), remove = part(node, 'DeleteStmt');
    if (select) return this.select(select, outer);
    if (insert) return this.insert(insert, outer);
    if (update) return this.update(update, outer);
    if (remove) return this.remove(remove, outer);
    return this.other(node, outer);
  }

  private select(select: SelectStmt, outer: Ctes): Statement {
    const ctes = this.with(select.withClause, outer);
    const halves: SelectStmt[] = [];
    let one: SelectStmt | undefined = select;
    // Each UNION holds all those before it on its left, and there can be thousands.
    for (; one?.rarg && (one === select || !one.withClause); one = one.larg) halves.unshift(one.rarg);
    if (one && one !== select) halves.unshift(one);
    const from = this.from(select.fromClause ?? [], ctes);
    return { verb: 'select', ...from, sources: fewer([...from.sources, ...halves.flatMap((half) => this.select(half, ctes).sources)]), equalities: this.equalities(select.whereClause) };
  }

  private update(update: UpdateStmt, outer: Ctes): Write {
    const ctes = this.with(update.withClause, outer), target = callName(update.relation);
    return { ...this.write('update', update.relation, update.fromClause, update.whereClause, update.returningClause, ctes),
      sets: this.assignments(update.targetList, target), asked: this.asked(update.whereClause, false).filter(({ name }) => name === null || name === target) };
  }

  private remove(remove: DeleteStmt, outer: Ctes): Write {
    return this.write('delete', remove.relation, remove.usingClause, remove.whereClause, remove.returningClause, this.with(remove.withClause, outer));
  }

  private insert(insert: InsertStmt, outer: Ctes): Write {
    const ctes = this.with(insert.withClause, outer);
    const query = part(insert.selectStmt, 'SelectStmt');
    if (query?.withClause) this.with(query.withClause, ctes);
    const lists = !insert.selectStmt ? [[]] : query?.valuesLists?.map((list) => (part(list, 'List')?.items ?? []).map((item) => this.term(item, null, null)));
    const conflict = insert.onConflictClause;
    const update = conflict?.action === 'ONCONFLICT_UPDATE';
    return { ...this.write('insert', insert.relation, undefined, undefined, insert.returningClause, ctes),
      columns: insert.cols?.map((column) => part(column, 'ResTarget')?.name ?? '') ?? null, lists: lists ?? null,
      sets: update ? this.assignments(conflict.targetList, callName(insert.relation)) : [],
      conflict: conflict ? { update, constraint: conflict.infer?.conname ?? null,
        on: (conflict.infer?.indexElems ?? []).map((element) => part(element, 'IndexElem')?.name ?? '') } : null,
      ifMissing: conditions(query?.whereClause).some((node) => {
        const not = part(node, 'BoolExpr');
        return not?.boolop === 'NOT_EXPR' && part(not.args?.[0], 'SubLink')?.subLinkType === 'EXISTS_SUBLINK';
      }) };
  }

  /** Writes that name their table but whose rows cannot be told. Null: no write. */
  private other(node: Node | undefined, outer: Ctes): Write | null {
    const merge = part(node, 'MergeStmt'), copy = part(node, 'CopyStmt'), truncate = part(node, 'TruncateStmt');
    if (merge) return this.write('other', merge.relation, undefined, undefined, merge.returningClause, this.with(merge.withClause, outer));
    if (copy?.is_from) return this.write('other', copy.relation, undefined, undefined, undefined, outer);
    if (truncate?.relations?.length === 1) return this.write('other', part(truncate.relations[0], 'RangeVar'), undefined, undefined, undefined, outer);
    // What a procedure does cannot be seen, only that it ran.
    return truncate || part(node, 'CallStmt') || part(node, 'DoStmt') ? { ...this.write('other', undefined, undefined, undefined, undefined, outer), target: null } : null;
  }

  private write(verb: Write['verb'], relation: RangeVar | undefined, from: Node[] | undefined, where: Node | undefined, returning: ReturningClause | undefined, ctes: Ctes): Write {
    const target: Node[] = relation ? [{ RangeVar: relation }] : [];
    // The target is always a real table, also when WITH uses the same name.
    const own = this.from(target, new Map()), others = this.from(from ?? [], ctes);
    return { verb, target: refTo(relation), tables: new Map([...others.tables, ...own.tables]), only: from?.length ? null : own.only,
      sources: [...own.sources, ...others.sources], equalities: this.equalities(where),
      columns: null, sets: [], lists: null, conflict: null, asked: [], ifMissing: false, isOther: otherValues(returning, verb === 'delete' ? 'new' : 'old') };
  }

  /** Reads WITH: its writes go to `inWith`, the names it makes known are returned. */
  private with(clause: WithClause | undefined, outer: Ctes): Ctes {
    if (!clause) return outer;
    const ctes = new Map(outer);
    for (const item of clause.ctes ?? []) {
      const { ctename, ctequery } = part(item, 'CommonTableExpr') ?? {};
      if (!ctename) continue;
      if (clause.recursive) ctes.set(ctename, []);
      const inner = this.statement(ctequery, ctes);
      const written = inner !== null && isWrite(inner);
      if (written) this.inWith.push(inner);
      ctes.set(ctename, fewer((inner?.sources ?? []).map((source) => ({ ...source, written: written || source.written }))));
    }
    return ctes;
  }

  private from(items: Node[], ctes: Ctes): Pick<Statement, 'tables' | 'only' | 'sources'> {
    const tables = new Map<string, TableRef>(), sources: Source[] = [];
    let hidden = false;
    const visit = (node: Node | undefined): void => {
      const table = part(node, 'RangeVar'), join = part(node, 'JoinExpr'), query = part(node, 'RangeSubselect'), sample = part(node, 'RangeTableSample');
      if (join) return [join.larg, join.rarg].forEach(visit);
      if (sample) return visit(sample.relation);
      const behind = table && !table.schemaname ? ctes.get(table.relname ?? '') : undefined;
      if (table && !behind) {
        tables.set(callName(table), refTo(table));
        sources.push({ ...refTo(table), written: false });
      } else {
        hidden = true;
        sources.push(...behind ?? (query && this.statement(query.subquery, ctes)?.sources) ?? []);
      }
    };
    items.forEach(visit);
    return { tables, sources, only: !hidden && sources.length === 1 ? sources[0] ?? null : null };
  }

  private assignments(targets: Node[] | undefined, table: string): Assignment[] {
    return (targets ?? []).flatMap((node) => {
      const { name: column, indirection, val } = part(node, 'ResTarget') ?? {};
      if (!column) return [];
      if (indirection?.length) return [{ column, term: 'computed' as const }];   // SET tags[1] = …, SET address.city = …
      const many = part(val, 'MultiAssignRef');                                  // SET (a, b) = ($1, $2)
      return [{ column, term: this.term(many ? part(many.source, 'RowExpr')?.args?.[(many.colno ?? 1) - 1] : val, column, table) }];
    });
  }

  private term(node: Node | undefined, column: string | null, table: string | null): Term {
    const plain = this.given(node) ?? excluded(node);
    if (plain) return plain;
    const isColumn = (one: Named | null): boolean => column !== null && one?.column === column && (one.name === null || one.name === table);
    const sum = part(node, 'A_Expr'), sign = sum?.kind === 'AEXPR_OP' ? word(sum.name?.at(-1)) : '', [left, right] = [sum?.lexpr, sum?.rexpr];
    const amount = (sign === '+' || sign === '-') && isColumn(named(left)) ? right : sign === '+' && isColumn(named(right)) ? left : undefined;
    const added = amountOf(this.given(amount)?.value);
    if (added !== undefined) return { added: sign === '-' ? -added : added };
    const args = part(node, 'CoalesceExpr')?.args ?? [], first = this.given(args[0]), given = excluded(args[0]);
    const orKept = args.length === 2 && isColumn(named(args[1]));
    if (first && first.value !== null) return first;
    if (first && orKept) return 'kept';
    return given && orKept ? { ...given, orKept } : 'computed';
  }

  /** The value of `$n`, of a constant, or of one of them with a cast. */
  private given(node: Node | undefined): Given | null {
    const casts: string[] = [];
    let inner = node;
    for (let cast = part(inner, 'TypeCast'); cast; cast = part(inner, 'TypeCast')) {
      casts.unshift(word(cast.typeName?.names?.at(-1)) + (cast.typeName?.typmods?.length ? '()' : ''));
      inner = cast.arg;
    }
    const param = part(inner, 'ParamRef'), constant = part(inner, 'A_Const');
    if (param) {
      const value = this.params[(param.number ?? 0) - 1];
      return { value: typeof value === 'object' && value !== null ? undefined : value, casts };
    }
    if (!constant) return null;
    // The parser leaves out the content of 0, false and ''.
    if (constant.isnull) return { value: null, casts };
    if (constant.ival) return { value: constant.ival.ival ?? 0, casts };
    if (constant.boolval) return { value: constant.boolval.boolval ?? false, casts };
    if (constant.sval) return { value: constant.sval.sval ?? '', casts };
    const number = constant.fval?.fval;
    // As a text it has no exponent: 1e3 becomes 1000.
    if (/e/i.test(number ?? '')) casts.unshift('numeric');
    return number === undefined ? null : { value: String(Number(number)) === number ? Number(number) : number, casts };
  }

  private equalities(where: Node | undefined): Equality[] {
    const pair = (left: Node | undefined, right: Node | undefined): Equality[] => {
      const column = named(left), given = this.given(right);
      return column && given ? [{ ...column, given }] : [];
    };
    return conditions(where).flatMap((node) => {
      const test = part(node, 'A_Expr');
      if (!test || word(test.name?.at(-1)) !== '=') return [];
      const items = test.kind === 'AEXPR_IN' ? part(test.rexpr, 'List')?.items ?? [] : [];
      if (items.length === 1) return pair(test.lexpr, items[0]);
      return test.kind === 'AEXPR_OP' ? [...pair(test.lexpr, test.rexpr), ...pair(test.rexpr, test.lexpr)] : [];
    });
  }

  /** The states WHERE wants columns to be in. `not`: a NOT stands around it. */
  private asked(node: Node | undefined, not: boolean): Asked[] {
    const logic = part(node, 'BoolExpr'), empty = part(node, 'NullTest'), truth = part(node, 'BooleanTest'), test = part(node, 'A_Expr');
    if (logic) return (logic.args ?? []).flatMap((arg) => this.asked(arg, logic.boolop === 'NOT_EXPR' ? !not : not));
    const state = (column: Named | null, is: boolean, value: Scalar): Asked[] => column ? [{ ...column, is: is !== not, given: { value, casts: [] } }] : [];
    if (empty) return state(named(empty.arg), empty.nulltesttype === 'IS_NULL', null);
    if (truth) {
      const kind = truth.booltesttype ?? '';
      return state(named(truth.arg), !kind.startsWith('IS_NOT'), kind.endsWith('UNKNOWN') ? null : kind.endsWith('TRUE'));
    }
    if (!test) return state(named(node), true, true);
    const operator = word(test.name?.at(-1)), equal = test.kind === 'AEXPR_OP' && operator === '=' || test.kind === 'AEXPR_NOT_DISTINCT';
    if (!equal && !(test.kind === 'AEXPR_OP' && operator === '<>') && test.kind !== 'AEXPR_DISTINCT') return [];
    return [[test.lexpr, test.rexpr], [test.rexpr, test.lexpr]].flatMap(([left, right]) => {
      const column = named(left), given = this.given(right);
      return column && given ? [{ ...column, is: equal !== not, given }] : [];
    });
  }
}

/** The parts of the topmost ANDs. */
function conditions(node: Node | undefined): Node[] {
  const and = part(node, 'BoolExpr');
  if (and?.boolop === 'AND_EXPR') return (and.args ?? []).flatMap(conditions);
  return node ? [node] : [];
}

function named(node: Node | undefined): Named | null {
  const fields = part(node, 'ColumnRef')?.fields;
  if (!fields || part(fields.at(-1), 'A_Star')) return null;
  return { schema: word(fields.at(-3)) || null, name: word(fields.at(-2)) || null, column: word(fields.at(-1)) };
}

function excluded(node: Node | undefined): { excluded: string; orKept: boolean } | null {
  const column = named(node);
  return column?.name === 'excluded' && !column.schema ? { excluded: column.column, orKept: false } : null;
}

/**
 * Postgres 18 can return `old.column`, and for a deleted row `new.column`, which is null. The positions are not known with a `*` beside it,
 * or when the hook had to leave out a column because its name stands twice. Then every column counts as such a one.
 */
function otherValues(returning: ReturningClause | undefined, side: 'old' | 'new'): Write['isOther'] {
  const columns = (returning?.exprs ?? []).map((node) => part(part(node, 'ResTarget')?.val, 'ColumnRef'));
  const names = new Set([side, ...(returning?.options ?? []).flatMap((node) => {
    const option = part(node, 'ReturningOption');
    return option?.option === `RETURNING_OPTION_${side.toUpperCase()}` && option.value ? [option.value] : [];
  })]);
  const isOther = (column: ColumnRef | undefined) => (column?.fields?.length ?? 0) > 1 && names.has(word(column?.fields?.[0]));
  if (!columns.some(isOther)) return () => false;
  const star = columns.some((column) => part(column?.fields?.at(-1), 'A_Star'));
  return (index, count) => star || count !== columns.length || isOther(columns[index]);
}
