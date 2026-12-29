import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { makeFixture } from '../../scripts/fixture.mjs';
import { stopTree, until } from './app.mjs';
import { freePort } from './postgres.mjs';
import { temporary } from './temporary.mjs';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const windows = process.platform === 'win32';

/**
 * The example app fixtures/<name>/ with the packages of this set, in a folder and a database of its own. `start` runs a
 * command in it as a person does, with the tool in front of it unless `tool` is false. A program that does not read PORT
 * gets its command from a function of the port. With `folder` it is the app that is already there, and stays.
 */
export async function prepareExample(name, set, postgres, { folder: own } = {}) {
  const undo = [];
  const stop = async () => {
    for (const step of undo.splice(0).reverse()) await step();
  };
  try {
    const folder = own ?? await makeFixture(name, set);
    const remove = (what) => rm(what, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
    if (!own) undo.push(() => remove(folder));
    // The commands of one project find each other through a file in here, and no others.
    const temp = await mkdtemp(path.join(temporary, 'bw-example-'));
    undo.push(() => remove(temp));

    const database = `example_${randomUUID().replaceAll('-', '')}`;
    await postgres.sql(`CREATE DATABASE ${database}`);
    const url = postgres.url.replace(/[^/]*$/, database);
    const client = new pg.Client({ connectionString: url });
    client.on('error', () => {});
    await client.connect();
    undo.push(() => client.end());
    const sql = (text, params) => client.query(text, params);
    await sql(await readFile(path.join(folder, 'schema.sql'), 'utf8'));

    const start = async (command, { tool = true, env = {} } = {}) => {
      const port = await freePort(), output = [];
      const words = typeof command === 'function' ? command(port) : command;
      const [program, ...args] = tool ? [process.execPath, cli, ...words] : words;
      // npm is a .cmd file on Windows and needs a shell there. The tool brings its own.
      const child = spawn(program, args, { cwd: folder, detached: !windows, shell: windows && program === 'npm', stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, NODE_OPTIONS: '', NODE_ENV: '', TEMP: temp, TMP: temp, TMPDIR: temp, LC_ALL: 'en_US.UTF-8',
          NEXT_TELEMETRY_DISABLED: '1', CHECKPOINT_DISABLE: '1', DATABASE_URL: url, PORT: String(port), ...env } });
      undo.push(() => stopTree(child));
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (part) => output.push(part));
      const answers = () => new Promise((resolve) => {
        const socket = net.connect(port, 'localhost').on('connect', () => { socket.destroy(); resolve(true); }).on('error', () => resolve(false));
      });
      await until(async () => {
        if (child.exitCode !== null) throw new Error(`${words.join(' ')} ended with ${child.exitCode}:\n${output.join('')}`);
        return answers();
      }, words.join(' '), 90_000).catch((error) => { throw new Error(`${error.message}\n${output.join('')}`); });
      // By name, not by number: `next dev` refuses its own socket on 127.0.0.1, and its pages never come alive.
      return { url: `http://localhost:${port}`, output, stop: () => stopTree(child) };
    };
    /** The place of the line that ends with this mark. */
    const site = (file, mark) => {
      const line = readFileSync(path.join(folder, file), 'utf8').split('\n').findIndex((text) => text.trimEnd().endsWith(`// ${mark}`)) + 1;
      if (!line) throw new Error(`No "// ${mark}" in ${file}`);
      return `${file}:${line}`;
    };
    return { folder, sql, start, site, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
