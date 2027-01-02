import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MOST_PLACES, type CodeHint, type CodePlace, type InCode } from '../shared/code.js';
import type { Site } from '../shared/protocol.js';
import { HIDDEN, oneLine } from '../shared/sentences.js';
import { originalAt, type RawMap } from '../shared/source-map.js';
import { isSecretPath, pathWith } from '../shared/value.js';
import { withoutForms } from './card.js';
import { literalsIn, Wanted, type Literal } from './literals.js';
import { plainText, tagsIn, type Braces, type Part, type Tag } from './markup.js';
import { attributesOf, chainsIn, declarationsOf, namesOf } from './names.js';

// Finds the line of a value that did not come from the database: in the project's own files, with what the page knows about the element.

const MOST_FILES = 4_000, MOST_BYTES = 500_000, MOST_MS = 2_500, AT_ONCE = 32;
const MOST_MAP_BYTES = 30_000_000;
const UNDECIDED = 8;                                         // so many places that are equally likely say nothing
const NEAR = 3;                                              // lines
const PAGE = /\.(?:html?|vue|svelte|astro|ejs|hbs|handlebars|njk|liquid|mustache)$/i, SCRIPT = /\.(?:[cm]?[jt]sx?|json)$/i;
// Read only where a process of Python has reported: a project of Node is searched as before.
const PYTHON_FILE = /\.(?:py|jinja|j2)$/i, TEMPLATE = /\.(?:jinja|j2)$/i;
/** Installed packages and caches. A virtual environment can have any name: it holds `pyvenv.cfg`. */
const NO_PYTHON_FOLDER = /^(?:site-packages|__pycache__)$/i;
const ONE_BRACE = /\.(?:svelte|astro|[cm]?[jt]sx?)$/i;
const NO_FOLDER = /^(?:\..*|node_modules|bower_components|dist|build|out|coverage|vendor|generated|__generated__)$/i;
const NO_FILE = /(?:^|[.-])(?:lock|min)\.|^(?:package|tsconfig[^/]*|components|vercel)\.json$|\.d\.[cm]?ts$|\.config\.[cm]?[jt]s$/i;
const TEST = /(?:^|\/)(?:tests?|__tests__|__mocks__|e2e|cypress|fixtures)\/|\.(?:test|spec|stories)\.[^/]+$|(?:^|\/)(?:test_[^/]*|[^/]*_test|tests|conftest)\.py$/i;
/**
 * Files of Python that put rows into a database. A value that stands there as well most likely came out of it, so they rank as tests do:
 * `seed.py` and its kin, `populate*.py` and `factories.py` (factory_boy) make rows up; `migrations/`, `alembic/versions/` and the `management/commands/`
 * of Django change what is stored; `scripts/` are run by hand. None of them draws a page. In `seeds/`, `factories/` and `scripts/` a file with the name of one
 * that draws pages is spared, as are `routes/seeds.py` and a product's `sunflower_seeds.py`.
 */
const FILLS = /(?:^|\/)(?:(?:seeds?|seeders|factories|scripts)\/(?:.*\/)?(?!(?:views|routes|models|app|main)\.py$)[^/]*|(?:migrations|alembic\/versions|management\/commands)\/(?:.*\/)?[^/]*|(?<!(?:^|\/)(?:routes|views)\/)seeds?(?:_[^/]*)?|[^/]*_seed|(?:db_)?seeder|init_db|load_data|sample_data|populate[^/]*|factories)\.py$/i;
/** Names that a number of the layout or of the machine has. */
const LAYOUT = /^(?:(?:min|max|line|font|border|stroke|z|tab|letter|grid|flex|data|aria|stagger)?-?(?:width|height|size|index|weight|radius|spacing|offset|gap|columns?|rows?|grow|shrink)|[xyrwh]|[cdr]?[xy][12]?|padding\w*|margin\w*|inset|top|left|right|bottom|opacity|scale|rotate|duration|delay|timeout|interval|ttl|port|status|code|viewBox|d|points|colspan|rowspan|maxlength|limit|priority|version)$/i;
const NOT_SHOWN = /^(?:class|className|style|id|key|ref|on\w+|width|height|src|href|type|name)$/;

type Searched = { text: string; locales: string[]; evidence?: { from: string }[] };
// shown: what the card shows of it, if that is not `text`; every place is the same in both. Made when a line of the file is shown, once.
interface Source { file: string; text: string; shown?: () => string }
/** An element of the code that can have put the text on the page. `hits`: where the value stands in its own text. `code`: what the page fills in. `fixed`: letters that both have. */
interface Fit extends Source { tag: Tag; hits: number[]; code: Part[]; fixed: number }
interface Known extends Source { place: CodePlace; element: Tag | null }
interface Candidate extends Source { literal: Literal; score: number }

const bracesOf = (file: string): Braces => (ONE_BRACE.test(file) ? 'one' : 'two');
const siteAt = ({ file, text }: Source, at: number): Site => ({ file, line: text.slice(0, at).split('\n').length });
const isSame = (one: Site, other: Site): boolean => one.file === other.file && one.line === other.line;
const wordsIn = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];

const GONE = '\u{e000}', FAR = 5_000;
const gone = (text: string): string => GONE.repeat(text.length);
/** A line of the code can hold a password beside the value: `{ price: 5, apiKey: '…' }`. It stays as long as it is, so that every place in it stays the same. */
const veiled = (code: string): string => withoutForms(code
  .replace(/(?<![\w$-])([\w$-]{1,80})(["']?\s*(?::|=>?)\s*\{?\s*)(?:(["'`])((?:\\.|(?!\3).)*)|(\d[\w.]*))/g, (all, name: string, between: string, quote = '', text = '', number = '') =>
    (isSecretPath(name) ? name + between + quote + gone(text + number) : all))
  .replace(/(?<=[?&])([\w.-]{1,80})=([^&\s"'`<>]+)/g, (all, name: string, value: string) => (isSecretPath(name) ? `${name}=${gone(value)}` : all))
  // `const [password, n] = ["…", 1499]`: nobody counts which name gets which value, so every text of that list goes.
  .replace(/(\[[^\][=\n"'`]{1,200}\](?:\s*:[^=\n]{1,200})?\s*=\s*\[)([^\]\n]{0,400})/g, (all, names: string, values: string) =>
    (names.split(/[^\w$]+/).some((name) => name && isSecretPath(name))
      ? names + values.replace(/(["'`])((?:\\.|(?!\1).)*)(\1?)/g, (_, quote: string, text: string, end: string) => quote + gone(text) + end) : all)), gone);
const unveiled = (code: string): string => code.replaceAll(new RegExp(`${GONE}+`, 'gu'), HIDDEN).trim();

/** This piece of the text, without the secrets in it, also if one of them begins before it. */
function pieceOf(text: string, from: number, to: number): string {
  const start = Math.max(text.lastIndexOf('\n', from - 1) + 1, from - FAR), next = text.indexOf('\n', to), end = Math.min(next < 0 ? text.length : next, to + FAR);
  return unveiled(veiled(text.slice(start, end)).slice(from - start, to - start));
}

/** The line around this place, or a piece of it where a line never ends. */
function lineAround(text: string, at: number, most = 160): string {
  const start = text.lastIndexOf('\n', at - 1) + 1, next = text.indexOf('\n', at), end = next < 0 ? text.length : next;
  if (text.slice(start, end).trim().length <= most) return pieceOf(text, start, end);
  return `…${pieceOf(text, Math.max(start, at - most / 2), Math.min(end, at + most / 2))}…`;
}

/** The project's own files. `all` false: there are too many of them, or they took too long. */
async function readProject(root: string, python: boolean): Promise<{ sources: Source[]; all: boolean }> {
  const files: string[] = [], until = Date.now() + MOST_MS;
  let all = true;
  for (let folders = ['']; folders.length;) {
    if (Date.now() > until || files.length > MOST_FILES) {
      all = false;
      break;
    }
    const now = folders.splice(0, AT_ONCE);
    const inside = await Promise.all(now.map((folder) => readdir(path.join(root, folder), { withFileTypes: true }).catch(() => [])));
    for (const [i, entries] of inside.entries()) {
      if (python && now[i] && entries.some(({ name }) => name === 'pyvenv.cfg')) continue;
      for (const entry of entries) {
        const file = now[i] ? `${now[i]}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!NO_FOLDER.test(entry.name) && !(python && NO_PYTHON_FOLDER.test(entry.name))) folders.push(file);
        } else if (entry.isFile() && (PAGE.test(entry.name) || SCRIPT.test(entry.name) || (python && PYTHON_FILE.test(entry.name))) && !NO_FILE.test(entry.name)) files.push(file);
      }
    }
  }
  if (files.length > MOST_FILES) files.length = MOST_FILES;
  const sources: Source[] = [];
  for (let i = 0; i < files.length; i += AT_ONCE) {
    if (Date.now() > until) {
      all = false;
      break;
    }
    sources.push(...(await Promise.all(files.slice(i, i + AT_ONCE).map((file) => readSource(root, file)))).filter((source) => source !== null));
  }
  return { sources, all };
}

/** Texts of Python with what stands before their quotes, comments, `//`, which there divides, and brackets. A quote without a second one takes the rest of its line. */
const IN_PYTHON = /("""(?:\\(?:\r\n|[^])|"(?!"")|[^"\\])*(?:"""|$)|'''(?:\\(?:\r\n|[^])|'(?!'')|[^'\\])*(?:'''|$)|"(?:\\(?:\r\n|[^])|[^"\\\n])*"?|'(?:\\(?:\r\n|[^])|[^'\\\n])*'?)|#[^\n]*|\/\/|[([{]|[)\]}]/g;
const AFTER_STATEMENT = /[ \t\f\r]*(?:#|\n|$)/y, NUMBER = /[ \t]*(\d[\w.]*)/y;
/** In a comment: `password=…`. In code: a name with a value behind it, as `password=` and `api_key: str =`, and a key in quotes, as `"password":` and `["SECRET_KEY"] =`. */
const IN_COMMENT = /(?<![\p{L}\p{N}_-])([\p{L}\p{N}_-]{1,80})(["']?\s*[:=]\s*["']?)([^\s"',;]+)/gu, NAMED_VALUE = /([\p{L}\p{N}_]{1,80})[ \t]*(:?=(?!=)|:)/gu;
const QUOTED_KEY = /(["'])([\p{L}\p{N}_.-]{1,80})\1[ \t]*(?:\][ \t]*=(?!=)|:)/gu;
/** A secret name in quotes as an argument of a call, as in `getenv('API_KEY', …)`, and a call that takes a secret first, as `set_password(…)`. */
const NAME_ARGUMENT = /(?<=[\p{L}\p{N}_]\([ \t\r\n]*[bBrRuU]?)(["'])([\p{L}\p{N}_.-]{1,80})\1[ \t\r\n]*(?=[,)])/gu;
const CALL = /(?<![\p{L}\p{N}_])([\p{L}\p{N}_]{1,80})\([ \t\r\n]*(?=[rRbBuUfF]{0,2}["']|\d[\w.]*[ \t\r\n]*[,)])/gu;
/** Calls that read or set a value: behind a secret name they take the secret itself. Of others, as `add_error('password', '…')`, only what a keyword as `default=` gets. */
const READS = /^(?:(?:get|set)(?:env|default|_env|_str|_secret|_cookie)?|putenv|add_header|pop|config|env|str|int|bytes|list|env_var)$/;
const CALL_NAME = /([\p{L}\p{N}_]+)\([ \t\r\n]*[bBrRuU]?$/u;
const KEYWORD = /(\w+)[ \t]*=[ \t]*[rRbBuUfF]{0,2}$/, VALUE_KEYWORD = /^(?:\w*default\w*|value|val|fallback\w*|initial)$/;
/** Behind the name in a call: a number as the next argument. One of one to three digits is a length or a count rather than a secret. */
const NUMBER_ARGUMENT = /[ \t\r\n]*,[ \t\r\n]*(?:(?:default|value|fallback)[ \t]*=[ \t]*)?(\d[\w.]{3,})/y;
/** Behind a call: `or` and, right there, the text or number that stands in for a missing value. */
const OR = /[ \t)]*\bor\b[ \t(]*(?:[rRbBuUfF]{0,2}(?=["'])|(?=\d{4}))/y;
/** A name whose last word is the secret one: not `key_derivation` or `hash_name`, and a `key` only of a kind that is a secret. */
function endsInSecret(name: string): boolean {
  const words = name.replaceAll('-', '_').replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase(), last = words.slice(words.lastIndexOf('_') + 1);
  return !EVERYDAY.test(words) && isSecretPath(words) && isSecretPath(last) && (!/^keys?$/.test(last) || SECRET_KEY_NAME.test(words));
}
/** A secret name that is given more by `+=`, compared, or set by `setattr`: the text or number right behind, of three letters or digits or more. */
const GIVEN = [
  /(?<![\p{L}\p{N}_-])([\p{L}\p{N}_-]{1,80})(?:["'](?:[ \t]*,[^()\n]{0,40})?[\])]|["']?\]?)[ \t]*(?:\+=|==|!=)[ \t]*(?:[rRbBuUfF]{0,2}(?=["'])|(?=\d{3}))/gu,
  /\bsetattr\([^()\n]{0,80},[ \t]*["']([\p{L}\p{N}_]{1,80})["'][ \t]*,[ \t]*(?:[rRbBuUfF]{0,2}(?=["'])|(?=\d{3}))/gu,
];
/** Several names before one `=`: `user, password = …`, `(password, n) = …`. */
const SEVERAL = /(?<![\p{L}\p{N}_.])((?:[\p{L}\p{N}_.]{1,80}[ \t]*,[ \t]*){1,20}[\p{L}\p{N}_.]{1,80})[ \t]*[)\]]?[ \t]*=(?!=)/gu;
/** The recommended way to compare with a secret: what stands there as text is one, whatever the other side is called. */
const COMPARES = /\bcompare_digest\(/g;
/** A key of one of these kinds is a secret; of others, as `cache_key` and `sort_key`, the word `key` says nothing. */
const SECRET_KEY_NAME = /(?:^|_)(?:api|secret|private|access|encryption|signing|master|license|ssh|client|auth|session|service|stripe|aws|jwt|hmac|rsa|aes|fernet|webhook|decryption)_?keys?$/;
const TAKES_A_SECRET = /^(?:set|check|make|generate|hash|verify|reset|change|update)(?:_|(?=[A-Z]))(.+)$/, WRAPS_A_SECRET = /^(?:Fernet|SecretStr|SecretBytes)$/;
/** How far the arguments of a call are read. */
const CALL_FAR = 2_000;
/** A list, a set or a tuple that holds nothing but texts: not the `tokens = {…: …}` of a lexer. */
const TEXTS = /[ \t]*[([{](?:\s|#[^\n]*\n)*(?:[bBrRuU]?(?:"[^"\\\n]*"|'[^'\\\n]*')(?:\s|#[^\n]*\n)*(?:,(?:\s|#[^\n]*\n)*|(?=[)\]}])))+[)\]}]/y;
/**
 * Places where something is filled in, as `%s` and `{user}`. A text holds no secret if it has no letter or digit outside of them, or if one of them stands at its
 * start and the next part of an address or of a key follows. They are taken out first: a pattern for a text of nothing but places can take for ever.
 */
const PLACES = /%(?:\(\w+\))?[-#+ .\d]*[a-z]|\$?\{[^{}]*\}|<[^<>]*>/g, PLACE_BEFORE_MORE = /^(?:%s|%\(\w+\)s|\$?\{[^{}]*\})(?=[&:/|?])/, LETTER = /[\p{L}\p{N}_]/u;
const isFilledIn = (text: string): boolean => !LETTER.test(text.replace(PLACES, ''));
/** Words that mostly name what is no secret where they stand alone: the `key` of a dictionary, a `cookie`. */
const EVERYDAY = /^(?:keys?|hash|sid|cookies?|signature|nonce)$/i;
/** A text of Python behind its letters, such as `rb`. */
const A_TEXT = String.raw`("""(?:\\[^]|(?!""")[^\\])*(?:"""|$)|'''(?:\\[^]|(?!''')[^\\])*(?:'''|$)|"(?:\\[^]|[^"\\\n])*"?|'(?:\\[^]|[^'\\\n])*'?)`;
const A_TEXT_HERE = new RegExp(A_TEXT, 'y');
/** A text, a comment, a line that goes on, a bracket, or where a value or its type can end. */
const IN_VALUE = new RegExp(String.raw`${A_TEXT}|#[^\n]*|\\\r?\n|[([{]|[)\]}]|[,;\n]|=`, 'g');

const BETWEEN_TAGS = /<\/?[A-Za-z][^<>]*>([^<>]*)(?=<[/A-Za-z])/g;

/** Of a text over several lines, as a mail or a query is, only what stands between two tags is searched: its sentences and numbers are no values of the code. */
function betweenTags(found: string): string {
  let text = '', done = 0;
  const blank = (to: number): string => found.slice(done, to).replace(/[^\n]/g, ' ');
  for (const { index, 0: all, 1: between } of found.matchAll(BETWEEN_TAGS)) {
    const from = index + all.length - between!.length - 1, to = index + all.length + 2;        // with the `>` before it and the `</` behind it
    text += blank(Math.max(done, from)) + found.slice(Math.max(done, from), to);
    done = to;
  }
  return text + blank(found.length);
}

/** Whether only white space stands before the text that begins here, and the letters of its kind, and the line before it does not go on. */
function startsLine(code: string, at: number): boolean {
  let i = at - 1;
  for (let letters = 0; letters < 2 && /[rRbBuUfF]/.test(code[i] ?? ''); letters++) i--;
  while (/[ \t\f\r\ufeff]/.test(code[i] ?? '')) i--;
  return i < 0 || (code[i] === '\n' && code[code[i - 1] === '\r' ? i - 2 : i - 1] !== '\\');
}

/**
 * The readers of code take `//` for a comment and do not know `#`. Comments, and texts that stand alone as a statement, as docstrings do, become spaces in what is
 * searched; in what the card shows they stay, without secrets. Every place stays where it was.
 */
function ofPython(code: string): { text: string; shown: () => string } {
  let depth = 0;
  const secrets: [number, number][] = [], blank = (part: string): string => part.replace(/[^\n]/g, ' ');
  const text = code.replace(IN_PYTHON, (found: string, string: string | undefined, at: number) => {
    if (string) {
      AFTER_STATEMENT.lastIndex = at + found.length;
      if (!depth && startsLine(code, at) && AFTER_STATEMENT.test(code)) return blank(found);
      // `'password: …'`. What is filled in later is no secret, and neither is what has one or two letters, as in `foreign_key_checks=0`.
      if (/[:=]/.test(found)) {
        for (const { index, 1: name, 2: between, 3: value } of found.matchAll(IN_COMMENT)) {
          // In an f-string a `{` begins code.
          const isCode = value![0] === '{' && value![1] !== '{' && /f[rRbB]?$/i.test(code.slice(Math.max(0, at - 2), at));
          if (value!.length > 2 && !isCode && !isFilledIn(value!) && !PLACE_BEFORE_MORE.test(value!) && !/^(?:True|False|None|lambda)\b/.test(value!) && isSecretPath(name!)) secrets.push([at + index + name!.length + between!.length, value!.length]);
        }
      }
      return found.includes('\n') ? betweenTags(found) : found;
    }
    if (found[0] === '#') {
      for (const { index, 1: name, 2: between, 3: value } of found.matchAll(IN_COMMENT)) {
        if (isSecretPath(name!)) secrets.push([at + index + name!.length + between!.length, value!.length]);
      }
      return blank(found);
    }
    if (found === '//') return '  ';
    depth = Math.max(0, depth + ('([{'.includes(found) ? 1 : -1));
    return found;
  });
  return { text, shown: secretly(code, secrets) };
}

/** Where the inside of this text stands, which ends at `end`. */
function insideOf(text: string, end: number): [number, number] {
  const marks = /^(?:"""|''')/.test(text) ? 3 : 1, isClosed = text.length >= 2 * marks && text.endsWith(text.slice(0, marks));
  return [end - text.length + marks, text.length - marks - (isClosed ? marks : 0)];
}

/**
 * Goes through what begins at `from`, over the brackets that it opens itself, to where it ends: a comma, a semicolon or the end of the line outside of them, or a bracket
 * that it has not opened, whose end is given for a call. `text` gets its texts, and whether they stand in brackets of it. With `isType` a `=` ends it too, and the place behind that one is given.
 * `isCall`: it begins among the arguments of a call, and neither a comma nor a new line ends it.
 */
function walk(code: string, from: number, isType: boolean, text: (inside: [number, number], open: number, start: number) => void, isCall = false, isList = false): number | null {
  let open = 0;
  IN_VALUE.lastIndex = from;
  for (let found = IN_VALUE.exec(code); found && found.index < from + (isCall ? CALL_FAR : FAR); found = IN_VALUE.exec(code)) {
    const [part, string] = found;
    if (string !== undefined) text(insideOf(string, IN_VALUE.lastIndex), open, found.index);
    else if ('([{'.includes(part)) open++;
    else if (')]}'.includes(part)) {
      if (--open < 0) return isCall ? IN_VALUE.lastIndex : null;
    } else if (open) continue;
    else if (part === '=') {
      if (isType) return IN_VALUE.lastIndex;
    } else if (part === ';' || (!isCall && (part === '\n' || (part === ',' && !isList)))) break;
  }
  return null;
}

/** The values of secret names, in code of Python or of a template: every text up to where the value ends, or else the number right there. */
function secretValues(code: string, secrets: [number, number][]): void {
  const hide = (from: number): void => {
    const before = secrets.length;
    walk(code, from, false, (inside) => secrets.push(inside));
    NUMBER.lastIndex = from;
    const number = secrets.length === before && NUMBER.exec(code);
    if (number) secrets.push([NUMBER.lastIndex - number[1]!.length, number[1]!.length]);
  };
  /** The text or the number that begins here, and nothing of what follows it. */
  const rightHere = (from: number, least = 0): void => {
    NUMBER.lastIndex = A_TEXT_HERE.lastIndex = from;
    const text = A_TEXT_HERE.exec(code), number = !text && NUMBER.exec(code);
    const [at, length] = text ? insideOf(text[1]!, A_TEXT_HERE.lastIndex) : number ? [NUMBER.lastIndex - number[1]!.length, number[1]!.length] : [from, 0];
    if (length >= least && (!least || !isFilledIn(code.slice(at, at + length)))) secrets.push([at, length]);
  };
  // `AUTH = ('admin', …)` and `TOKENS = [...]`: only a list or a tuple of these names holds secrets, and only their texts.
  const isList = (name: string): boolean => /(?:^|_)auth$/i.test(name) || isSecretPath(pathWith(name, 'x'));
  const opensTexts = (from: number): boolean => { TEXTS.lastIndex = from; return TEXTS.test(code); };
  const list = (from: number | null): void => {
    if (from !== null && opensTexts(from)) walk(code, from, false, (inside) => secrets.push(inside));
  };
  for (const { index, 0: head, 1: name, 2: sign } of code.matchAll(NAMED_VALUE)) {
    const secret = isSecretPath(name!);
    // Behind `:`, a name that is no secret is only looked at where a statement or an argument begins, not in `if tokens: …`.
    if (!secret && ((sign !== ':' ? !opensTexts(index + head.length) : !/(?:^|[\n;(,])[ \t]*$/.test(code.slice(Math.max(0, index - 80), index))) || !isList(name!))) continue;
    // Behind `:` stands a type, and the value behind its `=`, which can have others in its brackets.
    const from = sign === ':' ? walk(code, index + head.length, true, () => {}) : index + head.length;
    if (!secret) list(from);
    else if (from !== null) hide(from);
  }
  for (const { index, 0: all, 2: name } of code.matchAll(QUOTED_KEY)) {
    if (isSecretPath(name!)) hide(index + all.length);
    else if (isList(name!)) list(index + all.length);
  }
  // Where the walks have been: a call in there is not walked again, or a line of nested calls takes seconds.
  let all = 0, keywords = 0;
  const covered = (from: number, end: number | null): number => end ?? from + CALL_FAR / 2;
  for (const { index, 0: found, 2: name } of code.matchAll(NAME_ARGUMENT)) {
    if (EVERYDAY.test(name!) || !isSecretPath(name!)) continue;
    const from = index + found.length, call = CALL_NAME.exec(code.slice(Math.max(0, index - 120), index))?.[1] ?? '', reads = READS.test(call);
    NUMBER_ARGUMENT.lastIndex = from;
    const number = reads && NUMBER_ARGUMENT.exec(code);
    if (number) secrets.push([NUMBER_ARGUMENT.lastIndex - number[1]!.length, number[1]!.length]);
    if (index < (reads ? all : keywords)) continue;
    const end = walk(code, from, false, (inside, _, start) => {
      // Not what another keyword gets, as the `help=` of `add_argument('--password', help='…')`: that one has its own name.
      const keyword = KEYWORD.exec(code.slice(Math.max(0, start - 40), start))?.[1];
      if (keyword ? VALUE_KEYWORD.test(keyword) : reads) secrets.push(inside);
    }, true);
    keywords = covered(from, end);
    if (!reads) continue;
    all = keywords;
    OR.lastIndex = end ?? code.length;
    if (OR.test(code)) rightHere(OR.lastIndex);
  }
  for (const { index, 0: all, 1: names } of code.matchAll(SEVERAL)) {
    // Only where a statement begins: `f(a, password=pw, title="…")` and a parameter list give no list of values.
    const before = code.slice(Math.max(0, index - 200), index);
    if (!/(?:^|[;\n]|\{%-?)[ \t]*(?:set[ \t]+)?[(\[]?[ \t]*$/.test(before) || /[,(\[{\\][ \t]*\r?\n[ \t]*$/.test(before)) continue;
    if (names!.split(',').map((name) => name.trim().split('.').at(-1)!).some((name) => !EVERYDAY.test(name) && isSecretPath(name))) {
      walk(code, index + all.length, false, (inside) => secrets.push(inside), false, true);
    }
  }
  for (const { index, 0: all } of code.matchAll(COMPARES)) {
    // The texts that are arguments themselves: not the name of a header in `.get("X-Token", "")`.
    walk(code, index + all.length, false, (inside, open) => { if (!open) secrets.push(inside); }, true);
  }
  for (const pattern of GIVEN) {
    // A bare `token` that is compared is mostly the word that a parser has read.
    for (const { index, 0: all, 1: name } of code.matchAll(pattern)) if ((name !== 'token' || pattern !== GIVEN[0]) && endsInSecret(name!)) rightHere(index + all.length, 3);
  }
  for (const { index, 0: found, 1: name } of code.matchAll(CALL)) {
    if (!WRAPS_A_SECRET.test(name!)) {
      // `set_password` and `generate_password_hash`, not `set_password_error`: the secret word ends the name.
      const rest = TAKES_A_SECRET.exec(name!)?.[1]!.replace(/_?[hH]ash$/, '');
      // Both the whole of it and its last word have to be secret: `cache_key` is not, `password_error` does not end in one.
      if (!rest || !endsInSecret(rest)) continue;
    }
    const from = index + found.length;
    NUMBER.lastIndex = from;
    const number = NUMBER.exec(code);
    if (number && number[1]!.length > 3) secrets.push([NUMBER.lastIndex - number[1]!.length, number[1]!.length]);   // not `generate_password(12)`
    // The texts that are arguments by themselves: not those of a keyword, which has its own name, nor what stands in brackets.
    walk(code, from, false, ([at, length], open, start) => {
      // Nor a text of nothing but places to fill in, as `f"{user}:{salt}"`.
      if (!open && !KEYWORD.test(code.slice(Math.max(0, start - 40), start)) && !isFilledIn(code.slice(at, at + length))) secrets.push([at, length]);
    }, true);
  }
}

/** The code with these stretches hidden. Lines stay lines. */
function veil(code: string, secrets: [number, number][]): string {
  // In one pass: a file can have thousands of them.
  let shown = '', done = 0;
  for (const [at, length] of secrets.sort((a, b) => a[0] - b[0])) {
    const from = Math.max(at, done), to = at + length;
    if (to <= from) continue;
    shown += code.slice(done, from) + code.slice(from, to).replace(/[^\r\n]/g, GONE);
    done = to;
  }
  return shown + code.slice(done);
}

/** The code with its secrets hidden, and also the stretches in `found`. Looking for them takes about 60 ms a megabyte, so a file pays only when a line of it is shown. */
function secretly(code: string, found: [number, number][] = []): () => string {
  let made: string | undefined;
  return () => {
    if (made === undefined) {
      secretValues(code, found);
      made = veil(code, found);
    }
    return made;
  };
}

const displayed = ({ text, shown }: Source): string => (shown ? shown() : text);

async function readSource(root: string, file: string): Promise<Source | null> {
  try {
    const place = path.join(root, file);
    if ((await stat(place)).size > MOST_BYTES) return null;
    const text = await readFile(place, 'utf8');
    if (/\.py$/i.test(file)) return { file, ...ofPython(text) };
    if (!TEMPLATE.test(file)) return { file, text };
    return { file, text, shown: secretly(text) };            // a template of Jinja writes values as Python does
  } catch {
    return null;
  }
}

/** The path of this file below the root, if it is in there, also behind a link. */
async function inside(root: string, file: string): Promise<string | null> {
  try {
    const [folder, target] = await Promise.all([realpath(root), realpath(file)]), below = path.relative(folder, target);
    return below && !below.startsWith('..') && !path.isAbsolute(below) ? below.replaceAll('\\', '/') : null;
  } catch {
    return null;
  }
}

/** A server component of Next.js only knows its place in the file that was built. The map lies beside that one. */
async function unbuilt(root: string, place: CodePlace): Promise<CodePlace | null> {
  if (!place.line || !place.column || !/\/\.next\/.*\.js$/.test(place.file)) return place;
  try {
    const built = fileURLToPath(place.file), map = `${built}.map`;
    if (!await inside(root, built) || !await inside(root, map) || (await stat(map)).size > MOST_MAP_BYTES) return null;
    const found = originalAt(JSON.parse(await readFile(map, 'utf8')) as RawMap, place.line, place.column);
    return found && { ...place, file: found.source, line: found.line, column: found.column };
  } catch {
    return null;
  }
}

/** React names a file of the server `about://React/Server/<address>?<number>`. The address is one of a file, or a path of Windows in escapes. */
function serverFile(file: string): string {
  const [, address] = /^about:\/\/React\/[^/]*\/(.*?)(?:\?\d+)?$/s.exec(file) ?? [];
  if (!address) return file;
  try {
    const plain = decodeURIComponent(address);
    return /^[a-z]:[\\/]/i.test(plain) ? pathToFileURL(plain).href : address;
  } catch {
    return address;
  }
}

/** What a framework, a bundler or a server calls a file, as a full path or one below the root. */
function plainPath(file: string): string {
  try {
    if (file.startsWith('file:')) return fileURLToPath(file);
  } catch {
    return '';
  }
  return file.replace(/^turbopack:\/\/\/\[project\]\//, '').replace(/^webpack(?:-internal)?:\/\/[^/]*\/(?:\([^)]*\)\/)?/, '').replace(/^https?:\/\/[^/]+/, '')
    .replace(/[?#].*$/, '').replace(/^\/@fs\/(?=\w:)/, '').replace(/^\/@fs(?=\/)/, '').replace(/^(?:\.?\/)+(?!\w:)/, (start) => (start === '/' ? start : ''));
}

/** The file of the project that a browser or a framework calls so. Null: there is none, or it is the code of a library. */
export async function projectFile(root: string, name: string): Promise<string | null> {
  const file = plainPath(name), below = file && await inside(root, path.resolve(root, path.isAbsolute(file) && !file.startsWith('/') ? file : file.replace(/^\//, './')))
    || file && path.isAbsolute(file) && await inside(root, file);
  return below && !isOfLibrary(below) ? below : null;
}
const isOfLibrary = (file: string): boolean => !(PAGE.test(file) || SCRIPT.test(file)) || /(?:^|\/)node_modules\//.test(file);

class Search {
  private readonly wanted: Wanted;
  private readonly whole: string;
  private readonly near: string[];
  private readonly isAnswered: boolean;                      // the page got this value as JSON
  private sources: Source[] = [];
  private all = true;

  constructor(private readonly root: string, private readonly hint: CodeHint, shown: Searched, label: string | null, private readonly page: string,
    private readonly python: boolean) {
    this.wanted = new Wanted(shown.text, hint.text, shown.locales);
    this.whole = plainText(hint.text);
    this.near = wordsIn(label ?? '');
    this.isAnswered = shown.evidence?.some(({ from }) => from === 'json') ?? false;
  }

  async run(): Promise<InCode | null> {
    const [{ sources, all }, places] = await Promise.all([readProject(this.root, this.python), Promise.all(this.hint.places.map((place) => unbuilt(this.root, { ...place, file: serverFile(place.file) })))]);
    this.sources = sources;
    this.all = all;
    const chain: Known[] = [];
    for (const place of places) {
      const known = place && await this.known(place);
      if (known) chain.push(known);
    }
    return this.plainly(this.follow(chain) ?? this.byItself());
  }

  /** A dictionary of Python that is called `KEYS` does not make a secret of each number in it: the card would leave out where `KEYS.shop.price` comes from. The name stays. */
  private plainly(found: InCode | null): InCode | null {
    if (!this.python || !found?.name || !found.isNumber || !isSecretPath(found.name)) return found;
    const name = found.name.split('.').filter((part) => !/^keys$/i.test(part)).join('.');
    return isSecretPath(name) ? found : { ...found, plain: name };
  }

  // ---- What the framework told

  private async known(place: CodePlace): Promise<Known | null> {
    const below = await projectFile(this.root, place.file) ?? this.endsWith(plainPath(place.file));
    if (!below || isOfLibrary(below)) return null;
    const source = this.sources.find((one) => one.file === below) ?? await readSource(this.root, below);
    return source && { ...source, place, element: this.elementAt(source, place) };
  }

  /** The only file whose path ends like this. */
  private endsWith(file: string): string | null {
    const end = file.replaceAll('\\', '/').replace(/^[./]+/, ''), found = end ? this.sources.filter((source) => source.file === end || source.file.endsWith(`/${end}`)) : [];
    return found.length === 1 ? found[0]!.file : null;
  }

  private elementAt({ file, text }: Source, { line, column = 1 }: CodePlace): Tag | null {
    if (!line) return null;
    let start = 0;
    for (let i = 1; i < line; i++) start = text.indexOf('\n', start) + 1 || text.length;
    const end = text.indexOf('\n', start), code = text.slice(start, end < 0 ? undefined : end);
    const begins = [...code.matchAll(/<(?=[A-Za-z>])/g)].map(({ index }) => index).sort((a, b) => Math.abs(a - column + 1) - Math.abs(b - column + 1));
    return begins.length ? tagsIn(text, bracesOf(file), start + begins[0]!, text.length, true)[0] ?? null : null;
  }

  /** From the element outwards: what stands in it, or what the component got that shows it. */
  private follow(chain: Known[]): InCode | null {
    let names = new Set<string>(), asked = true, shownAt: Site | null = null, givenBy: Site | null = null, written: string | null = null, name: string | null = null;
    for (const [i, known] of chain.entries()) {
      const { file, text } = known;
      const element = known.element ?? (i === 0 ? null : this.elementNamed(known, names));
      if (i === 0 && !element) {
        const found = this.inSources([known]);
        if (found && 'how' in found) return found;
        if (!found) break;
        shownAt = siteAt(found, found.code[0]!.at);
        written = this.codeOf(found);
        const next = this.readCode(found, found.code, shownAt);
        if ('how' in next) return next;
        ({ names, name } = next);
        asked = names.has('children');
        continue;
      }
      if (!element) break;
      const here = siteAt(known, element.at);
      if (asked) {
        const fit = this.fitOf(known, element);
        if (fit?.hits.length) return this.hand(fit, shownAt);
        if (fit?.code.length) {
          const at = siteAt(known, fit.code[0]!.at);
          const next = this.readCode(known, fit.code, shownAt ?? at);
          if ('how' in next) return next;
          if (shownAt) givenBy = at;
          else shownAt = at;
          written = this.codeOf(fit);
          ({ names, name } = next);
          asked = names.has('children');
          continue;
        }
        if (i > 0 && shownAt) break;
      }
      // An element of a library, or a component that got the value by its attributes.
      const attributes = attributesOf(text, element, bracesOf(file)), given = asked ? attributes.filter((one) => !NOT_SHOWN.test(one.name)) : attributes.filter((one) => one.isSpread || names.has(one.name));
      const exact = given.map((one) => ({ one, literal: this.literalOf(known, one) })).filter(({ literal }) => literal);
      if (exact.length) return this.constant(known, exact[0]!.literal!, exact.length === 1 || !asked, shownAt, null);
      const code = given.filter((one) => one.isCode && !one.isSpread);
      if (!given.length || (asked && code.length !== 1)) {
        if (!shownAt && asked) shownAt = here;
        break;
      }
      if (code.length) {
        const next = this.readCode(known, code.map(({ at, end }) => ({ isCode: true, at, end })), shownAt ?? here);
        if ('how' in next) return next;
        if (next.names.size) ({ names, name } = next);
      }
      if (shownAt) givenBy = here;
      else shownAt = here;
      written = lineAround(displayed(known), (code[0] ?? given[0]!).at);
      asked = false;
    }
    return shownAt && this.byName(chain, names, { shownAt, givenBy, name, written });
  }

  /** The only element of a component in a file, where nobody knows its line. */
  private elementNamed({ file, text, place }: Known, names: Set<string>): Tag | null {
    const plain = (tag: string): string => tag.replace(/-/g, '').toLowerCase();
    const found = place.tag ? tagsIn(text, bracesOf(file)).filter(({ tag }) => plain(tag) === plain(place.tag!)) : [];
    if (found.length < 2) return found[0] ?? null;
    const given = found.map((tag) => attributesOf(text, tag, bracesOf(file)).filter(({ name }) => names.has(name)));
    const same = found.filter((_, i) => given[i]!.some((one) => this.literalOf({ file, text }, one)));
    return same.length === 1 && given.every((ones) => ones.every((one) => !one.isCode || !chainsIn(text.slice(one.at, one.end)).length)) ? same[0]! : null;
  }

  // ---- An element and its text

  /** Whether this element of the code can have this text on the page, and what stands in the code of it. */
  private fitOf({ file, text }: Source, tag: Tag): Fit | null {
    const fits = tag.runs.flatMap((run): Fit[] => {
      const parts = run.map((part) => ({ part, words: part.isCode ? '' : plainText(text.slice(part.at, part.end)) }))
        .filter(({ part, words }) => (part.isCode ? !/^\{\s*(?:(["'`])\s*\1|\/\*[^]*\*\/)\s*\}$/.test(text.slice(part.at, part.end)) : words));
      if (!parts.length) return [];
      const code = parts.flatMap(({ part }) => (part.isCode ? [part] : [])), words = parts.map((one) => one.words);
      if (!code.length && words.join(' ') !== this.whole) return [];
      let at = 0;
      for (const [i, word] of words.entries()) {
        if (!word) continue;
        const isLast = i === words.length - 1, found = isLast && this.whole.endsWith(word) ? this.whole.length - word.length : this.whole.indexOf(word, at);
        if (found < at || (i === 0 && found > 0) || (isLast && found + word.length !== this.whole.length)) return [];
        at = found + word.length;
      }
      const hits = parts.flatMap(({ part }) => (part.isCode ? [] : this.wanted.placesIn(text.slice(part.at, part.end)).map((place) => part.at + place.at)));
      const isFilledIn = code.length > 0 && hits.length < this.wanted.placesIn(this.whole).length;
      return [{ file, text, tag, code, hits: isFilledIn ? [] : hits, fixed: words.join('').length }];
    });
    return fits.sort((a, b) => b.fixed - a.fixed)[0] ?? null;
  }

  /** 0: this is another element. Otherwise how much of it is the same. */
  private likeness({ file, text }: Source, element: Tag): number {
    if (element.tag.toLowerCase() !== this.hint.tag) return 0;
    const attributes = attributesOf(text, element, bracesOf(file));
    const written = (names: string[]): string | null => {
      const found = attributes.find(({ name }) => names.includes(name));
      return found && !found.isCode ? text.slice(found.at, found.end) : null;
    };
    const id = written(['id']), classes = (written(['class', 'className']) ?? '').split(/\s+/).filter((one) => one && !/[{<]/.test(one));
    if ((id && !/[{<]/.test(id) && id !== this.hint.id) || !classes.every((one) => this.hint.classes.includes(one))) return 0;
    return 1 + classes.length + (id && id === this.hint.id ? 5 : 0);
  }

  /** The one element in these files that is the clicked one. Null: there is none, or nobody can tell. */
  private inSources(sources: Source[]): InCode | Fit | null {
    const fits = sources.flatMap((source) => {
      if (!(PAGE.test(source.file) || TEMPLATE.test(source.file) || /\.[jt]sx$|\.[cm]?js$/i.test(source.file)) || TEST.test(source.file)) return [];
      return tagsIn(source.text, bracesOf(source.file)).flatMap((tag) => {
        const likeness = this.likeness(source, tag), fit = likeness ? this.fitOf(source, tag) : null;
        return fit ? [{ fit, likeness }] : [];
      });
    });
    const best = <T extends { likeness: number }>(all: T[]): T[] => all.filter(({ likeness }) => likeness === Math.max(...all.map((one) => one.likeness)));
    const hand = this.ofThisPage(best(fits.filter(({ fit }) => fit.hits.length)).map(({ fit }) => fit));
    if (hand.length === 1) return this.hand(hand[0]!, null);
    if (hand.length > 1) {
      const isCounted = hand.length === this.hint.of && hand.every(({ file }) => file === hand[0]!.file);
      return this.hand(hand[isCounted ? this.hint.nth : 0]!, null, isCounted);
    }
    // `<b>{total}</b>` can be any text: only a class, an id or words around it say that it is this one.
    const filled = this.ofThisPage(best(fits.filter(({ fit, likeness }) => fit.code.length && (likeness > 1 || fit.fixed > 2 || sources.length === 1) && !this.isOfAnotherPage(fit))).map(({ fit }) => fit));
    return filled.length === 1 ? filled[0]! : null;
  }

  private isNamedAsPage({ file }: Source): boolean {
    const page = this.page.replace(/[?#].*$/, '').replace(/\/$/, '').replace(/\.html?$/, ''), names = page ? [page, `${page}/index`] : ['/index'];
    return names.some((name) => `/${file}`.replace(/\.[^./]+$/, '').endsWith(name));
  }

  /** A template that the server fills cannot have put a value on the page that came to it as JSON: unless it has the name of the page, nothing ties it to this one. */
  private isOfAnotherPage(fit: Fit): boolean {
    return this.python && this.isAnswered && (TEMPLATE.test(fit.file) || /(?:^|\/)templates\/.*\.html?$/i.test(fit.file)) && !this.isNamedAsPage(fit);
  }

  /** Those in the file that has the name of the page, if one of them is. */
  private ofThisPage(fits: Fit[]): Fit[] {
    const own = fits.filter((fit) => this.isNamedAsPage(fit));
    const nearest = Math.min(...own.map(({ file }) => file.split('/').length));
    return own.length ? own.filter(({ file }) => file.split('/').length === nearest) : fits;
  }

  private hand(fit: Fit, shownAt: Site | null, exact = true): InCode {
    const at = fit.hits[0]!, site = siteAt(fit, at), close = fit.text.indexOf('>', fit.text.indexOf('</', at)) + 1, element = displayed(fit).slice(fit.tag.at, close);
    const written = close > at && element.length <= 160 && !element.includes('\n') ? pieceOf(displayed(fit), fit.tag.at, close) : lineAround(displayed(fit), at);
    return this.result({ how: 'hand', exact, site, shownAt: shownAt && !isSame(shownAt, site) ? shownAt : null, written });
  }

  private codeOf(fit: Fit): string {
    return fit.code.map(({ at, end }) => pieceOf(displayed(fit), at, end)).join(' ');
  }

  // ---- Code

  private literalOf({ text }: Source, { name, at, end, isCode }: { name: string; at: number; end: number; isCode: boolean }): Literal | null {
    if (!isCode) return this.wanted.is(text.slice(at, end)) ? { kind: 'string', at, end, value: text.slice(at, end), key: name, whole: true } : null;
    const [literal, more] = literalsIn(text, this.wanted, false, at, end);
    return literal && !more && this.isAlone(text.slice(at, literal.at) + text.slice(literal.end, end)) ? literal : null;
  }

  /** Whether the rest of this code only gives the value another form. */
  private isAlone(rest: string): boolean {
    return !chainsIn(rest).length && !/[+*/%]|\s-\s/.test(rest.replace(/(["'`]).*?\1/g, ''));
  }

  /** The value in this code or in the variables that it reads, or else the names of what it reads. */
  private readCode(source: Source, code: Part[], shownAt: Site): InCode | { names: Set<string>; name: string | null } {
    const { text } = source;
    let chains: string[] = [];
    for (const { at, end } of code) {
      const literal = this.literalOf(source, { name: '', at, end, isCode: true });
      if (literal) return this.constant(source, literal, true, shownAt, null);
      chains.push(...chainsIn(text.slice(at, end)));
    }
    const names = namesOf(chains);
    let direct = chains.length === 1, name = direct ? chains[0]! : null;      // the last one that alone makes the value
    for (let round = 0; round < 4 && chains.length; round++) {
      const next: string[] = [];
      for (const chain of chains) {
        const declared = chain.includes('.') ? [] : declarationsOf(text, chain);
        for (const { at, end, isState } of declared) {
          const literal = this.literalOf(source, { name: chain, at, end, isCode: true });
          if (literal) return this.constant(source, literal, direct && declared.length === 1 && !isState, shownAt, null);
          next.push(...chainsIn(text.slice(at, end)));
        }
      }
      direct &&= next.length === 1;
      if (direct) name = next[0]!;
      for (const one of namesOf(next)) names.add(one);
      chains = next;
    }
    return { names, name };
  }

  // ---- The value itself, wherever it stands

  private score({ file, text, literal }: Omit<Candidate, 'score'>, names: Set<string>, files: Set<string>): number {
    const { key, kind, at } = literal, lines = text.split('\n'), line = siteAt({ file, text }, at).line;
    const around = wordsIn(lines.slice(Math.max(0, line - 1 - NEAR), line + NEAR).join(' ').slice(0, 2_000));
    return (key && names.has(key) ? 4 : key && LAYOUT.test(key) ? -4 : 0) + (this.near.length && this.near.every((word) => around.includes(word)) ? 2 : 0)
      + (files.has(file) ? 1 : 0) + (TEST.test(file) || FILLS.test(file) ? -5 : 0) + (kind === 'text' && literal.whole ? 2 : 0);
  }

  /** Every place in the project that has the value, the likeliest first. */
  private candidates(names = new Set<string>(), files = new Set<string>(), least?: number): Candidate[] {
    // 5 and 20 stand everywhere, and 100 nearly so.
    const digits = this.wanted.shown.replace(/\D/g, '').length, needed = !this.wanted.isNumber ? 0 : digits <= 2 ? 2 : this.wanted.digits.length === 1 ? 1 : 0;
    return this.sources.filter(({ text }) => this.wanted.mayBeIn(text))
      .flatMap((source) => literalsIn(source.text, this.wanted, /\.py$/i.test(source.file) ? 'tags' : !/\.json$/i.test(source.file)).map((literal) => ({ ...source, literal, score: this.score({ ...source, literal }, names, files) })))
      .filter(({ score }) => score >= (least ?? needed)).sort((a, b) => b.score - a.score);
  }

  private constant(source: Source, literal: Literal, exact: boolean, shownAt: Site | null, givenBy: Site | null, others?: Candidate[]): InCode {
    const site = siteAt(source, literal.at), raw = source.text.slice(literal.at, literal.end), form = literal.kind === 'number' ? raw : String(literal.value);
    return this.result({ how: 'constant', exact, site, shownAt: shownAt && !isSame(shownAt, site) ? shownAt : null, givenBy, written: lineAround(displayed(source), literal.at),
      form: plainText(form) === plainText(this.wanted.shown) ? null : oneLine(form, 60) }, others);
  }

  /** The place that shows the value is known, and what the code calls it there. */
  private byName(chain: Known[], names: Set<string>, seen: { shownAt: Site; givenBy: Site | null; name: string | null; written: string | null }): InCode {
    // A text between two tags would have been found already.
    const all = this.candidates(names, new Set(chain.map(({ file }) => file))), possible = all.filter(({ literal }) => literal.kind !== 'text');
    const best = possible.filter(({ score }) => score === possible[0]!.score);
    if (best.length && best.length <= UNDECIDED) return { ...this.constant(best[0]!, best[0]!.literal, false, seen.shownAt, null, possible), givenBy: seen.givenBy };
    return { ...this.result({ how: 'computed', exact: false, site: null, ...seen }, []), // "Not in the code" only if it stands nowhere, also not where it does not count: a seed, a test.
    count: this.all ? this.candidates(names, new Set(), -Infinity).length : null };
  }

  /** Without help from a framework: a page as it is written, a template, or an app that was built. */
  private byItself(): InCode | null {
    const found = this.inSources(this.sources);
    if (found && 'how' in found) return found;
    if (found) {
      const shownAt = siteAt(found, found.code[0]!.at), next = this.readCode(found, found.code, shownAt);
      return 'how' in next ? next : this.byName([{ ...found, place: { file: found.file, tag: null }, element: found.tag }], next.names, { shownAt, givenBy: null, name: next.name, written: this.codeOf(found) });
    }
    const script = this.fillsById();
    if (script) return script;
    const all = this.candidates(), best = all.filter(({ score }) => score === all[0]!.score);
    if (!best.length || best.length > UNDECIDED) return null;
    const { literal } = best[0]!;
    return literal.kind === 'text' ? this.result({ how: 'hand', exact: false, site: siteAt(best[0]!, literal.at), written: lineAround(displayed(best[0]!), literal.at) }, all) : this.constant(best[0]!, literal, false, null, null, all);
  }

  /** The line of a script that finds the element by its id and writes the text: `document.getElementById('total').textContent = …` */
  private fillsById(): InCode | null {
    const { id } = this.hint;
    if (!/^[\w-]+$/.test(id)) return null;
    const WRITES = /\.(?:textContent|innerText|innerHTML)\s*=(?!=)\s*|\.(?:text|html)\(\s*(?!\))/g;
    const found = this.sources.filter(({ file, text }) => !TEST.test(file) && !/\.json$/i.test(file) && text.includes(id)).flatMap((source) => {
      const { text } = source;
      return [...text.matchAll(new RegExp(`(?:getElementById\\(\\s*|querySelector\\(\\s*|\\$\\(\\s*)(["'\`])#?${id}\\1\\s*\\)`, 'g'))].flatMap(({ index, 0: all }) => {
        const behind = index + all.length, name = /(?:const|let|var)\s+([\w$]+)\s*=\s*[\w$.]*$/.exec(text.slice(Math.max(0, index - 80), index))?.[1];
        return [...text.matchAll(WRITES)].filter((write) => write.index === behind || (name && new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$&')}$`).test(text.slice(Math.max(0, write.index - 60), write.index))))
          .map((write) => ({ ...source, at: write.index + write[0].length }));
      });
    });
    if (found.length !== 1) return null;
    const [source] = found as [Source & { at: number }], shownAt = siteAt(source, source.at), end = source.text.slice(source.at).search(/;|\n|$/) + source.at;
    const next = this.readCode(source, [{ isCode: true, at: source.at, end }], shownAt);
    return 'how' in next ? next : this.byName([{ ...source, place: { file: source.file, tag: null }, element: null }], next.names, { shownAt, givenBy: null, name: next.name, written: lineAround(displayed(source), source.at) });
  }

  private result(found: Pick<InCode, 'how' | 'exact' | 'site' | 'written'> & Partial<InCode>, candidates = this.candidates()): InCode {
    const sites: Site[] = [];
    for (const one of candidates) {
      const site = siteAt(one, one.literal.at);
      if (![found.site, found.shownAt, ...sites].some((other) => other && isSame(other, site))) sites.push(site);
    }
    return { isNumber: this.wanted.isNumber, form: null, shownAt: null, givenBy: null, name: null, others: sites.slice(0, MOST_PLACES), more: Math.max(0, sites.length - MOST_PLACES), count: null, ...found };
  }
}

const RANK = { computed: 1, constant: 2, hand: 2 };

/** Null: nothing in the code of these projects says anything about the text. */
export async function findInCode(hint: CodeHint, shown: Searched, label: string | null, page: string, roots: string[],
  isPython: (root: string) => boolean = () => false): Promise<InCode | null> {
  const found = (await Promise.all(roots.map((root) => new Search(root, hint, shown, label, page, isPython(root)).run()))).filter((one) => one !== null);
  return found.sort((a, b) => Number(b.exact) - Number(a.exact) || RANK[b.how] - RANK[a.how])[0] ?? null;
}
