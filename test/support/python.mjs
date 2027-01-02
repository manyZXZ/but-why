import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { environment } from '../../scripts/python.mjs';
import { startReceiver, until, watchedEnv } from './app.mjs';

const { BUT_WHY_PYTHON: recent, BUT_WHY_PYTHON_OLD: oldest } = process.env;
const fixtures = fileURLToPath(new URL('../fixtures', import.meta.url));
const without = (program, name, version) => (program && existsSync(program) ? false : `no Python ${version}: set ${name} to the program of one`);

/** Why the tests that need the newest Python, or the oldest one that the tool works on, do not run here. False: they do. */
export const noPython = without(recent, 'BUT_WHY_PYTHON', '3.15'), noOldPython = without(oldest, 'BUT_WHY_PYTHON_OLD', '3.11');

/** What the command puts into PYTHONPATH. */
export const pythonSide = fileURLToPath(new URL('../../dist/python', import.meta.url));

/** The interpreter of a virtual environment with the packages of `set`, see scripts/python.mjs. */
export const python = (set, { old = false } = {}) => environment(set, old ? oldest : recent);

/** As `runScript` in app.mjs, for a script in Python. Its folder may also be given in full. */
export async function runPython(file, { set = 'none', old = false, watch = false, env = {}, events = [], enough = () => true } = {}) {
  const program = await python(set, { old }), receiver = watch ? await startReceiver(events) : null;
  try {
    const own = receiver ? { ...watchedEnv(receiver, process.cwd()), PYTHONPATH: [pythonSide, env.PYTHONPATH].filter(Boolean).join(path.delimiter) } : {};
    const script = promisify(execFile)(program, [path.resolve(fixtures, file)], { env: { ...process.env, ...env, ...own }, maxBuffer: 1 << 28 });
    until(enough).catch(() => {}).then(() => script.child.stdin.end());
    return JSON.parse((await script).stdout);
  } finally {
    await receiver?.stop();
  }
}
