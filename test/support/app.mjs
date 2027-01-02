import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { giveProof } from '../../dist/shared/proof.js';
import { freePort } from './postgres.mjs';
import { endAll } from './processes.mjs';
import { allowed } from './speed.mjs';

const register = fileURLToPath(new URL('../../dist/preload/register.cjs', import.meta.url)).replaceAll('\\', '/');
const fixtures = fileURLToPath(new URL('../fixtures', import.meta.url));
const windows = process.platform === 'win32';

const proven = new WeakSet();                                // connections
/** What every stand-in of the collector demands: its token, and only on a connection on which it has proven itself before. On another one it may reach another program. */
export function knowsToken(token, { url, headers, socket }) {
  if (url === '/health') proven.add(socket);
  else if (headers.authorization && !proven.has(socket)) throw new Error(`The token came with ${url} on a connection on which nobody had proven anything`);
  return url === '/health' || headers.authorization === `Bearer ${token}`;
}

/** A small collector that only keeps what it gets. */
export async function startReceiver(events = []) {
  const token = randomUUID();
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', (part) => { body += part; }).on('end', () => {
      if (!knowsToken(token, request)) return response.writeHead(401).end();
      giveProof(token, request, response);
      // Left open, as the real collector does: when it ends, the tool asks again twice a second.
      if (request.url === '/commands') return response.writeHead(200).flushHeaders();
      if (request.url === '/events') events.push(...JSON.parse(body));
      response.end();
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');                           // throws if there is no port left
  return { events, url: `http://127.0.0.1:${server.address().port}`, token,
    stop: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }) };
}

export const watchedEnv = ({ url, token }, root) => ({ NODE_OPTIONS: `--require="${register}"`, BUT_WHY_URL: url, BUT_WHY_TOKEN: token,
  BUT_WHY_ROOT: root, BUT_WHY_RUN: randomUUID(), NEXT_TELEMETRY_DISABLED: '1', CHECKPOINT_DISABLE: '1' });

export async function until(condition, what = 'the condition', ms = allowed(20_000)) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await condition();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Waited ${ms} ms for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Whether a program has ended. One that a signal has ended, as Ctrl+C does on Linux and on a Mac, has no exit code. */
export const hasEnded = ({ exitCode, signalCode }) => exitCode !== null || signalCode !== null;

export async function stopTree(child) {
  if (hasEnded(child)) return;
  const gone = new Promise((resolve) => child.once('exit', resolve));
  if (windows) await endAll(child.pid);
  else try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    await endAll(child.pid);                                 // it was not started with a group of its own
  }
  await gone;
}

/** Starts an app under the tool. It listens on `PORT`, or on `port` if it takes that in another way. `command` is the program and its arguments. */
export async function startApp(command, { cwd = process.cwd(), env = {}, port } = {}) {
  const receiver = await startReceiver();
  port ??= await freePort();
  // Not 127.0.0.1: `next dev` refuses its own socket there, and its pages never come alive.
  const url = `http://localhost:${port}`;
  const output = [];
  const child = spawn(command[0], command.slice(1), { cwd, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...watchedEnv(receiver, cwd), PORT: String(port), ...env } });
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (part) => output.push(part));
  // By its name, because an app may listen on ::1 only or on 127.0.0.1 only: Node tries both.
  const answers = () => new Promise((resolve) => {
    const socket = net.connect(port, 'localhost').on('connect', () => { socket.destroy(); resolve(true); }).on('error', () => resolve(false));
  });
  const stop = async () => {
    await stopTree(child);
    await receiver.stop();
  };
  try {
    await until(async () => {
      if (hasEnded(child)) throw new Error(`The app ended with ${child.exitCode ?? child.signalCode}`);
      return answers();
    }, 'the app', allowed(60_000));
  } catch (error) {
    await stop();
    throw new Error(`${error.message}:\n${output.join('')}`);
  }
  const entry = command.slice(1).find((part) => /\.[cm]?[jt]sx?$/.test(part));
  const site = (file, mark) => {
    const line = readFileSync(path.join(cwd, file), 'utf8').split('\n').findIndex((text) => text.trimEnd().endsWith(`// ${mark}`)) + 1;
    if (!line) throw new Error(`No "// ${mark}" in ${file}`);
    return { file, line };
  };
  /** The error for a request that got no answer: with the state of the app, and with all that it wrote. */
  const noAnswer = async (request, error) => {
    await until(() => hasEnded(child), 'its end', 500).catch(() => {});                  // an app that has fallen is heard of a moment later
    const { exitCode, signalCode } = child, state = hasEnded(child) ? `has ended with ${exitCode ?? signalCode}` : 'still runs';
    return new Error(`${request} got no answer (${error.cause?.code ?? error.message}). The app ${state} and wrote:\n${output.join('')}`, { cause: error });
  };
  return {
    url, events: receiver.events, output, site, noAnswer,
    lineOf: (name) => site(entry, name).line,
    async get(address, options) {
      const response = await fetch(url + address, options).catch(async (error) => { throw await noAnswer(address, error); });
      return { id: new URL(address, 'http://a').searchParams.get('id'), requestId: response.headers.get('x-but-why-request'),
        status: response.status, body: await response.text() };
    },
    stop,
  };
}

/** Runs a script, by its path from test/fixtures/, and returns the JSON it prints, with the tool or without it. The tool's events go into `events`.
 * A script that reads its input to the end stays until `enough()` is true. */
export async function runScript(file, { watch = false, env = {}, events = [], enough = () => true } = {}) {
  const receiver = watch ? await startReceiver(events) : null;
  try {
    const script = promisify(execFile)(process.execPath, [path.resolve(fixtures, file)],
      { env: { ...process.env, ...(receiver ? watchedEnv(receiver, process.cwd()) : {}), ...env }, maxBuffer: 1 << 28 });
    until(enough).catch(() => {}).then(() => script.child.stdin.end());
    return JSON.parse((await script).stdout);
  } finally {
    await receiver?.stop();
  }
}
