import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { cp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { commandLine } from '../dist/command/run.js';
import { stopTree, until } from './support/app.mjs';
import { pressCtrlC, startInTerminal } from './support/console.mjs';
import { freePort, startPostgres } from './support/postgres.mjs';
import { noPython, python } from './support/python.mjs';
import { allowed } from './support/speed.mjs';
import { temporary } from './support/temporary.mjs';

const windows = process.platform === 'win32';
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const cli = path.join(dist, 'cli.js');
const pgModule = import.meta.resolve('pg');
const manifestIn = (folder) => JSON.parse(readFileSync(path.join(folder, 'package.json'), 'utf8'));
const repo = path.join(dist, '..'), manifest = manifestIn(repo);

const NO_SERVER = 'I have not seen a Node server yet. If your app runs already, start it with its dev command, outside of a container, and without a script that sets NODE_OPTIONS itself';
const NOTHING = 'I have not seen your app use a database library that I watch yet: pg, postgres.js, mysql2, better-sqlite3, Drizzle on one of these, Prisma on Postgres, MongoDB with its driver or Mongoose, or supabase-js in the browser';
const READY = 'ready: hold Alt on the page and click a value';

/** Runs inside the command: the tool's timers of 30 and of 4 seconds wait until the test says that the time has passed. */
const HOLD = `const held = [], real = setTimeout;
globalThis.setTimeout = (step, ms, ...rest) => (ms === 30_000 || ms === 4_000 ? held.push(step) : real(step, ms, ...rest));
process.on('message', async (count) => {
  while (held.length < count) await new Promise((resolve) => real(resolve, 10));
  for (const step of held.splice(0)) step();
  process.stderr.write('30 seconds later\\n');
});`;

/** A project in a folder of its own, with a temp folder of its own, so that no other collector is found. */
async function project(t, files = {}, name = 'app') {
  const home = mkdtempSync(path.join(temporary, 'bw-cli-'));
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
    terminal.ended = new Promise((resolve) => child.on('close', (code, signal) => { terminal.code = code ?? signal; resolve(code); }));
    /** The tool's own lines. */
    terminal.lines = () => terminal.err.split(/\r?\n/).filter((line) => line.startsWith('but-why: ')).map((line) => line.slice(9));
    /** What the app printed after \`word\`, for example the port behind "listening". */
    terminal.said = (word) => until(() => {
      const found = new RegExp(`^${word} (.*)$`, 'm').exec(terminal.out);
      if (!found && terminal.code !== null) throw new Error(`Ended with ${terminal.code}:\n${terminal.out}${terminal.err}`);
      return found?.[1].trim();
    }, word);
    /** Under HOLD: 30 seconds pass, after the command has begun to wait for so many things. The first is a server, the others are what `Lines` does later. */
    terminal.later = (count = 1) => {
      child.send(count);
      return until(() => terminal.err.includes('30 seconds later'), 'the 30 seconds');
    };
    return terminal;
  };
  const entryOf = (version) => path.join(temp, `but-why-${os.userInfo().username}-${version}.json`);
  return {
    folder, temp, entry: entryOf(manifest.version),
    /** What the file says that the commands of this version share. Null while none of them has written it. */
    collector(version = manifest.version) {
      try {
        return JSON.parse(readFileSync(entryOf(version), 'utf8'));
      } catch {
        return null;
      }
    },
    line: (file, mark) => readFileSync(path.join(folder, file), 'utf8').split('\n').findIndex((text) => text.endsWith(`// ${mark}`)) + 1,
    /** Runs the command in a terminal. `inside`: code that runs in the same process before it. */
    run(args, { env = {}, command = cli, inside } = {}) {
      const start = inside ? ['-e', `${inside}
import(${JSON.stringify(new URL('../dist/cli.js', import.meta.url).href)}).then(async ({ main }) => process.exit(await main(process.argv.slice(1), process.env)));`, '--'] : [command];
      return follow(spawn(process.execPath, [...start, ...args], { cwd: folder, env: environment(env), detached: !windows, stdio: ['ignore', 'pipe', 'pipe', ...(inside ? ['ipc'] : [])] }));
    },
    /** Runs a program without the tool. */
    plain: ([program, ...args], env = {}) => follow(spawn(program, args, { cwd: folder, env: environment(env), detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] })),
    type: (line) => follow(startInTerminal(line, { cwd: folder, env: environment({}) })),
  };
}

/** The tool with all it needs in the node_modules of this folder, as npm puts it there. Gives the file of its command. */
async function install(folder, version = manifest.version) {
  const home = path.join(folder, 'node_modules/but-why');
  await cp(dist, path.join(home, 'dist'), { recursive: true });
  writeFileSync(path.join(home, 'package.json'), JSON.stringify({ ...manifest, version }));
  const needed = ({ dependencies = {} }) => Object.keys(dependencies).flatMap((name) => [name, ...needed(manifestIn(path.join(repo, 'node_modules', name)))]);
  for (const name of needed(manifest)) await cp(path.join(repo, 'node_modules', name), path.join(folder, 'node_modules', name), { recursive: true });
  return path.join(home, 'dist/cli.js');
}

/** What only the collector with this token can answer to the question that comes with a request. */
const proofOf = (token, question) => createHmac('sha256', token).update(question).digest('hex');

/** The collector of another terminal: only keeps what it gets. `tell` answers the command that asks what is watched. `prove`: how it says who it is. */
async function otherTerminal(t, { entry }, prove = (response) => response.end()) {
  const token = randomUUID();
  const events = [];
  const streams = [];
  const server = http.createServer((request, response) => {
    const isHealth = request.url === '/health';
    if (!isHealth && request.headers.authorization !== `Bearer ${token}`) return response.writeHead(401).end();
    const question = request.headers['x-but-why-question'];
    if (question) response.setHeader('x-but-why-proof', proofOf(token, question));
    if (isHealth) return prove(response);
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
  const url = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(entry, JSON.stringify({ url, token, pid: process.pid }));
  const tell = async (...heard) => {
    await until(() => streams.length, 'the command to listen');
    for (const [name, known] of heard) streams[0].write(`${JSON.stringify({ name, known })}\n`);
  };
  return { url, events, tell };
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
  let postgres;
  before(async () => {
    postgres = await startPostgres();
    await postgres.sql('CREATE TABLE users (id text PRIMARY KEY, coins integer)');
    await postgres.sql("INSERT INTO users VALUES ('u1', 50)");
  });
  after(() => postgres.stop());

  test('without a command: the usage. Exit code 0 only for somebody who asked for it, or for the version', async (t) => {
    const app = await project(t), usage = 'Usage: but-why <command>, for example: but-why npm run dev or but-why python manage.py runserver\nFor your AI: but-why mcp, for example: claude mcp add but-why -- npx @dotgist/but-why mcp\n', version = `${manifest.version}\n`;
    for (const [args, ...expected] of [[[], 1, '', usage], [['--port'], 1, '', usage], [['--help'], 0, usage, ''], [['-h'], 0, usage, ''], [['--version'], 0, version, ''], [['-v'], 0, version, '']]) {
      const terminal = app.run(args);
      assert.deepEqual([await terminal.ended, terminal.out, terminal.err], expected, args.join(' '));
    }
  });

  test('a tool in a folder whose name holds the separator of paths says at once that it cannot watch Python from there', async (t) => {
    const folder = mkdtempSync(path.join(os.tmpdir(), 'bw-sep-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const tool = path.join(folder, `a${path.delimiter}b`), app = path.join(folder, 'app');
    await cp(dist, path.join(tool, 'dist'), { recursive: true });
    await cp(path.join(repo, 'package.json'), path.join(tool, 'package.json'));
    symlinkSync(path.join(repo, 'node_modules'), path.join(tool, 'node_modules'), 'junction');
    mkdirSync(app);
    writeFileSync(path.join(app, 'requirements.txt'), 'flask\n');
    const { stderr } = await promisify(execFile)(process.execPath, [path.join(tool, 'dist', 'cli.js'), 'node', '-e', ''], { cwd: app, env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } });
    const line = `but-why: the folder of But Why has a ${path.delimiter} in its path, so I cannot watch Python from there; install it in a folder without one`;
    assert.equal(stderr.trim(), line);
    // A project of both, started as one of Node.
    writeFileSync(path.join(app, 'package.json'), '{}');
    const both = await promisify(execFile)(process.execPath, [path.join(tool, 'dist', 'cli.js'), 'node', '-e', ''], { cwd: app, env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } });
    assert.equal(both.stderr.trim(), line);
  });

  test('`but-why mcp` by hand: it says who starts it, and does not wait for an AI', async (t) => {
    const app = await project(t), terminal = app.type(`"${process.execPath}" "${cli}" mcp`);
    assert.equal(await terminal.ended, 0);
    assert.deepEqual([terminal.out, windows ? terminal.err.trim() : ''], ['', windows ? 'but-why: Your AI starts this command itself. For Claude Code, set it up with: claude mcp add but-why -- npx @dotgist/but-why mcp' : '']);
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

  test('a line break in an argument arrives, or where cmd.exe would cut the command there, nothing is started', async (t) => {
    const app = await project(t);
    const code = 'console.log("args " + JSON.stringify(process.argv.slice(1)));\nprocess.exit(7);';
    for (const [language, line] of [
      ['en_US.UTF-8', 'could not start node (cmd.exe drops everything after a line break in an argument; put that text into a file)'],
      ['tr_TR.UTF-8', 'node açılamadı (cmd.exe bir argümandaki satır sonundan sonrasını atıyor; o metni bir dosyaya koy)'],
    ]) {
      for (const args of [['node', '-e', code, 'after'], ['node', '-e', code.replace('\n', '\r'), 'after']]) {
        const terminal = app.run(args, { env: { LC_ALL: language } });
        assert.equal(await terminal.ended, windows ? 1 : 7);
        assert.equal(terminal.out, windows ? '' : 'args ["after"]\n');
        assert.deepEqual(terminal.lines(), windows ? [line] : []);
      }
    }
  });

  test('NODE_OPTIONS of the user stay', async (t) => {
    const app = await project(t);
    const NODE_OPTIONS = '--max-old-space-size=512';
    const command = ['node', '-e', 'console.log("options " + process.env.NODE_OPTIONS); console.log("limit " + v8.getHeapStatistics().heap_size_limit)'];
    const terminal = app.run(command, { env: { NODE_OPTIONS } });
    assert.match(await terminal.said('options'), /^--require="[^"\\]+\/dist\/preload\/register\.cjs" --max-old-space-size=512$/);
    // Every Node makes another limit of the same number.
    const { stdout } = await promisify(execFile)(command[0], command.slice(1), { env: { ...process.env, NODE_OPTIONS } });
    assert.equal(`limit ${await terminal.said('limit')}`, stdout.trim().split(/\r?\n/).at(-1));

    // A command of another install around this one has put its tool there too. Both would report every query to this one's collector.
    const inside = app.run(['node', cli, ...command], { env: { NODE_OPTIONS }, command: await install(app.folder, '99.0.0') });
    assert.equal(await inside.said('options'), await terminal.said('options'));
  });

  test('PYTHONPATH of the user stays, and an empty part of it, which means the current folder, is neither added nor lost', async (t) => {
    const app = await project(t, { 'mine/dist/python/own.py': '' }), command = await install(app.folder, '99.0.0');
    const print = ['node', '-e', 'console.log("path " + JSON.stringify(process.env.PYTHONPATH))'];
    const side = path.join(dist, 'python'), mine = path.join(app.folder, 'mine/dist/python'), { delimiter } = path;
    for (const [PYTHONPATH, expected] of [[undefined, side], ['', side], [mine, side + delimiter + mine], [delimiter + mine, side + delimiter + delimiter + mine]]) {
      assert.equal(JSON.parse(await app.run(print, { env: { PYTHONPATH } }).said('path')), expected);
      // As with NODE_OPTIONS: a command of another install around this one.
      assert.equal(JSON.parse(await app.run(['node', cli, ...print], { env: { PYTHONPATH }, command }).said('path')), expected);
    }
  });

  test('a tool whose own folder has the sign in its name that parts PYTHONPATH: the variable stays as it is', async (t) => {
    const app = await project(t, {}, `one${path.delimiter}two`), command = await install(app.folder);
    const print = ['node', '-e', 'console.log("path " + process.env.PYTHONPATH + " " + !!process.env.BUT_WHY_URL)'];
    for (const PYTHONPATH of [undefined, 'mine']) assert.equal(await app.run(print, { env: { PYTHONPATH }, command }).said('path'), `${PYTHONPATH} true`);
  });

  test('a Python app loads the tool, also from a folder with a space and Turkish letters', { skip: noPython }, async (t) => {
    const app = await project(t, { 'görünüm.py': "import sys\nprint('loaded', '_but_why.start' in sys.modules, sys.argv[1:] == ['bir iki'])" }, 'Dükkân projem');
    const program = await python('none'), command = await install(app.folder);
    for (const how of [{}, { command }]) assert.equal(await app.run([program, 'görünüm.py', 'bir iki'], how).said('loaded'), 'True True');
  });

  test('a Python that is too old: one line in the language of the terminal', { skip: noPython }, async (t) => {
    const pretends = "import os, sys\nsys.version_info = (3, 10, 4, 'final', 0)\nsys.path.remove(os.path.dirname(__file__))\ndel sys.modules['sitecustomize']\nimport sitecustomize";
    const app = await project(t, { 'old/sitecustomize.py': pretends, 'start.cjs': `require('node:child_process').execFileSync(process.argv[2], ['-c', 'pass'], { stdio: 'inherit',
      env: { ...process.env, PYTHONPATH: require('node:path').resolve('old') + require('node:path').delimiter + process.env.PYTHONPATH } });` });
    for (const [LC_ALL, line] of [['en_US.UTF-8', 'Python 3.10.4 is not watched; I need 3.11 or newer'], ['tr_TR.UTF-8', 'Python 3.10.4 izlenmiyor; bana 3.11 ya da daha yenisi gerek']]) {
      const terminal = app.run(['node', 'start.cjs', await python('none')], { env: { LC_ALL } });
      assert.equal(await terminal.ended, 0, terminal.err);
      assert.deepEqual(terminal.lines(), [line]);
    }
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

  /** Runs in the command: the 10 seconds it waits for an answer last this long. */
  const tenSeconds = (ms) => `const { timeout } = AbortSignal; AbortSignal.timeout = (wait) => timeout.call(AbortSignal, wait === 10_000 ? ${ms} : wait);`;

  test('a collector that is slow to answer, as on a busy machine, is waited for; one that hangs is replaced after 10 seconds', async (t) => {
    const [app, other] = [await project(t), await project(t)];
    const [slow, hanging] = [await otherTerminal(t, app, (response) => setTimeout(() => response.end(), 2_500)), await otherTerminal(t, other, () => {})];
    const [joined, own] = await Promise.all([app.run(stay, { inside: tenSeconds(60_000) }), other.run(stay, { inside: tenSeconds(100) })].map((terminal) => terminal.said('collector')));
    assert.equal(joined, slow.url);
    assert.notEqual(own, hanging.url);
    assert.deepEqual([app.collector().url, other.collector().url], [slow.url, own]);
  });

  test('another command was faster while this one started a collector for 6 seconds: it is joined; a file that can never be written switches the tool off', async (t) => {
    const app = await project(t), { url } = await otherTerminal(t, { entry: path.join(app.folder, 'faster.json') });
    /** Runs in the command: `step` right before it writes its entry, and the clock goes 6 seconds on. */
    const writing = (step) => `const fs = require('node:fs'), { writeFileSync } = fs, { now } = Date;
let later = 0;
Date.now = () => now() + later;
fs.writeFileSync = (file, ...rest) => {
  later += 6_000;
  ${step}
  return writeFileSync(file, ...rest);
};
require('node:module').syncBuiltinESMExports();`;
    const joined = app.run(stay, { inside: writing("if (fs.existsSync('faster.json')) fs.renameSync('faster.json', file);") });
    assert.equal(await joined.said('collector'), url);
    assert.deepEqual(joined.lines(), []);
    await stopTree(joined.child);

    await rm(app.entry);
    const never = app.run(stay, { inside: writing("throw Object.assign(new Error('EPERM: not here'), { code: 'EPERM' });") });
    assert.equal(await never.said('collector'), 'undefined');
    assert.deepEqual(never.lines(), ['switched off, your app goes on without it (EPERM: not here)']);
  });

  for (const [program, answer] of [
    ['gives its page for every address', (response) => response.setHeader('content-type', 'text/html').end('<!doctype html>')],
    ['is a collector with another token', (response) => response.writeHead(401).end()],
    ['repeats what the collector once said', (response) => response.setHeader('x-but-why-proof', proofOf('old', 'an older question')).end()],
  ]) test(`a program that took over the port of a dead collector is not one, even if it ${program}`, async (t) => {
    const asked = [];
    const foreign = http.createServer((request, response) => {
      asked.push([request.method, request.url, request.headers.authorization ?? 'without the token'].join(' '));
      answer(response);
    }).listen(0, '127.0.0.1');
    t.after(() => { foreign.close(); foreign.closeAllConnections(); });
    await new Promise((resolve) => foreign.once('listening', resolve));
    const url = `http://127.0.0.1:${foreign.address().port}`;
    const start = async (pid) => {
      const app = await project(t);
      writeFileSync(app.entry, JSON.stringify({ url, token: 'old', pid }));
      const found = await app.run(stay).said('collector');
      assert.notEqual(found, url);
      assert.equal(found, app.collector().url);
    };
    await start(await deadPid());
    assert.deepEqual(asked, []);
    await start(process.pid);                                // by now another program has the number of that process too
    assert.deepEqual([...new Set(asked)], ['GET /health without the token']);
  });

  // How long a computer takes for these two says nothing about the tool. What must not happen would last for ever here.
  /** Runs in the command: its clock stands still, so a time that it gives a collector never runs out. */
  const STILL = 'Date.now = () => 0;';

  test('the terminal with the collector closes: another one starts its own, and waits for nothing', async (t) => {
    const app = await project(t);
    const first = app.run(stay);
    await first.said('collector');
    const others = [app.run(stay, { inside: STILL }), app.run(stay, { inside: STILL })];
    await Promise.all(others.map((terminal) => terminal.said('collector')));
    const before = app.collector();
    assert.equal(before.pid, first.child.pid);
    await stopTree(first.child);                             // as when its window is closed: nothing is tidied up
    // It never comes if they give the one that is gone time to answer.
    const now = await until(() => {
      const found = app.collector();
      return found && found.pid !== before.pid && found;
    }, 'a new collector');
    assert.ok(others.some(({ child }) => child.pid === now.pid));
    const answer = await fetch(`${now.url}/health`, { headers: { 'x-but-why-question': 'who?' } });
    assert.deepEqual([answer.status, answer.headers.get('x-but-why-proof')], [200, proofOf(now.token, 'who?')]);
  });

  test('the command with the collector ends while another one listens to it: it returns at once, and the other one goes on', async (t) => {
    const app = await project(t, { 'until.cjs': "console.log('collector ' + process.env.BUT_WHY_URL); setInterval(() => { if (require('fs').existsSync('stop')) process.exit(5); }, 20);" });
    const first = app.run(['node', 'until.cjs']);
    await first.said('collector');
    const second = app.run(stay, { inside: STILL });
    await second.said('collector');
    writeFileSync(path.join(app.folder, 'stop'), '');
    await until(() => first.code !== null, 'the end of the command');                    // it never comes if it waits until the other one hangs up
    assert.equal(first.code, 5);
    await until(() => app.collector()?.pid === second.child.pid, 'a new collector');
    assert.deepEqual([...first.lines(), ...second.lines()], []);
  });

  test('Ctrl+C ends every process of the app, and the terminal does not have to answer anything', async (t) => {
    const app = await project(t, { 'package.json': { scripts: { dev: 'node server.mjs' } },
      'server.mjs': server('response.end();', 'import { fork } from "node:child_process"; import { writeFileSync } from "node:fs";\nif (process.argv[2]) { setInterval(() => {}, 1000); } else console.log("pids " + process.pid + " " + fork("server.mjs", ["child"]).pid);') });
    const terminal = app.type(`node "${cli}" npm run dev`);
    const port = Number(await terminal.said('listening'));
    const pids = (await terminal.said('pids')).split(' ').map(Number);
    assert.equal(await answers(port), true);
    await pressCtrlC(terminal.child);
    await until(() => terminal.code !== null, 'the end of the command');                 // it never comes if the terminal asks something
    await until(() => !pids.some(isAlive), 'the end of the app');
    assert.equal(await answers(port), false);
    assert.equal(existsSync(app.entry), false);
  });

  test('two versions of the tool at the same time: one collector for the commands of each, and none disturbs the other', async (t) => {
    const app = await project(t, { 'until.cjs': "console.log('collector ' + process.env.BUT_WHY_URL); setInterval(() => { if (require('fs').existsSync('stop')) process.exit(); }, 20);" });
    const other = '99.0.0', command = await install(app.folder, other);
    const urlsOf = (terminals) => Promise.all(terminals.map((terminal) => terminal.said('collector')));
    const first = [app.run(['node', 'until.cjs']), app.run(stay, { command })], urls = await urlsOf(first);
    assert.notEqual(urls[0], urls[1]);
    const second = [app.run(stay), app.run(stay, { command })];
    assert.deepEqual(await urlsOf(second), urls);
    const [mine, theirs] = [app.collector(), app.collector(other)];
    assert.deepEqual([mine, theirs].map(({ url, pid }) => [url, pid]), urls.map((url, at) => [url, first[at].child.pid]));

    writeFileSync(path.join(app.folder, 'stop'), '');        // the first command ends by itself
    await first[0].ended;
    const next = await until(() => app.collector()?.pid === second[0].child.pid && app.collector(), 'a new collector of this version');
    assert.deepEqual(app.collector(other), theirs);
    await stopTree(first[1].child);                          // and one of the other version is stopped
    await until(() => app.collector(other)?.pid === second[1].child.pid, 'a new collector of the other version');
    assert.deepEqual(app.collector(), next);
    assert.equal((await fetch(`${next.url}/health`, { headers: { 'x-but-why-question': 'who?' } })).headers.get('x-but-why-proof'), proofOf(next.token, 'who?'));
  });

  const wait = ['node', '-e', 'setInterval(() => {}, 1000)'];

  test('says what is watched and what is not, every line once, in the language of the terminal', async (t) => {
    const packages = { dependencies: { pg: '8', '@prisma/client': '7', react: '19' }, devDependencies: { redis: '6', 'drizzle-orm': '1' } };
    for (const [language, lines] of [
      ['tr_TR.UTF-8', ['izlenecek: pg, Drizzle, Prisma; izlemediğim paketler: redis', 'bu Prisma sürümü izlenmiyor', 'HTTPS (HTTP/2) sunucusu izlenmiyor', 'izleniyor: pg 8.23.1']],
      ['en_US.UTF-8', ['will watch: pg, Drizzle, Prisma; packages I do not watch: redis', 'this version of Prisma is not watched', 'the HTTPS (HTTP/2) server is not watched', 'watching: pg 8.23.1']],
    ]) {
      const app = await project(t, { 'package.json': packages });
      const { tell } = await otherTerminal(t, app);
      const terminal = app.run(wait, { env: { LC_ALL: language } });
      await tell(['pg 8.23.1', true], ['http', true], ['redis', false], ['pg 8.23.1', true], ['Prisma', false], ['http2', false]);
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
    const unseen = app.run(wait, { inside: HOLD, env: { LC_ALL: 'tr_TR.UTF-8' } });
    await tell(['pg 8.23.1', true]);
    await until(() => unseen.lines().length, 'a line');
    await unseen.later();
    assert.deepEqual(unseen.lines(), ['izleniyor: pg 8.23.1', "henüz bir Node sunucusu görmedim. Uygulaman çalışıyorsa onu geliştirme komutuyla, container dışında ve NODE_OPTIONS'ı kendi yazan bir script olmadan başlat"]);

    const other = await project(t);
    const collector = await otherTerminal(t, other);
    const seen = other.run(wait, { inside: HOLD });
    await collector.tell(['http2', false]);
    await until(() => seen.lines().length, 'the line');
    await seen.later();
    assert.deepEqual(seen.lines(), ['the HTTPS (HTTP/2) server is not watched']);
  });

  test('a library of the project whose queries do not show up some time after others did', async (t) => {
    const app = await project(t, { 'package.json': { dependencies: { 'drizzle-orm': '1', '@prisma/client': '7' } } });
    const { tell } = await otherTerminal(t, app);
    const terminal = app.run(wait, { inside: HOLD, env: { LC_ALL: 'tr_TR.UTF-8' } });
    await tell(['http', true], ['query', true], ['query', true], ['Drizzle query', true], ['pg 8.23.1', true]);
    await until(() => terminal.lines().length > 1, 'the last of them');
    await terminal.later(2);
    assert.deepEqual(terminal.lines(), ['izlenecek: Drizzle, Prisma', 'izleniyor: pg 8.23.1', 'Prisma projede var, henüz bir sorgusunu görmedim']);
  });

  test('a query in another terminal of the project counts, whichever came first; one of another project does not', async (t) => {
    const query = { db: 'p:1', tx: null, truncated: false, error: null, requestId: null, site: null };
    const sql = { ...query, t: 'sql', text: 'SELECT 1', params: [], fields: [], rows: [], rowCount: 1 };
    const events = { http: { t: 'watching', name: 'http', known: true }, query: { ...sql, via: null, requestId: 'r' }, drizzle: { ...sql, via: 'drizzle' },
      prisma: { ...query, t: 'objects', via: 'prisma', model: 'User', action: 'findMany', args: {}, result: [] } };
    const files = { 'package.json': { dependencies: { 'drizzle-orm': '1', '@prisma/client': '7' } }, 'tell.mjs': `import { existsSync } from 'node:fs';
const events = ${JSON.stringify(events)};
const { BUT_WHY_URL, BUT_WHY_TOKEN, BUT_WHY_RUN, BUT_WHY_ROOT } = process.env;
const headers = { authorization: 'Bearer ' + BUT_WHY_TOKEN, 'x-but-why-run': BUT_WHY_RUN, 'x-but-why-root': encodeURIComponent(BUT_WHY_ROOT), 'x-but-why-process': 'p' };
for (const name of process.argv.slice(2)) {
  while (name === 'go' && !existsSync('go')) await new Promise((resolve) => setTimeout(resolve, 10));
  if (events[name]) await fetch(BUT_WHY_URL + '/events', { method: 'POST', headers, body: JSON.stringify([{ at: 1, ...events[name] }]) });
  console.log(name + ' told');
}
setInterval(() => {}, 1000);` };
    const [app, elsewhere] = [await project(t, files), await project(t, files)];
    const tell = async ({ run }, ...names) => {
      const terminal = run(['node', 'tell.mjs', ...names], { inside: HOLD, env: { TEMP: app.temp, TMP: app.temp, TMPDIR: app.temp } });
      await terminal.said(names.at(names.includes('go') ? 0 : -1));
      return terminal;
    };
    await tell(app, 'http', 'drizzle');
    const pages = await tell(app, 'http', 'go', 'query');
    await tell(app, 'http', 'prisma');
    const other = await tell(elsewhere, 'http', 'query');
    writeFileSync(path.join(app.folder, 'go'), '');
    await pages.later(2);
    await other.later(2);                                    // after everything that the collector told the first project
    const start = 'will watch: Drizzle, Prisma';
    assert.deepEqual(pages.lines(), [start]);
    assert.deepEqual(other.lines(), [start, ...['Drizzle', 'Prisma'].map((name) => `${name} is in the project, but I have not seen a query of it yet`)]);
  });

  test('the tool cannot start: one line, and the command runs as without it', async (t) => {
    const app = await project(t);
    const command = await install(app.folder);
    await rm(path.join(path.dirname(command), 'collector'), { recursive: true });
    const terminal = app.run(['node', '-e', 'console.log("options " + JSON.stringify(process.env.NODE_OPTIONS)); process.exit(3)'], { command });
    assert.equal(await terminal.ended, 3);
    assert.equal(await terminal.said('options'), '""');
    assert.equal(terminal.lines().length, 1);
    assert.match(terminal.lines()[0], /^switched off, your app goes on without it \(/);
  });

  test('an error of the tool while the app runs: one line, and the app goes on', async (t) => {
    const app = await project(t, { 'server.mjs': server('response.end("fine");') });
    const terminal = app.run(['node', 'server.mjs'], { inside: 'process.on("message", (text) => { throw new Error(text); });' });
    const port = Number(await terminal.said('listening'));
    for (const text of ['broken', 'again']) terminal.child.send(text);
    await until(() => terminal.lines().length, 'the line');
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'fine');
    await until(() => !existsSync(app.entry), 'the end of the collector');
    assert.deepEqual(terminal.lines(), ['switched off, your app goes on without it (broken)']);
    assert.equal(terminal.code, null);
  });

  const get = (port, address = '/', options) => fetch(`http://localhost:${port}${address}`, { headers: { 'sec-fetch-dest': 'document' }, ...options });

  test('NODE_ENV=production: a warning, no script and no event', async (t) => {
    const app = await project(t, { 'server.mjs': server(page) });
    const { events } = await otherTerminal(t, app);
    for (const [language, line] of [['tr_TR.UTF-8', 'NODE_ENV production, bu yüzden hiçbir şey izlemiyorum; uygulamanı geliştirme komutuyla başlat, örneğin npm run dev'],
      ['en_US.UTF-8', 'NODE_ENV is production, so I watch nothing; start your app with its dev command, such as npm run dev']]) {
      const terminal = app.run(['node', 'server.mjs'], { env: { NODE_ENV: 'production', LC_ALL: language } });
      const response = await get(await terminal.said('listening'));
      assert.equal(await response.text(), '<!doctype html><head></head><b>Coins</b>');
      assert.equal(response.headers.get('x-but-why-request'), null);
      assert.deepEqual(terminal.lines(), [line]);
      await stopTree(terminal.child);
    }
    assert.deepEqual(events, []);
  });

  test('a script that sets NODE_ENV=production itself: the command says so once the server is there, and does not say that it saw none', async (t) => {
    const set = windows ? 'set NODE_ENV=production&& node server.mjs' : 'NODE_ENV=production node server.mjs';
    const app = await project(t, { 'package.json': { dependencies: { pg: '8' }, scripts: { start: set } }, 'server.mjs': server(page) });
    const terminal = app.run(['npm', 'start'], { inside: HOLD });
    const response = await get(await terminal.said('listening'));
    assert.equal(await response.text(), '<!doctype html><head></head><b>Coins</b>');
    assert.equal(response.headers.get('x-but-why-request'), null);
    await until(() => terminal.lines().length > 1, 'the line');
    await terminal.later();
    assert.deepEqual(terminal.lines(), ['will watch: pg', 'NODE_ENV is production, so I watch nothing; start your app with its dev command, such as npm run dev']);
  });

  test('a process that becomes production: the first request turns the tool off, one line, and none that no server was seen', async (t) => {
    const app = await project(t, { 'server.mjs': server(page, "process.env.NODE_ENV = 'production';") });
    const { events, tell } = await otherTerminal(t, app);
    const terminal = app.run(['node', 'server.mjs'], { inside: HOLD });
    const port = await terminal.said('listening');
    for (let n = 0; n < 3; n += 1) {
      const response = await get(port);
      assert.equal(await response.text(), '<!doctype html><head></head><b>Coins</b>');
      assert.equal(response.headers.get('x-but-why-request'), null);
    }
    await until(() => terminal.lines().length, 'the line');
    const { name, known } = await until(() => events[0], 'the report');
    await tell([name, known], ['Prisma', false]);
    await until(() => terminal.lines().length > 1, 'the last of them');
    await terminal.later();
    assert.deepEqual(terminal.lines(), ['switched off, your app goes on without it (NODE_ENV is production; start it with its dev command, such as npm run dev)', 'this version of Prisma is not watched']);
    assert.deepEqual(events.filter(({ t }) => t !== 'watching'), []);
  });

  const OLD = '--no-experimental-require-module';             // with it a Node cannot load the tool, like one before 22.12
  const older = (version) => `Object.defineProperty(process.versions, 'node', { value: '${version}' });`;

  test('the command runs on a Node that is too old or cannot load the tool: one line, and the app runs as without it', async (t) => {
    const app = await project(t, { 'package.json': { dependencies: { pg: '8', mongodb: '6' } }, 'server.mjs': server(page) });
    for (const [version, language, line, options] of [
      [process.versions.node, 'en_US.UTF-8', 'is not watched, because --no-experimental-require-module or --no-require-module is set; leave it out', { env: { NODE_OPTIONS: OLD } }],
      [process.versions.node, 'tr_TR.UTF-8', 'izlenmiyor, çünkü --no-experimental-require-module ya da --no-require-module verilmiş; onu kaldır', { env: { NODE_OPTIONS: OLD } }],
      ['22.14.0', 'en_US.UTF-8', 'is not watched; I need 22.15 or newer', { inside: older('22.14.0') }],
      ['20.19.4', 'en_US.UTF-8', 'is not watched; I need 22.15 or newer', { inside: older('20.19.4') }],
    ]) {
      const terminal = app.run(['node', 'server.mjs'], { ...options, env: { LC_ALL: language, ...options.env } });
      const response = await get(await terminal.said('listening'));
      assert.equal(await response.text(), '<!doctype html><head></head><b>Coins</b>');
      assert.equal(response.headers.get('x-but-why-request'), null);
      assert.deepEqual(terminal.lines(), [`Node ${version} ${line}`]);
      assert.equal(app.collector(), null);
      await stopTree(terminal.child);
    }
  });

  test('a script starts another Node that is too old: one line for all its processes, and they run as without the tool', async (t) => {
    const app = await project(t, { 'server.mjs': server(page, 'import { fork } from "node:child_process";\nif (!process.argv[2]) fork("server.mjs", ["child"]);'),
      'older.cjs': older('20.19.4'),                         // this one could load the tool, but too much else is missing there
      'start.cjs': "require('child_process').spawn(process.execPath, ['server.mjs'], { stdio: 'inherit', env: { ...process.env, NODE_OPTIONS: process.argv[2] + ' ' + process.env.NODE_OPTIONS } });" });
    for (const [option, version, why] of [[OLD, process.versions.node, ', because --no-experimental-require-module or --no-require-module is set; leave it out'], ['--require=./older.cjs', '20.19.4', '; I need 22.15 or newer']]) {
      const terminal = app.run(['node', 'start.cjs', option], { inside: HOLD });
      const response = await get(await terminal.said('listening'));
      assert.equal(await response.text(), '<!doctype html><head></head><b>Coins</b>');
      assert.equal(response.headers.get('x-but-why-request'), null);
      await until(() => terminal.lines().length, 'the line');
      await until(() => terminal.out.match(/^listening/gm).length === 2, 'both processes');
      await terminal.later();                                // it does not guess why it saw no server
      assert.deepEqual(terminal.lines(), [`Node ${version} is not watched${why}`]);
      await stopTree(terminal.child);
    }
  });

  test('a Node as old as 12 can read the file that every process of the app loads', async () => {
    const code = `require('internal/deps/acorn/acorn/dist/acorn').parse(require('fs').readFileSync(process.argv[1], 'utf8'), { ecmaVersion: 2019 })`;
    await promisify(execFile)(process.execPath, ['--expose-internals', '-e', code, path.join(dist, 'preload/register.cjs')], { env: { ...process.env, NODE_OPTIONS: '' } });
  });

  test('a script in package.json that sets NODE_OPTIONS again: the tool says it did not see the server', async (t) => {
    const set = windows ? 'set NODE_OPTIONS=--no-warnings&& node server.mjs' : 'NODE_OPTIONS=--no-warnings node server.mjs';
    const app = await project(t, { 'package.json': { scripts: { dev: 'node server.mjs', set } }, 'server.mjs': server(page) });
    const [seen, unseen] = [app.run(['npm', 'run', 'dev'], { inside: HOLD }), app.run(['npm', 'run', 'set'], { inside: HOLD })];
    assert.match(await (await get(await seen.said('listening'))).text(), /overlay\.js/);
    assert.doesNotMatch(await (await get(await unseen.said('listening'))).text(), /overlay\.js/);
    await Promise.all([seen.later(2), unseen.later()]);
    assert.deepEqual([seen.lines(), unseen.lines()], [[NOTHING], [NO_SERVER]]);
  });

  test('a library that only a package further down loads is named too, once', async (t) => {
    const app = await project(t, { 'package.json': { dependencies: { ioredis: '8' } },
      'packages/api/node_modules/redis/index.js': 'module.exports = {};', 'packages/api/node_modules/ioredis/index.js': 'module.exports = {};',
      'packages/api/server.cjs': "require('redis'); require('ioredis'); console.log('loaded yes'); setInterval(() => {}, 1000);" });
    const terminal = app.run(['node', '-e', "for (const _ of [1, 2]) child_process.fork('packages/api/server.cjs')"]);
    await terminal.said('loaded');
    await until(() => terminal.lines().length > 1, 'the lines');
    assert.deepEqual(terminal.lines(), ['packages I do not watch: ioredis', 'packages I do not watch: redis']);
  });

  test('an HTTP/2 server, imported by name as Vite does: one line, and it counts as seen', async (t) => {
    const app = await project(t, { 'server.mjs': "import { createSecureServer } from 'node:http2';\nfor (const _ of [1, 2]) createSecureServer({ allowHTTP1: true }).listen(0, '127.0.0.1', () => console.log('listening yes'));" });
    const terminal = app.run(['node', 'server.mjs'], { inside: HOLD });
    await terminal.said('listening');
    await until(() => terminal.lines().length, 'the line');
    await terminal.later();
    assert.deepEqual(terminal.lines(), ['the HTTPS (HTTP/2) server is not watched']);
  });

  /** The API of an app: `users.coins` of u1 is read at /api/me and set at /api/set/<n>. */
  const api = () => server(`if (request.url === '/api/me') {
    const { rows } = await pool.query('SELECT id, coins FROM users WHERE id = $1', ['u1']); // read
    response.setHeader('content-type', 'application/json').end(JSON.stringify(rows[0]));
  } else {
    await pool.query('UPDATE users SET coins = $1 WHERE id = $2', [Number(request.url.split('/').pop()), 'u1']); // write
    response.end();
  }`, `import pg from ${JSON.stringify(pgModule)};
const pool = new pg.Pool({ connectionString: ${JSON.stringify(postgres.url)}, max: 2 });`);

  test('a folder with a space and Turkish letters, the tool in its node_modules: right line, right arguments', async (t) => {
    const app = await project(t, { 'package.json': { scripts: { dev: 'node server.mjs' } } }, 'Çağrı My App');
    writeFileSync(path.join(app.folder, 'server.mjs'), `console.log('args ' + JSON.stringify(process.argv.slice(2)));\n${api()}`);
    const command = await install(app.folder);
    const { events } = await otherTerminal(t, app);
    const terminal = app.run(['npm', 'run', 'dev', '--', 'two words', 'say "hi"'], { command });
    assert.deepEqual(JSON.parse(await terminal.said('args')), ['two words', 'say "hi"']);
    assert.equal((await get(await terminal.said('listening'), '/api/me')).status, 200);
    const sql = await until(() => events.find((event) => event.t === 'sql' && event.text.startsWith('SELECT id')), 'the query');
    assert.deepEqual(sql.site, { file: 'server.mjs', line: app.line('server.mjs', 'read') });
  });

  const web = server(`if (request.url === '/') {
    ${page}
  } else {
    request.pipe(http.request(\`http://127.0.0.1:\${process.env.API}\${request.url}\`, { method: request.method, headers: request.headers }, (answer) => {
      response.writeHead(answer.statusCode, answer.headers);
      answer.pipe(response);
    }));
  }`);
  const idOf = (response) => response.headers.get('x-but-why-request');

  /** The card a page of this server gets for a number that came as JSON with the last of these requests. */
  const cardOf = async (port, requestIds, text) => {
    const shown = { text, locales: ['en-US'], rowHints: [], rival: false, literal: false, cut: false, evidence: [{ from: 'json', requestId: requestIds.at(-1),
      key: 'coins', siblings: { id: 'u1', coins: Number(text) }, distance: 99, row: 'none', passed: false, asProp: false }] };
    const refused = await (await get(port, '/__but-why/api/card', { method: 'POST', body: '{}' })).json();
    if (refused.why !== 'key') return refused;               // there is no collector now
    const key = await (await fetch(`http://127.0.0.1:${refused.port}/key`, { headers: { origin: `http://localhost:${port}` } })).text();
    const response = await get(port, '/__but-why/api/card', { method: 'POST', headers: { 'content-type': 'application/json', 'x-but-why-key': key },
      body: JSON.stringify({ requestIds, shown, label: 'Coins', page: '/', lang: 'en' }) });
    return response.json();
  };

  test('page and API in two terminals, then the first one closes', { timeout: allowed(120_000) }, async (t) => {
    /** From the moment that there is a file "still", the clock of the API stands still. */
    const clock = "import { existsSync } from 'node:fs';\nconst { now } = Date;\nlet end;\nDate.now = () => (end ??= existsSync('still') ? now() : undefined) ?? now();\n";
    const app = await project(t, { 'package.json': { dependencies: { pg: '8' } }, 'web.mjs': web, 'api.mjs': clock + api() });
    const port = await freePort();
    const pages = app.run(['node', 'web.mjs'], { env: { API: String(port) }, inside: HOLD });
    const webPort = await pages.said('listening');
    const apis = app.run(['node', 'api.mjs'], { env: { PORT: String(port) }, inside: HOLD });
    await apis.said('listening');

    const opened = await get(webPort);
    await get(webPort, '/api/set/20', { method: 'POST' });
    const read = await get(webPort, '/api/me');
    assert.deepEqual(await read.json(), { id: 'u1', coins: 20 });
    assert.equal(app.collector().pid, pages.child.pid);
    const write = { file: 'api.mjs', line: app.line('api.mjs', 'write') };
    // Each process sends its own events, so for a moment the read may not belong to the page's request yet.
    const strong = (ask) => until(async () => {
      const found = await ask();
      return found.source?.kind === 'strong' && found.writes.length && found;
    }, 'a strong match with a write');
    const kept = await get(port, '/api/me');                  // a page of the second terminal, which stays open
    const card = await strong(() => cardOf(webPort, [idOf(opened), idOf(read)], '20'));
    assert.deepEqual([card.writes[0].value, card.writes[0].site], [20, write]);
    assert.equal(card.requests[card.writes[0].requestId].path, '/api/set/20');

    await until(() => apis.lines().length > 1, 'the line about `pg`');
    await Promise.all([pages.later(3), apis.later(3)]);
    assert.deepEqual(pages.lines(), ['will watch: pg', READY]);
    assert.deepEqual(apis.lines(), ['will watch: pg', 'watching: pg 8.23.1']);

    writeFileSync(path.join(app.folder, 'still'), '');       // so the 2 seconds that the API looks for the next collector are enough on every computer
    await stopTree(pages.child);
    assert.equal((await cardOf(port, [randomUUID()], '20')).error, undefined);          // a question that comes right then is answered too
    assert.equal(app.collector().pid, apis.child.pid);
    const old = await until(async () => {
      const found = await cardOf(port, [idOf(kept)], '20');
      return found.older && found;
    }, 'a card that says that its page is older than the history');
    assert.match(old.prompt, /\nSource: But Why was started after this page was opened\. Reload the page\.\n/);
    await get(port, '/api/set/30', { method: 'POST' });
    const again = await get(port, '/api/me');
    const later = await strong(() => cardOf(port, [idOf(again)], '30'));
    assert.deepEqual(later.writes.map(({ value, site }) => [value, site]), [[30, write]]);       // the history starts again
    assert.equal((await cardOf(port, [idOf(kept)], '20')).older, true, 'the page is still older after the API has reported again');
    assert.deepEqual(apis.lines(), ['will watch: pg', 'watching: pg 8.23.1']);
  });

  test('the tool in front of only one of two terminals: that one says what is missing', async (t) => {
    const files = { 'package.json': { dependencies: { pg: '8' } }, 'web.mjs': web, 'api.mjs': api() };
    const lines = async (watched) => {
      const app = await project(t, files), port = await freePort();
      const start = (file, env) => (file === watched ? app.run(['node', file], { env, inside: HOLD }) : app.plain(['node', file], env));
      const pages = start('web.mjs', { API: String(port) }), apis = start('api.mjs', { PORT: String(port) });
      const [webPort] = await Promise.all([pages, apis].map((terminal) => terminal.said('listening')));
      await (await get(webPort)).text();
      // As the page does it, through the server that brought it.
      const read = await get(webPort, '/api/me', { headers: { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', referer: `http://localhost:${webPort}/` } });
      assert.equal((await read.json()).id, 'u1');
      const [terminal, timers] = watched === 'web.mjs' ? [pages, 3] : [apis, 4];
      if (terminal === apis) await until(() => terminal.lines().length > 1, 'the line about `pg`');
      await terminal.later(timers);
      return terminal.lines();
    };
    assert.deepEqual(await Promise.all(['web.mjs', 'api.mjs'].map(lines)), [
      ['will watch: pg', 'the data comes from a server that runs without But Why; put npx @dotgist/but-why in front of that command too'],
      ['will watch: pg', 'watching: pg 8.23.1', 'I see requests but no page; put npx @dotgist/but-why in front of the command that opens the page too'],
    ]);
  });
});
