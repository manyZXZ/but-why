#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isNew, Lines } from './command/lines.js';
import { serveAi } from './command/mcp.js';
import { projectOf, pythonPackagesOf } from './command/python-packages.js';
import { runCommand } from './command/run.js';
import { joinCollector, ownVersion, type Shared } from './command/shared-collector.js';
import { UNWATCHED } from './preload/transform.js';
import { isProduction } from './shared/rules.js';
import { systemTexts } from './shared/text.js';

const register = fileURLToPath(new URL('./preload/register.cjs', import.meta.url)).replaceAll('\\', '/');
/** Python loads the `sitecustomize.py` in here at its start. */
const pythonSide = fileURLToPath(new URL('./python', import.meta.url));

/** Runs the command `argv` under the tool and gives its exit code. */
export async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const { command: text, tool } = systemTexts(env);
  const say = (line: string): void => { process.stderr.write(`but-why: ${line}\n`); };
  const asked = ['--version', '-v'].includes(argv[0]!) ? ownVersion() : ['--help', '-h'].includes(argv[0]!) ? text.usage : null;
  if (asked) {
    await new Promise<void>((resolve) => { process.stdout.write(`${asked}\n`, () => resolve()); });
    return 0;
  }
  if (argv[0] === 'mcp' && argv.length === 1) {
    if (process.stdin.isTTY) say(systemTexts(env).ai.byHand);
    else await serveAi(process.stdin, process.stdout, env);
    return 0;
  }
  if (!argv[0] || argv[0].startsWith('-')) {
    process.stderr.write(`${text.usage}\n`);
    return 1;
  }
  if (process.platform === 'win32' && argv.some((arg) => /[\r\n]/.test(arg))) {
    say(text.notStarted(argv[0], text.lineBreak));
    return 1;
  }

  const run = randomUUID(), { node } = process.versions;
  const folder = realpathSync(process.cwd());
  const lines = new Lines(text, say);
  let shared: Shared | null = null;
  let failed = false;
  // The app goes on without the tool, whatever happens in here.
  const fail = (error: unknown): void => {
    if (failed) return;
    failed = true;
    lines.stop();
    say(tool.off(error instanceof Error ? error.message : String(error)));
    shared?.leave().catch(() => {});
  };

  process.on('uncaughtException', fail);
  try {
    if (isProduction(env.NODE_ENV)) say(text.production);
    else if (!isNew(node)) say(text.oldNode(node));
    else if (!process.features.require_module) say(text.switchedOut(node));
    else {
      const isPython = projectOf(folder, argv[0]) === 'python';
      // The Python side lies in the folder of the tool, and Python would read a path with this mark in it as two. A project of Node can have Python beside it.
      const cut = register.includes(path.delimiter);
      if (cut && (isPython || pythonPackagesOf(folder).length)) say(text.pythonFolder(path.delimiter));
      if (!isPython) lines.start(packagesOf(folder), UNWATCHED);
      else if (!cut) lines.start([], UNWATCHED, pythonPackagesOf(folder));
      shared = await joinCollector(run, (event) => lines.heard(event), fail).catch((error: unknown) => {
        fail(error);
        return null;
      });
    }
    return await runCommand(argv, shared && !failed ? { ...env,
      // Not --import: it sends the app's own entry file through another loader, and `ts-node` no longer starts.
      NODE_OPTIONS: [`--require="${register}"`, withoutTool(env.NODE_OPTIONS)].filter(Boolean).join(' '),
      BUT_WHY_URL: shared.url, BUT_WHY_TOKEN: shared.token, BUT_WHY_FILE: shared.file,
      BUT_WHY_ROOT: folderWith(folder, '.git') ?? folder, BUT_WHY_RUN: run,
      // A process with a Python that is too old says this by itself, because nothing else of the tool runs there. It puts its version in.
      PYTHONPATH: withPythonSide(env.PYTHONPATH), BUT_WHY_OLD_PYTHON: `but-why: ${text.oldPython('{}')}`,
      // So does one that cannot reach the command, because a file of the app is in the way. It puts the name of the file in.
      BUT_WHY_OWN_FILE: `but-why: ${tool.off(tool.ownFile('{}'))}` } : env);
  } catch (error) {
    say(text.notStarted(argv[0], (error as Error).message));
    return 127;
  } finally {
    lines.stop();
    await shared?.leave().catch(() => {});
    process.off('uncaughtException', fail);
  }
}

/** Without what a command of the tool around this one has put there. It may be of another version, and both would report every query to one collector. */
function withoutTool(options = ''): string {
  return options.replace(/--require="[^"]*\/dist\/preload\/register\.cjs" ?/g, '');
}

/** The Python side before the folders of the user, and without the one of a command around this one. An empty part is the user's: it means the current folder. */
function withPythonSide(folders?: string): string | undefined {
  if (pythonSide.includes(path.delimiter)) return folders;   // Python would take it for two folders, and look for the app's modules in them
  const own = (folders ?? '').split(path.delimiter).filter((folder) => !folder || !existsSync(path.join(folder, '_but_why'))).join(path.delimiter);
  return own ? pythonSide + path.delimiter + own : pythonSide;
}

/** The names of the packages that the nearest package.json asks for. */
function packagesOf(folder: string): string[] {
  const home = folderWith(folder, 'package.json');
  if (!home) return [];
  try {
    const { dependencies, devDependencies, optionalDependencies } = JSON.parse(readFileSync(path.join(home, 'package.json'), 'utf8'));
    return Object.keys({ ...dependencies, ...devDependencies, ...optionalDependencies });
  } catch {
    return [];                                               // npm says what is wrong with it
  }
}

/** The nearest folder, from this one upwards, that holds `name`. */
function folderWith(folder: string, name: string): string | null {
  if (existsSync(path.join(folder, name))) return folder;
  const above = path.dirname(folder);
  return above === folder ? null : folderWith(above, name);
}

const [, started] = process.argv;
if (started && existsSync(started) && realpathSync(started) === fileURLToPath(import.meta.url)) {
  const code = await main(process.argv.slice(2), process.env);
  process.stderr.write('', () => process.exit(code));        // nothing that is still open in here keeps the terminal waiting
}
