import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/** Packages of Python that the tool watches: the name that PyPI knows them by (PEP 503), and the shown name. */
export const PYTHON_WATCHED: ReadonlyMap<string, string> = new Map([['django', 'Django'], ['flask', 'Flask'], ['fastapi', 'FastAPI'], ['starlette', 'Starlette'],
  ['psycopg', 'psycopg'], ['psycopg-binary', 'psycopg'], ['psycopg2', 'psycopg2'], ['psycopg2-binary', 'psycopg2'], ['pymysql', 'PyMySQL'], ['mysqlclient', 'mysqlclient']]);
export const PYTHON_UNWATCHED: readonly string[] = ['asyncpg', 'aiosqlite', 'mysql-connector-python', 'pymongo', 'motor'];

const REQUIREMENTS = /^requirements.*\.txt$/i;
/** Lists of requirements in pyproject.toml, as `table.key`. */
const LISTS = /^(?:project\.dependencies|project\.optional-dependencies\.|dependency-groups\.)/;
/** Tables of Poetry, where each key is a package. */
const POETRY = /^tool\.poetry\.(?:group\.[^.]+\.)?(?:dev-)?dependencies$/;

const MOST_BYTES = 1_000_000, DEEPEST = 10;                     // of a file, and of files that take each other in
/** The first words of a command that starts Python. */
const OF_PYTHON = /^(?:(?:python(?:3(?:\.\d+)?)?|py|flask|uvicorn|gunicorn|hypercorn|daphne|granian|waitress-serve|django-admin|fastapi|uv|uvx|poetry|pipenv|pdm|hatch)(?:\.exe)?|.*\.py)$/i;

const isOfPython = (name: string): boolean => REQUIREMENTS.test(name) || name === 'pyproject.toml';

/** The nearest folder, from this one upwards, with a file that describes a project, and the names in it. */
function home(folder: string): { folder: string; names: string[] } | null {
  const names = readdirSync(folder);
  if (names.some((name) => isOfPython(name) || name === 'package.json')) return { folder, names };
  const above = path.dirname(folder);
  return above === folder ? null : home(above);
}

/** What kind of project a command is started in. Where the folder is one of both kinds, or of neither, the command says it. */
export function projectOf(folder: string, command: string): 'python' | 'node' {
  try {
    const names = home(folder)?.names ?? [];
    const python = names.some(isOfPython);
    if (python !== names.includes('package.json')) return python ? 'python' : 'node';
    return OF_PYTHON.test(command.split(/[\\/]/).pop()!) ? 'python' : 'node';
  } catch {
    return 'node';
  }
}

/** The packages that the requirements*.txt and pyproject.toml of the project ask for, as far as the tool knows them. */
export function pythonPackagesOf(folder: string): string[] {
  try {
    const project = home(folder), found: string[] = [], read = new Set<string>();
    for (const name of project?.names.filter(isOfPython) ?? []) {
      const file = path.join(project!.folder, name);
      if (name === 'pyproject.toml') inProject(textOf(file), found);
      else inRequirements(file, read, found);
    }
    const known = found.map((name) => name.toLowerCase().replace(/[-_.]+/g, '-')).filter((name) => PYTHON_WATCHED.has(name) || PYTHON_UNWATCHED.includes(name));
    return [...new Set(known)];
  } catch {
    return [];                                               // the app starts all the same
  }
}

/** `pip freeze > requirements.txt` of Windows PowerShell writes UTF-16. */
function textOf(file: string): string {
  try {
    const about = statSync(file);
    if (!about.isFile() || about.size > MOST_BYTES) return '';
    const bytes = readFileSync(file);
    return new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : 'utf-8').decode(bytes);
  } catch {
    return '';                                               // pip says what is wrong with it
  }
}

const nameIn = (requirement: string): string | undefined => /^\s*([A-Za-z0-9][\w.-]*)/.exec(requirement)?.[1];
function add(found: string[], name: string | undefined): void {
  if (name) found.push(name);
}

/** Also the files that it takes in with `-r`. */
function inRequirements(file: string, read: Set<string>, found: string[], depth = 0): void {
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    return;
  }
  if (read.has(real) || depth > DEEPEST) return;
  read.add(real);
  for (const line of textOf(file).split('\n')) {
    const other = /^\s*(?:-r\s*|--requirement[\s=]+)([^\s#]+)/.exec(line)?.[1];
    if (other) inRequirements(path.resolve(path.dirname(file), other), read, found, depth + 1);
    else add(found, nameIn(line));
  }
}

// A quote without a second one takes the rest of its line: searching for it again from every later place would take long.
const STRING = /"(?:\\.|[^"\\\n])*"?|'[^'\n]*'?/g;
/** Texts over several lines, other texts, and comments. */
const LEFT_OUT = new RegExp(`("""(?:\\\\[^]|"(?!"")|[^"\\\\])*(?:"""|$)|'''[^]*?(?:'''|$))|(${STRING.source})|#[^\\n]*`, 'g');
const unquoted = (key: string): string => key.trim().replace(/^(["'])(.*)\1$/, '$2');

/** Reads as much of TOML as the places for dependencies need: tables, keys and lists over several lines. */
function inProject(text: string, found: string[]): void {
  let table = '', key = '', open = 0;                        // open: brackets of a value that goes on
  for (const whole of text.replace(LEFT_OUT, (_, long?: string, string?: string) => (long ? '""' : string ?? '')).split('\n')) {
    const line = whole.trim();
    let value = line;
    if (!open) {
      const header = line.startsWith('[') && line.endsWith(']') && !line.includes('=') ? line.replace(/^\[+|\]+$/g, '') : null;
      const pair = /^("[^"]*"|'[^']*'|[\w.-]+)\s*=\s*(.*)$/.exec(line);
      if (header !== null) {
        table = header.split('.').map(unquoted).join('.');
        const dot = table.lastIndexOf('.');
        if (dot > 0 && POETRY.test(table.slice(0, dot))) found.push(table.slice(dot + 1));          // `[tool.poetry.dependencies.django]`
      }
      if (header !== null || !pair) continue;
      key = unquoted(pair[1]!);
      value = pair[2]!;
      if (POETRY.test(table)) found.push(key);
    }
    if (LISTS.test(`${table}.${key}`)) {
      for (const [string] of value.replace(/include-group["']?\s*=\s*(?:"[^"]*"|'[^']*')/g, '').matchAll(STRING)) add(found, nameIn(string.slice(1, -1)));
    }
    const brackets = value.replace(STRING, '');
    open = Math.max(0, open + (brackets.match(/[[{]/g)?.length ?? 0) - (brackets.match(/[\]}]/g)?.length ?? 0));
  }
}
