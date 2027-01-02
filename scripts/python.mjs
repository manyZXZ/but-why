// Virtual environments for the tests and the example apps in Python. They lie beside the npm packages of scripts/fixture.mjs.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { cache, locked } from './fixture.mjs';

/** Starlette and Werkzeug are named because the tool works on them. Everything else that these need is what pip finds. */
export const sets = {
  none: {},
  flask: { flask: '3.1.3', werkzeug: '3.1.9' },
  fastapi: { fastapi: '0.170.9', starlette: '1.11.2', uvicorn: '0.58.0' },
  django: { django: '6.1.4', uvicorn: '0.58.0' },            // needs Python 3.12 or newer
  'django-old': { django: '5.2.19', uvicorn: '0.58.0' },
  // The drivers by themselves, and with a Django that uses them.
  postgres: { 'psycopg[binary]': '3.3.11', 'psycopg-pool': '3.3.4', 'psycopg2-binary': '2.9.13' },
  'postgres-django': { 'psycopg[binary]': '3.3.11', 'psycopg-pool': '3.3.4', 'psycopg2-binary': '2.9.13', django: '6.1.4' },
  mysql: { pymysql: '1.2.4', mysqlclient: '2.3.2', django: '5.2.19' },
  // The example apps with them.
  'flask-postgres': { flask: '3.1.3', werkzeug: '3.1.9', sqlalchemy: '2.1.10', 'psycopg2-binary': '2.9.13' },
  'flask-mysql': { flask: '3.1.3', werkzeug: '3.1.9', pymysql: '1.2.4' },
  'fastapi-postgres': { fastapi: '0.170.9', starlette: '1.11.2', uvicorn: '0.58.0', 'sqlalchemy[asyncio]': '2.1.10', 'psycopg[binary]': '3.3.11' },
  'django-postgres': { django: '6.1.4', uvicorn: '0.58.0', 'psycopg[binary]': '3.3.11' },
  'django-mysql': { django: '6.1.4', mysqlclient: '2.3.2' },
};

const run = (program, args) => promisify(execFile)(program, args, { maxBuffer: 1 << 26, env: { ...process.env, PYTHONPATH: '', PYTHONHOME: '' } }).catch((error) => {
  throw new Error(`${program} ${args.join(' ')} failed:\n${error.stdout ?? ''}${error.stderr ?? error.message}`);
});

/** Each Python program has its own, also beside another one of the same version: a run with that one would build the folder again under this one. */
export const folderOf = (set, version, program) => path.join(cache, `python-${version}-${createHash('sha256').update(realpathSync(program)).digest('hex').slice(0, 6)}-${set}`);

/** The interpreter of a virtual environment with the packages of `set`, made by this Python program if it is not there yet. */
export async function environment(set, program) {
  if (!sets[set]) throw new Error(`Unknown package set ${set}`);
  const version = (await run(program, ['-c', "import sys; print('%d.%d.%d' % sys.version_info[:3])"])).stdout.trim();
  const folder = folderOf(set, version, program), done = path.join(folder, 'installed.json');
  const python = path.join(folder, ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  const wanted = JSON.stringify({ program: realpathSync(program), packages: sets[set] });
  await mkdir(cache, { recursive: true });
  return locked(folder, async () => {
    if (existsSync(python) && await readFile(done, 'utf8').catch(() => '') === wanted) return python;
    await rm(folder, { recursive: true, force: true, maxRetries: 5 });
    const packages = Object.entries(sets[set]).map(([name, version]) => `${name}==${version}`);
    await run(program, ['-m', 'venv', ...(packages.length ? [] : ['--without-pip']), folder]);
    if (packages.length) await run(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', ...packages]);
    await writeFile(done, wanted);
    return python;
  });
}
