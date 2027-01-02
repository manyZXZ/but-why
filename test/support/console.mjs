import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const windows = process.platform === 'win32';

const powershell = (script) => ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
$calls = '
[DllImport("kernel32.dll")] public static extern bool FreeConsole();
[DllImport("kernel32.dll")] public static extern bool AttachConsole(uint process);
[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
[DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint name, uint group);
[DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr security, uint how, uint flags, IntPtr template);
[DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool WriteConsole(IntPtr console, string text, uint length, out uint written, IntPtr reserved);'
foreach ($try in 1..5) {   # it writes a library first, and a virus scanner can take that away for a moment
  try { $console = Add-Type -PassThru -Name Console -Namespace ButWhy -MemberDefinition $calls -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds 300 }
}
${script}`]];

/**
 * Starts a command as in a terminal of its own, which nobody sees. On Windows its input is a real console, so a batch file
 * that asks something waits for an answer. `line`: the command as it is typed there.
 */
export function startInTerminal(line, options) {
  if (!windows) return spawn(line, { ...options, shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  // A process that was started in a group of its own ignores Ctrl+C, and so do its children: switch that off first.
  const [program, args] = powershell('$console::SetConsoleCtrlHandler([IntPtr]::Zero, $false) | Out-Null; cmd.exe /d /s /c $env:LINE');
  return spawn(program, args, { ...options, env: { ...options.env, LINE: `${line} <CONIN$` }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Ctrl+C in that terminal: every process in it gets the signal, not only the first one. */
export async function pressCtrlC(child) {
  if (!windows) return void process.kill(-child.pid, 'SIGINT');
  const [program, args] = powershell(`$console::FreeConsole() | Out-Null
if (-not $console::AttachConsole(${child.pid})) { exit 1 }
$console::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null
if (-not $console::GenerateConsoleCtrlEvent(0, 0)) { exit 1 }`);
  await promisify(execFile)(program, args, { windowsHide: true });
}

/**
 * Writes a space on that terminal. Windows hands on the Ctrl+C that a program sends to one of its own processes, as `uvicorn --reload` does to start
 * again, only when something uses the console. uvicorn writes there itself for that reason, but here its output goes to the test.
 */
export async function touch(child) {
  if (!windows) return;
  const [program, args] = powershell(`$console::FreeConsole() | Out-Null
if (-not $console::AttachConsole(${child.pid})) { exit 1 }
$written = 0
if (-not $console::WriteConsole($console::CreateFile('CONOUT$', 3221225472, 3, [IntPtr]::Zero, 3, 0, [IntPtr]::Zero), ' ', 1, [ref]$written, [IntPtr]::Zero)) { exit 1 }`);
  await promisify(execFile)(program, args, { windowsHide: true });
}
