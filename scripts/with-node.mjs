// Runs a command on another Node version: node scripts/with-node.mjs 22.15.0 npm test
import { exec, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cache = fileURLToPath(new URL('../.cache/node/', import.meta.url));
const windows = process.platform === 'win32';

/** The path of that version's program. It comes from npm and stays in .cache/, the installed Node is not touched. */
export async function nodeBinary(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Not a full Node version: ${version}`);
  const binary = path.join(cache, version, windows ? 'node.exe' : 'node');
  if (existsSync(binary)) return binary;

  // The package `node` fetches its program in an install script. These are the packages that hold it.
  const system = `${windows ? 'win' : process.platform}-${process.arch}`;
  const name = system === 'darwin-arm64' ? `node-bin-${system}` : `node-${system}`;
  mkdirSync(cache, { recursive: true });
  const folder = mkdtempSync(path.join(cache, 'get-'));
  try {
    writeFileSync(path.join(folder, 'package.json'), '{ "private": true }');      // without it npm installs into this repo
    await promisify(exec)(`npm install ${name}@${version} --ignore-scripts --no-audit --no-fund --loglevel=error`, { cwd: folder });
    mkdirSync(path.dirname(binary), { recursive: true });
    renameSync(path.join(folder, 'node_modules', name, 'bin', path.basename(binary)), binary);
  } catch (error) {
    if (!existsSync(binary)) throw error;      // another process may have been faster
  } finally {
    // Not rmSync: on Windows, some Node versions silently leave a folder whose path is not all ASCII.
    await rm(folder, { recursive: true, force: true });
  }
  return binary;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [version, command, ...args] = process.argv.slice(2);
  if (!version || !command) {
    console.error('Usage: node scripts/with-node.mjs <version> <command> [arguments]');
    process.exit(2);
  }
  const binary = await nodeBinary(version);
  const key = Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  const env = { ...process.env, [key]: path.dirname(binary) + path.delimiter + (process.env[key] ?? ''), npm_node_execpath: binary };
  // On Windows `npm` is a batch file that always starts the Node installed beside it, so its script is started here.
  const npm = windows && ['npm', 'npx'].includes(command) && env[key].split(path.delimiter)
    .map((folder) => path.join(folder, 'node_modules', 'npm', 'bin', `${command}-cli.js`)).find((file) => existsSync(file));
  const child = spawn(npm || command === 'node' ? binary : command, npm ? [npm, ...args] : args, { env, stdio: 'inherit' });
  child.on('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on('exit', (code) => { process.exitCode = code ?? 1; });
}
