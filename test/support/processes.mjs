import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const windows = process.platform === 'win32';
const LIST = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks)" }';

export const isAlive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/**
 * This process and every one that it has started, and those that they have. Windows gives the number of an ended process to a new one, and the children
 * of the old one still name it as their parent. They are older than the new one, and belong to another program.
 */
export async function processesUnder(pid) {
  const [program, args] = windows ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', LIST]] : ['ps', ['-A', '-o', 'pid=,ppid=']];
  const { stdout } = await promisify(execFile)(program, args, { windowsHide: true, maxBuffer: 1 << 24 });
  const all = stdout.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number)), begun = new Map(all.map(([one, , at = 0]) => [one, at]));
  const found = [pid];
  for (const one of found) found.push(...all.filter(([child, parent, at = 0]) => parent === one && at >= begun.get(one) && !found.includes(child)).map(([child]) => child));
  return found;
}

/**
 * The same tree as in `processesUnder`, ended by the program that has listed it. On a busy machine seconds pass until the list is there. A process of it can
 * end by itself meanwhile, and its number can belong to a process of another test. So each one is held first, and ended only if it began when the list says.
 * Without the last line PowerShell itself would fail after an error that was caught here.
 */
const END = (pid, now) => `$all = @(Get-CimInstance Win32_Process); $begun = @{}; foreach ($p in $all) { $begun[[int]$p.ProcessId] = $p.CreationDate }
$found = [Collections.Generic.List[int]]::new()
if ($begun[${pid}] -and $begun[${pid}].ToUniversalTime() -le [DateTimeOffset]::FromUnixTimeMilliseconds(${now}).UtcDateTime) { $found.Add(${pid}) }
for ($i = 0; $i -lt $found.Count; $i++) { foreach ($p in $all) {
  if ($p.ParentProcessId -eq $found[$i] -and $p.CreationDate -ge $begun[$found[$i]] -and -not $found.Contains([int]$p.ProcessId)) { $found.Add([int]$p.ProcessId) } } }
foreach ($one in $found) { try {
  $process = [Diagnostics.Process]::GetProcessById($one); $null = $process.Handle
  if ([Math]::Abs(($process.StartTime - $begun[$one]).TotalMilliseconds) -lt 5) { $process.Kill() }
} catch {} }
exit [int](-not $all)`;

/** Ends this process and all that belongs to it, and nothing else. */
export async function endAll(pid) {
  if (windows) return void await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', END(pid, Date.now())], { windowsHide: true });
  for (const one of await processesUnder(pid)) {
    try {
      process.kill(one, 'SIGKILL');
    } catch {}                                               // it has ended by itself
  }
}
