import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

/** What an assistant hears that is started in the folder of this app and asks the tool by itself. Without the first line, which says how long ago it was. */
export async function askAi({ folder, env }, name, args = {}) {
  const child = spawn(process.execPath, [cli, 'mcp'], { cwd: folder, env, stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (part) => { out += part; });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/call', params: { name, arguments: args } });
  child.stdin.end();
  await new Promise((resolve) => { child.on('close', resolve); });
  const { text } = JSON.parse(out.trim().split('\n').at(-1)).result.content[0];
  return text.slice(text.indexOf('\n') + 1);
}

/** The text that "Copy for AI" gives, as an assistant hears it that asks by itself: without the task at its end. */
export const untasked = (prompt) => prompt.slice(0, prompt.lastIndexOf('\n'));
