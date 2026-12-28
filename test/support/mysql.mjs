import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { freePort } from './postgres.mjs';

const home = process.env.BUT_WHY_MYSQL;
const program = home && path.join(home, 'bin', process.platform === 'win32' ? 'mysqld.exe' : 'mysqld');

/** Why the tests that need a MySQL server do not run here. False: they do. */
export const noMysql = program && existsSync(program) ? false : 'no MySQL server: set BUT_WHY_MYSQL to the folder of one, the folder that has bin/ in it';

/**
 * A real MySQL server of its own for one test file, with an empty database `shop`. Its files lie in a new folder below the temporary one,
 * and it only listens on 127.0.0.1. A keeper runs it, and ends it also when this process is killed.
 */
export async function startMysql({ options = [] } = {}) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'bw-mysql-'));
  const port = await freePort();
  const keeper = spawn(process.execPath, [fileURLToPath(new URL('./mysql-keeper.mjs', import.meta.url)), program, home, folder, String(port), ...options],
    // Detached: Windows ends all others together with their parent, and then nobody removes the folder.
    { stdio: ['pipe', 'pipe', 'inherit'], detached: true, windowsHide: true, env: { ...process.env, NODE_OPTIONS: '' } });
  const gone = once(keeper, 'exit');
  let said = '';
  await new Promise((resolve, reject) => {
    keeper.stdout.setEncoding('utf8').on('data', (part) => { if ((said += part).includes('ready')) resolve(); });
    gone.then(() => reject(new Error(`MySQL did not start:\n${said}`)));
  });
  const settings = { host: '127.0.0.1', port, user: 'root' };
  const first = await mysql.createConnection(settings);
  await first.query('create database shop');
  await first.end();
  const pool = mysql.createPool({ ...settings, database: 'shop', connectionLimit: 2 });
  return {
    url: `mysql://root@127.0.0.1:${port}/shop`, port,
    ca: await readFile(path.join(folder, 'data', 'ca.pem'), 'utf8'),                    // who has a password needs TLS, and the server makes its own certificate
    sql: (text, params) => pool.query(text, params),
    async stop() {
      await pool.end();
      keeper.stdin.end();
      await gone;
    },
  };
}
