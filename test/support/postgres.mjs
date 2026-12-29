import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { createSocket } from 'node:dgram';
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
const settings = ['max_prepared_transactions=5', 'wal_level=logical',                      // off by default: `prepare transaction`, and what `subscribe` of postgres.js needs
  'listen_addresses=127.0.0.1'];                             // also on ::1, it would start although another program has the port on 127.0.0.1

/** Nobody listens on this port, or an error. */
async function checkPort(port) {
  const server = net.createServer().listen(port, '127.0.0.1');
  await once(server, 'listening');
  await new Promise((resolve) => server.close(resolve));
}

/**
 * A port that nobody listens on. It is below those that a system gives to whoever asks for any port (from 32768 on Linux, from 49152 on Windows and
 * on a Mac), or the server of another test could get it before the one that it is meant for has started. And this process keeps the same number for
 * UDP, which takes nothing from that server: so no other test file chooses it.
 */
export async function freePort() {
  for (let tries = 50; ; tries--) {
    const port = randomInt(20_000, 32_768), kept = createSocket('udp4').unref();
    try {
      kept.bind({ port, address: '127.0.0.1', exclusive: true });
      await once(kept, 'listening');
      await checkPort(port);
      return port;
    } catch (error) {
      kept.close();
      if (tries === 1) throw error;
    }
  }
}

/** A real Postgres of its own for one test file. */
export async function startPostgres() {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'bw-pg-'));
  const { port, stop } = await (process.platform === 'win32' ? startOnWindows : start)(folder);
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

async function start(folder) {
  const port = await freePort();
  const server = new EmbeddedPostgres({ databaseDir: path.join(folder, 'data'), user: 'postgres', password, port, persistent: false,
    initdbFlags, postgresFlags: settings.flatMap((setting) => ['-c', setting]), onLog() {}, onError() {} });
  await server.initialise();
  await server.start();
  return { port, async stop() {
    await server.stop();
    await rmdir(folder);
  } };
}

/**
 * Through `pg_ctl`, because `postgres.exe` refuses to run for an administrator, as in CI. And through a short path,
 * because Postgres does not start when the paths of its own files have more than 260 characters.
 */
async function startOnWindows(folder) {
  let port = 0;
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
    if (!stopped || await checkPort(port).then(() => false, () => true)) await endProcesses(short);
    await checkPort(port);
    await rm(data, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    await rm(log, { force: true });
    await unlink(short);                                     // only the link: what it points to belongs to everybody
    await rmdir(folder);
  }

  await symlink(path.join(initdb, '../..'), short, 'junction');
  process.once('exit', onExit);
  try {
    await writeFile(secret, password);
    // On the machines of GitHub a file that was just written is sometimes gone for a moment.
    for (let tries = 3; ; tries--) {
      const error = await run(program('initdb'), ['-D', data, '-U', 'postgres', '-A', 'password', `--pwfile=${secret}`, '--no-sync', ...initdbFlags]).then(() => null, (reason) => reason);
      if (!error) break;
      if (tries === 1) throw error;
      await rm(data, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
    await unlink(secret);
    // The port is chosen as late as possible, and another program can still be faster.
    for (let tries = 3; ; tries--) {
      port = await freePort();
      if (await control(['start', '-D', data, '-l', log, '-o', `-p ${port} -c fsync=off ${settings.map((setting) => `-c ${setting}`).join(' ')}`])) break;
      if (tries === 1) throw new Error(await readFile(log, 'utf8'));
    }
  } catch (error) {
    await rm(secret, { force: true });
    await stop();
    throw error;
  }
  return { port, stop };
}

/** Ends the processes that outlived their server. They all run through its own short path, so no other server is meant. */
async function endProcesses(short) {
  const mine = `Get-CimInstance Win32_Process -Filter "Name='postgres.exe'" | Where-Object { "$($_.CommandLine)".Replace('/', '\\').Contains('${short}') }`;
  const { stdout } = await run('powershell', ['-NoProfile', '-Command', `${mine} | ForEach-Object ProcessId`], { windowsHide: true });
  for (const pid of stdout.split(/\s+/).filter(Boolean)) await run('taskkill', ['/PID', pid, '/F']).catch(() => {});
}
