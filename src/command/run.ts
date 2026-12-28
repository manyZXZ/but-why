import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const windows = process.platform === 'win32';
const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];

/** Runs the command in this terminal until it ends, and gives its exit code. */
export async function runCommand([program = '', ...args]: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const child = windows
    ? spawn(commandLine(program, args, env), { env, stdio: 'inherit', shell: true })
    : spawn(program, args, { env, stdio: 'inherit' });
  let told: NodeJS.Signals | null = null;
  const tell = (signal: NodeJS.Signals): void => {
    told = signal;
    if (windows) endShell(child);
    else if (signal !== 'SIGINT' || !process.stdin.isTTY) child.kill(signal);       // a terminal sends Ctrl+C to the command itself
  };
  for (const signal of signals) process.on(signal, tell);
  try {
    return await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve(code ?? 128 + os.constants.signals[told ?? signal ?? 'SIGTERM']));
    });
  } finally {
    for (const signal of signals) process.off(signal, tell);
  }
}

/** The command as one line for cmd.exe. */
export function commandLine(program: string, args: string[], env: NodeJS.ProcessEnv): string {
  const name = program.replaceAll('/', '\\');
  // A batch file such as npm.cmd hands its arguments on in a line of its own, so cmd.exe reads them twice.
  const rounds = isBatch(name, env) ? 2 : 1;
  const quote = (arg: string): string => {
    if (/^[\w.:=@/\\-]+$/.test(arg)) return arg;
    let text = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
    for (let round = 0; round < rounds; round += 1) text = text.replace(/[()[\]%!^"`<>&|;, *?]/g, '^$&');
    return text;
  };
  return [/^[\w.:\\-]+$/.test(name) ? name : `"${name}"`, ...args.map(quote)].join(' ');
}

/** Whether cmd.exe finds a batch file under this name. */
function isBatch(name: string, env: NodeJS.ProcessEnv): boolean {
  const list = (key: string): string[] =>
    (Object.entries(env).find(([other]) => other.toUpperCase() === key)?.[1] ?? '').replaceAll('"', '').split(';').filter(Boolean);
  const folders = name.includes('\\') ? ['.'] : ['.', ...list('PATH')];
  const endings = [...(path.extname(name) ? [''] : []), ...list('PATHEXT')];
  const file = folders.flatMap((folder) => endings.map((ending) => path.resolve(folder, name + ending))).find((candidate) => existsSync(candidate));
  return /\.(?:bat|cmd)$/i.test(file ?? '');
}

/**
 * After Ctrl+C, which every process of the terminal gets by itself, cmd.exe asks "Terminate batch job (Y/N)?" if it was
 * running a batch file. Ends it as soon as nothing runs under it any more. An app that goes on after Ctrl+C is left alone.
 */
function endShell(shell: ChildProcess): void {
  // Windows uses the numbers of ended processes again: a program that is older than this shell was started by another process of the same number.
  const children = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${shell.pid} AND Name<>'conhost.exe'" | Where-Object { $_.CreationDate -ge $shell.CreationDate }`;
  const script = `$shell = Get-CimInstance Win32_Process -Filter "ProcessId=${shell.pid}"; for ($i = 0; $i -lt 100; $i++) { if (-not (${children})) { 'none'; break }; Start-Sleep -Milliseconds 100 }`;
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }, (_error, output) => {
    if (!output.includes('none') || shell.exitCode !== null) return;
    shell.kill();
    process.stderr.write('\n');                              // behind the question
  });
}
