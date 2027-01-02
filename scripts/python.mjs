// Virtual environments for the tests and the example apps in Python. They lie beside the npm packages of scripts/fixture.mjs.
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const cache = path.join(realpathSync.native(os.tmpdir()), 'but-why-fixtures');

/** Starlette and Werkzeug are named because the tool works on them. Everything else that these need is what pip finds. */
export const sets = {
  none: {},
  flask: { flask: '3.1.3', werkzeug: '3.1.9' },
  fastapi: { fastapi: '0.170.9', starlette: '1.11.2', uvicorn: '0.58.0' },
  django: { django: '6.1.4', uvicorn: '0.58.0' },            // needs Python 3.12 or newer
  'django-old': { django: '5.2.19', uvicorn: '0.58.0' },
};

const run = (program, args) => promisify(execFile)(program, args, { maxBuffer: 1 << 26, env: { ...process.env, PYTHONPATH: '', PYTHONHOME: '' } }).catch((error) => {
  throw new Error(`${program} ${args.join(' ')} failed:\n${error.stdout ?? ''}${error.stderr ?? error.message}`);
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/** Runs `work` while this process alone holds the folder. Test files run at the same time, and a lock of a dead process is taken over. */
async function locked(folder, work) {
  const lock = `${folder}.lock`, owner = path.join(lock, 'pid'), end = Date.now() + 10 * 60_000;
  while (!await mkdir(lock).then(() => true, (error) => { if (error.code !== 'EEXIST') throw error; })) {
    const pid = Number(await readFile(owner, 'utf8').catch(() => 0));
    const age = Date.now() - await stat(lock).then(({ mtimeMs }) => mtimeMs, () => Date.now());
    if (pid ? !alive(pid) : age > 10_000) await rm(lock, { recursive: true, force: true });
    else if (Date.now() > end) throw new Error(`Gave up waiting for ${lock}`);
    else await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try {
    await writeFile(owner, String(process.pid));
    return await work();
  } finally {
    await rm(lock, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** The interpreter of a virtual environment with the packages of `set`, made by this Python program if it is not there yet. */
export async function environment(set, program) {
  if (!sets[set]) throw new Error(`Unknown package set ${set}`);
  const version = (await run(program, ['-c', "import sys; print('%d.%d.%d' % sys.version_info[:3])"])).stdout.trim();
  const folder = path.join(cache, `python-${version}-${set}`), done = path.join(folder, 'installed.json');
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
