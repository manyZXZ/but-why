import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { cp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandLine } from '../dist/command/run.js';
import { stopTree, until } from './support/app.mjs';
import { pressCtrlC, startInTerminal } from './support/console.mjs';
import { freePort, startPostgres } from './support/postgres.mjs';

const windows = process.platform === 'win32';
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const cli = path.join(dist, 'cli.js');
const pgModule = import.meta.resolve('pg');

/** A project in a folder of its own, with a temp folder of its own, so that no other collector is found. */
async function project(t, files = {}, name = 'app') {
  const home = mkdtempSync(path.join(os.tmpdir(), 'bw-cli-'));
  const [folder, temp] = [path.join(home, name), path.join(home, 'temp')];
  const running = [];
  t.after(async () => {
    await Promise.all(running.map(stopTree));
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  mkdirSync(temp);
  for (const [file, content] of Object.entries({ 'package.json': {}, ...files })) {
    mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    writeFileSync(path.join(folder, file), typeof content === 'string' ? content : JSON.stringify(content));
  }
  const environment = (env) => ({ ...process.env, NODE_OPTIONS: '', NODE_ENV: '', TEMP: temp, TMP: temp, TMPDIR: temp, LC_ALL: 'en_US.UTF-8',
    NEXT_TELEMETRY_DISABLED: '1', CHECKPOINT_DISABLE: '1', ...env });
  const follow = (child) => {
    running.push(child);
    const terminal = { child, out: '', err: '', code: null };
    child.stdout.setEncoding('utf8').on('data', (part) => { terminal.out += part; });
    child.stderr.setEncoding('utf8').on('data', (part) => { terminal.err += part; });
    terminal.ended = new Promise((resolve) => child.on('close', (code) => { terminal.code = code; resolve(code); }));
    /** The tool's own lines. */
    terminal.lines = () => terminal.err.split(/\r?\n/).filter((line) => line.startsWith('but-why: ')).map((line) => line.slice(9));
    /** What the app printed after \`word\`, for example the port behind "listening". */
    terminal.said = (word) => until(() => {
      const found = new RegExp(`^${word} (.*)$`, 'm').exec(terminal.out);
      if (!found && terminal.code !== null) throw new Error(`Ended with ${terminal.code}:\n${terminal.out}${terminal.err}`);
      return found?.[1].trim();
    }, word);
    return terminal;
  };
  const entry = path.join(temp, `but-why-${os.userInfo().username}.json`);
  return {
    folder, temp, entry,
    collector: () => JSON.parse(readFileSync(entry, 'utf8')),
    line: (file, mark) => readFileSync(path.join(folder, file), 'utf8').split('\n').findIndex((text) => text.endsWith(`// ${mark}`)) + 1,
    /** Runs the command in a terminal. `patience`: instead of the 30 seconds it waits before it says what it did not see. */
    run(args, { env = {}, patience, command = cli, before = '' } = {}) {
      const start = patience ? ['-e', `${before} import(${JSON.stringify(new URL('../dist/cli.js', import.meta.url).href)})
        .then(async ({ main }) => process.exit(await main(process.argv.slice(1), process.env, ${patience})))`, '--'] : [command];
      return follow(spawn(process.execPath, [...start, ...args], { cwd: folder, env: environment(env), detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] }));
    },
    type: (line) => follow(startInTerminal(line, { cwd: folder, env: environment({}) })),
  };
}

/** The collector of another terminal: only keeps what it gets. `tell` answers the command that asks what is watched. */
async function otherTerminal(t, { entry }) {
  const token = randomUUID();
  const events = [];
  const streams = [];
  const server = http.createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) return response.writeHead(401).end();
    if (request.url.startsWith('/watching')) streams.push(response);
    if (request.url.startsWith('/watching') || request.url === '/commands') return response.writeHead(200).flushHeaders();
    let body = '';
    request.setEncoding('utf8').on('data', (part) => { body += part; }).on('end', () => {
      if (request.url === '/events') events.push(...JSON.parse(body));
      response.end();
    });
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  writeFileSync(entry, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token, pid: process.pid }));
  const tell = async (...heard) => {
    await until(() => streams.length, 'the command to listen');
    for (const [name, known] of heard) streams[0].write(`${JSON.stringify({ name, known })}\n`);
  };
  return { events, tell };
}

const server = (answer, before = '') => `import http from 'node:http';
${before}
http.createServer(async (request, response) => {
  ${answer}
}).listen(Number(process.env.PORT ?? 0), '127.0.0.1', function () { console.log('listening ' + this.address().port); });
`;
const page = `response.setHeader('content-type', 'text/html').end('<!doctype html><head></head><b>Coins</b>');`;
const answers = (port) => new Promise((resolve) => {
  const socket = net.connect(port, '127.0.0.1').on('connect', () => { socket.destroy(); resolve(true); }).on('error', () => resolve(false));
});

const isAlive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** The number of a process that has ended. */
async function deadPid() {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => child.on('exit', resolve));
  return child.pid;
}

describe('but-why', { concurrency: 4 }, () => {
  test('without a command: the usage and exit code 1', async (t) => {
    const app = await project(t);
    for (const args of [[], ['--help']]) {
      const terminal = app.run(args);
      assert.equal(await terminal.ended, 1);
      assert.equal(terminal.err, 'Usage: but-why <command>, for example: but-why npm run dev\n');
      assert.equal(terminal.out, '');
    }
  });

  test('gives the exit code of the command and leaves no file', async (t) => {
    const app = await project(t);
    assert.equal(await app.run(['node', '-e', 'process.exit(7)']).ended, 7);
    assert.deepEqual(readdirSync(app.temp).filter((name) => name.startsWith('but-why')), []);
  });

  test('a command that does not exist', async (t) => {
    const terminal = (await project(t)).run(['no-such-program', 'x']);
    assert.notEqual(await terminal.ended, 0);
    assert.match(terminal.err, /no-such-program/);
  });

  test('arguments arrive as they were given, also through a batch file', async (t) => {
    const odd = ['two words', 'say "hi"', 'back\\slash\\', 'dir with space\\', '100%', '%PATH%', 'a&b|c>d<e', '^', '"&echo x', '(x)', '', 'x;y,z=1', '*?', 'Çağrı', '--flag=a b'];
    const print = 'print.cjs';
    const app = await project(t, { [print]: 'console.log("args " + JSON.stringify(process.argv.slice(2)))',
      'shim.cmd': '@node "%~dp0print.cjs" %*\r\n', 'sub dir/shim.cmd': '@node "%~dp0..\\print.cjs" %*\r\n' });
    const commands = windows ? [['node', print], ['shim'], ['./shim.cmd'], ['sub dir/shim'], [process.execPath, print]] : [['node', print]];
    const PATH = app.folder + path.delimiter + process.env.PATH;
    await Promise.all(commands.map(async (command) => {
      const terminal = app.run([...command, ...odd], { env: { PATH } });
      assert.deepEqual(JSON.parse(await terminal.said('args')), odd, command.join(' '));
    }));
    // Plain words stay as they are: some programs, cmd.exe among them, do not take "/c" for /c.
    assert.equal(commandLine('npm', ['run', 'dev', '--', '--port=3000', '/c'], process.env), 'npm run dev -- --port=3000 /c');
  });

  test('NODE_OPTIONS of the user stay', async (t) => {
    const app = await project(t);
    const terminal = app.run(['node', '-e', 'console.log("options " + process.env.NODE_OPTIONS); console.log("limit " + v8.getHeapStatistics().heap_size_limit / 2 ** 20)'],
      { env: { NODE_OPTIONS: '--max-old-space-size=512' } });
    assert.match(await terminal.said('options'), /^--require="[^"\\]+\/dist\/preload\/register\.cjs" --max-old-space-size=512$/);
    assert.ok(Number(await terminal.said('limit')) < 700);
  });

  test('every process gets the address of the collector, the root and an id of this run', async (t) => {
    const app = await project(t, { '.git/HEAD': '', 'packages/web/package.json': {} });
    const print = 'console.log("env " + JSON.stringify(process.env)); setInterval(() => {}, 1000)';
    const [first, second] = [app.run(['node', '-e', print]), app.run(['node', '-e', print], { env: {} })];
    const [a, b] = [JSON.parse(await first.said('env')), JSON.parse(await second.said('env'))];
    const { url, token, pid } = app.collector();
    for (const env of [a, b]) {
      assert.deepEqual([env.BUT_WHY_URL, env.BUT_WHY_TOKEN, env.BUT_WHY_FILE, env.BUT_WHY_ROOT], [url, token, app.entry, app.folder]);
      assert.match(env.BUT_WHY_RUN, /^[\da-f-]{36}$/);
    }
    assert.notEqual(a.BUT_WHY_RUN, b.BUT_WHY_RUN);
    assert.ok([first.child.pid, second.child.pid].includes(pid));
    if (!windows) assert.equal(statSync(app.entry).mode & 0o777, 0o600);
  });

  test('the root is the git root above, or the folder itself', async (t) => {
    const app = await project(t, { '.git/HEAD': '', 'packages/web/package.json': {} });
    const inside = await project(t);
    const print = ['node', '-e', 'console.log("root " + process.env.BUT_WHY_ROOT)'];
    const web = app.run(['node', '-e', `process.chdir('packages/web'); console.log(require('node:child_process').execFileSync(process.execPath, [${JSON.stringify(cli)}, ...${JSON.stringify(print)}], { encoding: 'utf8' }))`]);
    assert.equal(await web.said('root'), app.folder);
    assert.equal(await inside.run(print).said('root'), inside.folder);
  });

  const stay = ['node', '-e', 'console.log("collector " + process.env.BUT_WHY_URL); setInterval(() => {}, 1000)'];

  test('commands that start at the same moment share one collector, also when a dead one left its file', async (t) => {
    for (const old of [null, { url: `http://127.0.0.1:${await freePort()}`, token: 'x', pid: await deadPid() }, 'half a fi']) {
      const app = await project(t);
      if (old) writeFileSync(app.entry, typeof old === 'string' ? old : JSON.stringify(old));
      const terminals = Array.from({ length: 4 }, () => app.run(stay));
      const urls = await Promise.all(terminals.map((terminal) => terminal.said('collector')));
      assert.deepEqual(urls, Array(4).fill(app.collector().url));
      assert.equal(terminals.filter(({ child }) => child.pid === app.collector().pid).length, 1);
      assert.deepEqual(readdirSync(app.temp).filter((name) => name.startsWith('but-why')), [path.basename(app.entry)]);
      await Promise.all(terminals.map(({ child }) => stopTree(child)));
    }
  });

  test('a collector that hangs is asked for 2 seconds, then replaced', async (t) => {
    const app = await project(t);
    const hanging = http.createServer(() => {}).listen(0, '127.0.0.1');
    t.after(() => { hanging.close(); hanging.closeAllConnections(); });
    await new Promise((resolve) => hanging.once('listening', resolve));
    const url = `http://127.0.0.1:${hanging.address().port}`;
    writeFileSync(app.entry, JSON.stringify({ url, token: 'x', pid: process.pid }));
    const start = Date.now();
    assert.notEqual(await app.run(stay).said('collector'), url);
    const waited = Date.now() - start;
    assert.ok(waited > 2_000 && waited < 4_000, `${waited} ms`);
  });

  test('a program that took over the port of a dead collector is not one', async (t) => {
    const app = await project(t);
    const { events } = await otherTerminal(t, app);
    writeFileSync(app.entry, JSON.stringify({ ...app.collector(), token: 'wrong', pid: await deadPid() }));
    const url = await app.run(stay).said('collector');
    assert.equal(url, app.collector().url);
    assert.deepEqual(events, []);
  });

  test('the terminal with the collector closes: another one starts its own within 2 seconds', async (t) => {
    const app = await project(t);
    const first = app.run(stay);
    await first.said('collector');
    const others = [app.run(stay), app.run(stay)];
    await Promise.all(others.map((terminal) => terminal.said('collector')));
    const before = app.collector();
    assert.equal(before.pid, first.child.pid);
    const start = Date.now();
    await stopTree(first.child);                             // as when its window is closed: nothing is tidied up
    const now = await until(() => {
      const found = existsSync(app.entry) && readFileSync(app.entry, 'utf8');
      return found && JSON.parse(found).pid !== before.pid && JSON.parse(found);
    }, 'a new collector');
    assert.ok(Date.now() - start < 2_000, `${Date.now() - start} ms`);
    assert.ok(others.some(({ child }) => child.pid === now.pid));
    const answer = await fetch(`${now.url}/health`, { headers: { authorization: `Bearer ${now.token}` } });
    assert.equal(answer.status, 200);
  });

  test('Ctrl+C ends every process of the app, and the terminal does not have to answer anything', async (t) => {
    const app = await project(t, { 'package.json': { scripts: { dev: 'node server.mjs' } },
      'server.mjs': server('response.end();', 'import { fork } from "node:child_process"; import { writeFileSync } from "node:fs";\nif (process.argv[2]) { setInterval(() => {}, 1000); } else console.log("pids " + process.pid + " " + fork("server.mjs", ["child"]).pid);') });
    const terminal = app.type(`node "${cli}" npm run dev`);
    const port = Number(await terminal.said('listening'));
    const pids = (await terminal.said('pids')).split(' ').map(Number);
    assert.equal(await answers(port), true);
    await pressCtrlC(terminal.child);
    await until(() => terminal.code !== null, 'the end of the command', 10_000);
    await until(() => !pids.some(isAlive), 'the end of the app', 5_000);
    assert.equal(await answers(port), false);
    assert.equal(existsSync(app.entry), false);
  });

  const wait = ['node', '-e', 'setInterval(() => {}, 1000)'];

  test('says what is watched and what is not, every line once, in the language of the terminal', async (t) => {
    const packages = { dependencies: { pg: '8', '@prisma/client': '7', react: '19' }, devDependencies: { mongodb: '6', 'drizzle-orm': '1' } };
    for (const [language, lines] of [
      ['tr_TR.UTF-8', ['izlenecek: pg, Drizzle, Prisma', 'mongodb izlenmiyor', 'pg 8.23.1 izleniyor', 'Prisma izlenmiyor', 'HTTPS (HTTP/2) sunucusu izlenmiyor']],
      ['en_US.UTF-8', ['will watch: pg, Drizzle, Prisma', 'mongodb is not watched', 'pg 8.23.1 is watched', 'Prisma is not watched', 'the HTTPS (HTTP/2) server is not watched']],
    ]) {
      const app = await project(t, { 'package.json': packages });
      const { tell } = await otherTerminal(t, app);
      const terminal = app.run(wait, { env: { LC_ALL: language } });
      await tell(['pg 8.23.1', true], ['http', true], ['mongodb', false], ['pg 8.23.1', true], ['Prisma', false], ['http2', false]);
      await until(() => terminal.lines().length >= lines.length, 'the lines');
      assert.deepEqual(terminal.lines(), lines);
      assert.equal(terminal.out, '');
    }
  });

  test('nothing to say about a project without these packages, or with a broken package.json', async (t) => {
    for (const content of [{ dependencies: { react: '19' } }, 'not json']) {
      const terminal = (await project(t, { 'package.json': content })).run(['node', '-e', '']);
      await terminal.ended;
      assert.deepEqual(terminal.lines(), []);
    }
  });

  test('no server was seen: one line; an HTTP/2 server counts as seen', async (t) => {
    const app = await project(t);
    const { tell } = await otherTerminal(t, app);
    const unseen = app.run(wait, { patience: 300, env: { LC_ALL: 'tr_TR.UTF-8' } });
    await until(() => unseen.lines().length, 'the line');
    assert.deepEqual(unseen.lines(), ["sunucuyu göremedim; package.json NODE_OPTIONS'ı yeniden yazıyor olabilir"]);
    await tell(['request', true]);
    await stopTree(unseen.child);

    const other = await project(t);
    const collector = await otherTerminal(t, other);
    const seen = other.run(wait, { patience: 1_000 });
    await collector.tell(['http2', false]);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.deepEqual(seen.lines(), ['the HTTPS (HTTP/2) server is not watched']);
  });

  test('a library of the project without a query some time after the first page', async (t) => {
    const app = await project(t, { 'package.json': { dependencies: { 'drizzle-orm': '1', '@prisma/client': '7' } } });
    const { tell } = await otherTerminal(t, app);
    const terminal = app.run(wait, { patience: 500, env: { LC_ALL: 'tr_TR.UTF-8' } });
    await tell(['http', true], ['Drizzle query', true], ['request', true], ['request', true]);
    await until(() => terminal.lines().length > 1, 'the line');
    assert.deepEqual(terminal.lines(), ['izlenecek: Drizzle, Prisma', 'Prisma projede var, henüz bir sorgusunu görmedim']);
  });

  test('the tool cannot start: one line, and the command runs as without it', async (t) => {
    const app = await project(t);
    await cp(dist, path.join(app.temp, 'dist'), { recursive: true, filter: (file) => path.basename(file) !== 'collector' });
    writeFileSync(path.join(app.temp, 'package.json'), '{ "type": "module" }');
    const terminal = app.run(['node', '-e', 'console.log("options " + JSON.stringify(process.env.NODE_OPTIONS)); process.exit(3)'], { command: path.join(app.temp, 'dist/cli.js') });
    assert.equal(await terminal.ended, 3);
    assert.equal(await terminal.said('options'), '""');
    assert.equal(terminal.lines().length, 1);
    assert.match(terminal.lines()[0], /^switched off, your app goes on without it \(/);
  });

  test('an error of the tool while the app runs: one line, and the app goes on', async (t) => {
    const app = await project(t, { 'server.mjs': server('response.end("fine");') });
    const terminal = app.run(['node', 'server.mjs'], { patience: 60_000, before: 'setTimeout(() => { throw new Error("broken"); }, 700); setTimeout(() => { throw new Error("again"); }, 800);' });
    const port = Number(await terminal.said('listening'));
    await until(() => terminal.lines().length, 'the line');
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'fine');
    await until(() => !existsSync(app.entry), 'the end of the collector');
    assert.deepEqual(terminal.lines(), ['switched off, your app goes on without it (broken)']);
    assert.equal(terminal.code, null);
  });
});
