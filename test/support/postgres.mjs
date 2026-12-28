import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

const run = promisify(execFile);
const password = 'postgres';
const initdbFlags = ['--encoding=UTF8', '--locale=C'];       // on a Turkish Windows there is no cluster without them
const settings = ['max_prepared_transactions=5', 'wal_level=logical'];                     // off by default: `prepare transaction`, and what `subscribe` of postgres.js needs

/** A port that nobody listens on. With `wanted` it is that one, or an error. */
export async function freePort(wanted = 0) {
  const server = net.createServer().listen(wanted, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** A real Postgres of its own for one test file. */
export async function startPostgres() {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'bw-pg-'));
  const port = await freePort();
  const stop = await (process.platform === 'win32' ? startOnWindows : start)(folder, port);
  const url = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  pool.on('error', () => {});
  return {
    url,
    sql: (text, params) => pool.query(text, params),
    async stop() {
      await pool.end();
      await stop();
    },
  };
}

async function start(folder, port) {
  const server = new EmbeddedPostgres({ databaseDir: path.join(folder, 'data'), user: 'postgres', password, port, persistent: false,
    initdbFlags, postgresFlags: settings.flatMap((setting) => ['-c', setting]), onLog() {}, onError() {} });
  await server.initialise();
  await server.start();
  return async () => {
    await server.stop();
    await rmdir(folder);
  };
}

/**
 * Through `pg_ctl`, because `postgres.exe` refuses to run for an administrator, as in CI. And through a short path,
 * because Postgres does not start when the paths of its own files have more than 260 characters.
 */
async function startOnWindows(folder, port) {
  const { initdb } = await import('@embedded-postgres/windows-x64');
  const [data, log, secret, short] = ['data', 'log', 'password', 'postgres'].map((name) => path.join(folder, name));
  const program = (name) => path.join(short, 'bin', `${name}.exe`);
  const quiet = { stdio: 'ignore', windowsHide: true };
  const stopNow = ['stop', '-D', data, '-m', 'immediate'];
  // The server keeps the output of `pg_ctl` open, so only its exit counts.
  const control = async (args) => (await once(spawn(program('pg_ctl'), args, quiet), 'exit'))[0] === 0;
  const onExit = () => spawnSync(program('pg_ctl'), stopNow, quiet);

  async function stop() {
    process.off('exit', onExit);
    const stopped = await control(stopNow);
    if (!stopped || !await freePort(port).catch(() => null)) await endProcesses(short);
    await freePort(port);
    await rm(data, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    await rm(log, { force: true });
    await unlink(short);                                     // only the link: what it points to belongs to everybody
    await rmdir(folder);
  }

  await symlink(path.join(initdb, '../..'), short, 'junction');
  process.once('exit', onExit);
  try {
    await writeFile(secret, password);
    await run(program('initdb'), ['-D', data, '-U', 'postgres', '-A', 'password', `--pwfile=${secret}`, '--no-sync', ...initdbFlags]);
    await unlink(secret);
    if (!await control(['start', '-D', data, '-l', log, '-o', `-p ${port} -c fsync=off ${settings.map((setting) => `-c ${setting}`).join(' ')}`])) throw new Error(await readFile(log, 'utf8'));
  } catch (error) {
    await rm(secret, { force: true });
    await stop();
    throw error;
  }
  return stop;
}

/** Ends the processes that outlived their server. They all run through its own short path, so no other server is meant. */
async function endProcesses(short) {
  const mine = `Get-CimInstance Win32_Process -Filter "Name='postgres.exe'" | Where-Object { "$($_.CommandLine)".Replace('/', '\\').Contains('${short}') }`;
  const { stdout } = await run('powershell', ['-NoProfile', '-Command', `${mine} | ForEach-Object ProcessId`], { windowsHide: true });
  for (const pid of stdout.split(/\s+/).filter(Boolean)) await run('taskkill', ['/PID', pid, '/F']).catch(() => {});
}
