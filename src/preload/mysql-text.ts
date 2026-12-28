import type { Stored } from '../shared/protocol.js';
import type { TxWord } from './pg.js';

/** `word`: a name, a key word or a number. `quoted`: a name in backticks. `sign`: one character of anything else. */
interface Token { kind: 'word' | 'quoted' | 'text' | 'sign'; value: string; at: number }

const NEXT = /[\w$\u0080-\uffff]+|[^\s\w$\u0080-\uffff]/g;
const ENDS: Record<string, RegExp> = { "'": /\\[^]|''?/g, '"': /\\[^]|""?/g, '`': /``?/g };

/** Where the quoted text ends that starts here. Not one pattern for all of it: V8 has no room for that over a text of megabytes. */
function endOfQuoted(text: string, at: number): number {
  const sign = text[at]!, end = ENDS[sign]!;
  end.lastIndex = at + 1;
  for (let found = end.exec(text); found; found = end.exec(text)) if (found[0] === sign) return end.lastIndex;
  return text.length;
}

/** Where the comment ends that starts here, or -1. What stands behind `/*!` is a part of the statement, so there only the signs are left out. */
function endOfComment(text: string, at: number): number {
  const start = text.slice(at, at + 10);
  if (/^(?:#|--(?:\s|$))/.test(start)) {
    const end = text.indexOf('\n', at);
    return end < 0 ? text.length : end;
  }
  const [signs] = /^(?:\/\*M?!\d*|\*\/)/.exec(start) ?? [];
  if (signs) return at + signs.length;
  if (!start.startsWith('/*')) return -1;
  const end = text.indexOf('*/', at + 2);
  return end < 0 ? text.length : end + 2;
}

/** The parts of a text, without its comments. */
function* tokensOf(text: string): Generator<Token> {
  for (let at = 0; ;) {
    NEXT.lastIndex = at;
    const found = NEXT.exec(text);
    if (!found) return;
    const [value] = found, start = found.index;
    at = start + value.length;
    if (ENDS[value]) {
      at = endOfQuoted(text, start);
      yield value === '`' ? { kind: 'quoted', value: text.slice(start + 1, at - 1).replaceAll('``', '`'), at: start } : { kind: 'text', value: '', at: start };
      continue;
    }
    const end = /[#\-/*]/.test(value) ? endOfComment(text, start) : -1;
    if (end >= 0) at = end;
    else yield { kind: /^[\w$\u0080-\uffff]/.test(value) ? 'word' : 'sign', value, at: start };
  }
}

/** How the first statement of a text begins, in small letters. */
export function firstWords(text: string, count: number): string[] {
  const words: string[] = [];
  for (const { kind, value } of tokensOf(text)) {
    if (value === ';' && kind === 'sign' && words.length) break;
    if (/^[;(]$/.test(value) && !words.length) continue;     // `(select …) union …`
    words.push(value.toLowerCase());
    if (words.length === count) break;
  }
  return words;
}

export interface Part { text: string; params: Stored[] }

/** The statements of a text that holds several, each with its parameters. */
export function statementsOf(text: string, params: Stored[]): Part[] {
  const statements: Part[] = [];
  let start = 0, from = 0, given = 0, isEmpty = true;
  const add = (end: number): void => {
    if (!isEmpty) statements.push({ text: text.slice(start, end).trim(), params: params.slice(from, given) });
    [start, from, isEmpty] = [end + 1, given, true];
  };
  for (const { kind, value, at } of tokensOf(text)) {
    if (kind === 'sign' && value === ';') {
      add(at);
      continue;
    }
    isEmpty = false;
    if (kind === 'sign' && value === '?') given++;
  }
  add(text.length);
  return statements;
}

const WORDS = 12;                                            // more than any statement here needs

/** What this statement does to the transaction. Null: it is none of the words for that. */
export function txWordOf(text: string): TxWord | null {
  const words = firstWords(text, WORDS), [first, second] = words, savepoint = words.at(-1) ?? '';
  const isTo = first === 'rollback' && words.includes('to');
  const state = first === 'begin' || first === 'start' && second === 'transaction' ? 'begin' : first === 'savepoint' ? 'savepoint'
    : first === 'release' && second === 'savepoint' ? 'release' : isTo ? 'rollback-to' : first === 'commit' || first === 'rollback' ? first : null;
  const isNamed = state === 'savepoint' || state === 'release' || isTo;
  return state && { state, savepoint: isNamed ? savepoint : null, chain: !isNamed && words.join(' ').includes('and chain') };
}

/**
 * Whether a column holds what was sent, or an error comes, in the `sql_mode` that these words name. Without a strict one MySQL changes what does not fit,
 * and two others make something else of the quotes and backslashes in a text.
 */
export const isPlainMode = (words: string): boolean => /STRICT_(?:TRANS|ALL)_TABLES|TRADITIONAL/i.test(words) && !/ANSI|NO_BACKSLASH_ESCAPES/i.test(words);

/** The name of the table that a statement makes for this connection alone. */
export function temporaryTable(text: string): string | null {
  const [create, temporary, table, ...names] = firstWords(text, WORDS);
  if (create !== 'create' || temporary !== 'temporary' || table !== 'table') return null;
  const [name = null, dot, last] = names[0] === 'if' ? names.slice(3) : names;
  return dot === '.' ? last ?? null : name;
}

/** What can stand in front of a name without being the table that gets this name. */
const KEY_WORDS = new Set(`from join straight_join update into table tables select distinct distinctrow all by where and or xor on set in not like between is case when then else
  having limit offset using interval exists any some of ignore delayed low_priority high_priority quick only values value div mod regexp rlike escape separator for key index
  primary unique returning over partition order group window end natural inner cross left right outer lateral delete insert replace with recursive duplicate default collate binary`.split(/\s+/));

/** Where a column comes from, as MySQL says it. `table` is the name that the statement gives to `orgTable`. */
export interface Origin { schema: string; table: string; orgTable: string }

/**
 * Whether the statement itself reads `orgTable` under the name `table`. When the rows come out of a subquery, a WITH or a view that MySQL
 * keeps apart, it names the table far inside, but the column as it is called outside. That can be the name of any other column.
 */
export function isReadDirectly(text: string, { schema, table, orgTable }: Origin, database: string | null): boolean {
  const name = table.toLowerCase(), real = orgTable.toLowerCase(), place = schema.toLowerCase(), tokens = partsOf(text);
  const hasWith = tokens.some((token) => isWord(token, 'with'));
  let isNamed = false, isInPlace = place === database?.toLowerCase();
  for (const [i, { kind, value }] of tokens.entries()) {
    if (kind !== 'word' && kind !== 'quoted') continue;
    const next = tokens[i + 1], own = value.toLowerCase();
    if (own === place && next?.value === '.') isInPlace = true;
    if (own !== name || next?.value === '.') continue;
    const last = tokens[i - 1], before = isWord(last, 'as') ? tokens[i - 2] : last;
    if (hasWith && (isWord(next, 'as') && tokens[i + 2]?.value === '(' || next?.value === '(' && (last?.value === ',' || isWord(last, 'with') || isWord(last, 'recursive')))) return false;
    if (before?.kind === 'sign' && before.value === ')') return false;
    const isBehindName = before?.kind === 'quoted' || before?.kind === 'word' && !KEY_WORDS.has(before.value.toLowerCase());
    if (isBehindName && before.value.toLowerCase() !== real) return false;
    if (isBehindName || name === real) isNamed = true;
  }
  return isNamed && isInPlace;
}

const isWord = (token: Token | undefined, word: string): boolean => token?.kind === 'word' && token.value.toLowerCase() === word;

const parts = new Map<string, Token[]>();                    // an app sends the same few texts again and again

function partsOf(text: string): Token[] {
  let tokens = parts.get(text);
  if (!tokens) {
    if (parts.size >= 200) parts.clear();
    parts.set(text, tokens = [...tokensOf(text)]);
  }
  return tokens;
}
