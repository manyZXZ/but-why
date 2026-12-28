// Gives an AI the same 12 bugs twice: with one sentence, as a person would write it, and with the text that But Why copies.
//   node scripts/compare.mjs prepare <folder>          a clean copy of the example app and a prompt for every run, listed in <folder>/runs.json
//   node scripts/compare.mjs check <folder> <run>...   starts the copies of these runs and tries whether their bug is gone
// Between the two, any AI works in the copy of a run. Needs `npm run build` before.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { prepareExample } from '../test/support/example.mjs';
import { pages } from '../test/support/pages.mjs';
import { visit } from '../test/support/person.mjs';
import { startPostgres } from '../test/support/postgres.mjs';
import { makeFixture } from './fixture.mjs';

const run = promisify(execFile);
const example = ['scenarios/prisma7', 'next7'], tries = 2;
const bugs = pages.filter(({ last, values }) => last || values.some(([, , cause]) => cause));
/** What is wrong on the screen, for those who only see the screen. */
const seen = { K1: '(3)', K2: 'Leeds', K3: 'weekly', K4: 'Not enough points', E1: '7', E2: '3', E3: '€6.40', E4: '€3.20', Y1: '20', Y2: '2', Y3: '16', Y4: '120' };

/** Git in the copy of a run. Its history lies beside the list: with a `.git` in the copy Next.js would not look for its packages above it. */
const gitOf = (out, { run: name, folder }) => (...args) => run('git', [`--git-dir=${path.join(out, 'git', name)}`, `--work-tree=${folder}`,
  '-c', 'user.name=example', '-c', 'user.email=example@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd: folder });

const filesOf = async (folder) => (await readdir(folder, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile() && !/[\\/](generated|\.next)([\\/]|$)/.test(`${entry.parentPath}${path.sep}`)).map((entry) => path.join(entry.parentPath, entry.name));

/** The marks at the ends of lines, `// WRITE:join`, tell the tests which line has the bug. An AI must not see them. */
async function removeMarks(folder) {
  for (const file of await filesOf(folder)) {
    if (!/\.tsx?$/.test(file)) continue;
    const text = await readFile(file, 'utf8'), clean = text.replace(/ ?\/\/ (WRITE|READ):[a-z-]+$/gm, '');
    if (clean !== text) await writeFile(file, clean);
  }
}

/** The text that the button of the tool copies, in Turkish, for every bug: after a person has done on the page what shows it. */
async function promptsOf(postgres) {
  const browser = await chromium.launch({ channel: 'chrome' });
  const made = await prepareExample(...example, postgres);
  try {
    await removeMarks(made.folder);
    const app = { ...made, ...await made.start(['npm', 'run', 'dev']) }, prompts = {};
    await warm(made.folder, app.url);
    for (const page of bugs) {
      // The page stays in English, as the helper expects it. Only the cards are asked for in Turkish. Not with page.route: that switches
      // the browser's cache off, and Next.js then skips its own, which is one of the bugs.
      const inTurkish = (tab) => tab.addInitScript(() => {
        const { fetch } = window;
        window.fetch = (url, options) => fetch(url, /\/__but-why\/api\/(card|last)$/.test(url) ? { ...options, body: JSON.stringify({ ...JSON.parse(options.body), lang: 'tr' }) } : options);
      });
      const { cards, action } = await visit(browser, app, page, inTurkish);
      const at = page.values.findIndex(([text, , cause]) => cause && text === seen[page.no]);
      prompts[page.no] = page.last ? action.prompt : cards[at].card.prompt;
    }
    return prompts;
  } finally {
    await made.stop();
    await browser.close();
  }
}

/** Next.js builds a route when it is asked for first, which would come between two quick clicks. */
async function warm(folder, url) {
  const routes = (await readdir(path.join(folder, 'app/api'), { recursive: true })).filter((file) => path.basename(file) === 'route.ts');
  await Promise.all(routes.map((file) => fetch(`${url}/api/${path.dirname(file).replaceAll('\\', '/').replace(/\[\w+\]/, '1')}`, { method: 'OPTIONS' })));
}

async function prepare(out) {
  await mkdir(out, { recursive: true });
  const postgres = await startPostgres(), runs = [];
  const prompts = await promptsOf(postgres).finally(() => postgres.stop());
  for (const { no, path: address } of bugs) for (const way of ['sentence', 'but-why']) for (let n = 1; n <= tries; n++) {
    const made = await makeFixture(...example), folder = path.join(path.dirname(made), `meeple-cafe-${path.basename(made).slice(-8)}`);
    await rename(made, folder);
    await removeMarks(folder);
    // The tests of the example app hold the right values of the broken pages.
    await rm(path.join(folder, 'app.test.mjs'));
    await writeFile(path.join(folder, '.gitignore'), 'node_modules/\n.next/\ngenerated/\nnext-env.d.ts\n');
    const prompt = way === 'but-why' ? prompts[no] : `${address} sayfasında, ekrandaki "${seen[no]}" yanlış, düzelt.`;
    const one = { run: `${no}-${way}-${n}`, bug: no, way, folder, prompt, checks: [] }, git = gitOf(out, one);
    await mkdir(path.join(out, 'git'), { recursive: true });
    await git('init', '-q');
    await git('add', '-A');
    await git('commit', '-q', '-m', 'first version');
    runs.push(one);
  }
  await writeFile(path.join(out, 'runs.json'), JSON.stringify(runs, null, 2));
  console.log(`${runs.length} runs in ${path.join(out, 'runs.json')}`);
}

/** Starts the app of a run without the tool, on a new database, and runs the test of its bug. In a copy again: Next.js writes files of its own into it. */
async function tryOut(out, one, postgres) {
  const folder = `${one.folder}-check`;
  await cp(one.folder, folder, { recursive: true });
  let app;
  try {
    app = await prepareExample(...example, postgres, { folder });
    // What a person would do after a fix that changes the database: generate the client again and run the new SQL files.
    const { stdout: status } = await gitOf(out, one)('status', '--porcelain', '-uall');
    if (status.includes('schema.prisma')) await run(process.execPath, [path.join(folder, '../../node_modules/prisma/build/index.js'), 'generate'], { cwd: folder });
    for (const [, file] of status.matchAll(/^\?\? (.+\.sql)$/gm)) await app.sql(await readFile(path.join(folder, file), 'utf8'));
    const { url } = await app.start(['npm', 'run', 'dev'], { tool: false });
    await warm(folder, url);
    const test = fileURLToPath(new URL('../fixtures/scenarios/fixed.test.mjs', import.meta.url));
    return await run(process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=^${one.bug} `, test], { env: { ...process.env, APP_URL: url } })
      .then(({ stdout }) => ({ fixed: /^# pass 1$/m.test(stdout), said: '' }), (error) => ({ fixed: false, said: error.stdout }));
  } catch (error) {
    return { fixed: false, said: error.message };
  } finally {
    await app?.stop();
    await rm(folder, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
  }
}

async function check(out, names) {
  const list = path.join(out, 'runs.json'), runs = JSON.parse(await readFile(list, 'utf8')), postgres = await startPostgres();
  const wanted = names.map((name) => runs.find(({ run: one }) => one === name) ?? (() => { throw new Error(`No run ${name}`); })());
  try {
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let one; (one = wanted.shift());) {
        const result = await tryOut(out, one, postgres);
        one.checks.push(result.fixed);
        await writeFile(path.join(out, `${one.run}-${one.checks.length}.txt`), result.said);
        console.log(`${one.run}: ${result.fixed ? 'fixed' : 'still wrong'} in turn ${one.checks.length}`);
      }
    }));
  } finally {
    await postgres.stop();
    await writeFile(list, JSON.stringify(runs, null, 2));
  }
}

const [command, out, ...names] = process.argv.slice(2);
if (command === 'prepare' && out && !existsSync(path.join(out, 'runs.json'))) await prepare(path.resolve(out));
else if (command === 'check' && names.length) await check(path.resolve(out), names);
else {
  console.error('node scripts/compare.mjs prepare <new folder> | check <folder> <run>...');
  process.exitCode = 1;
}
