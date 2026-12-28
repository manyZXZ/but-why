// Runs one MySQL server for as long as its own input stays open: the test that started it may be killed at any time.
// Arguments: the program, its folder, a new folder for its files, the port, more options.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import path from 'node:path';

const [program, home, folder, port, ...options] = process.argv.slice(2);
const data = path.join(folder, 'data');
const base = ['--no-defaults', `--basedir=${home}`, `--datadir=${data}`, '--innodb-redo-log-capacity=8M', '--console'];
let server, isOver = false;

const run = (args) => {
  server = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = '';
  for (const stream of [server.stdout, server.stderr]) stream.setEncoding('utf8').on('data', (part) => {
    log += part;
    if (/ready for connections.*port: [1-9]/.test(log)) process.stdout.write('ready\n');
  });
  return once(server, 'exit').then(([code]) => ({ code, log }));
};

const over = async () => {
  isOver = true;
  if (server && server.exitCode === null && server.signalCode === null) {
    const gone = once(server, 'exit');
    server.kill();
    await gone;
  }
  await rm(folder, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
  process.exit();
};
process.stdin.on('end', over).on('error', over).resume();

const { code, log } = await run([...base, '--initialize-insecure']);
if (!isOver) {
  const end = code ? { log } : await run([...base, ...(process.platform === 'win32' ? ['--no-monitor'] : []), `--port=${port}`, '--bind-address=127.0.0.1', '--mysqlx=OFF', '--skip-log-bin',
    '--innodb-flush-log-at-trx-commit=0', `--socket=${path.join(folder, 'mysql.sock')}`, ...options]);
  if (!isOver) {
    process.stdout.write(end.log);
    await over();
  }
}
