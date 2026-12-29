import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { installSets } from '../../scripts/fixture.mjs';
import { until } from '../support/app.mjs';
import { prepareExample } from '../support/example.mjs';
import { startPostgres } from '../support/postgres.mjs';
import { allowed } from '../support/speed.mjs';

const nextApp = ({ start }, options) => start(['npm', 'run', 'dev'], options);
/** The API and the web server in a terminal each. */
async function viteApp({ folder, start }, options) {
  const vite = path.join(folder, '../../node_modules/vite/bin/vite.js'), api = await start(['npm', 'run', 'dev'], options);
  const web = await start((port) => [process.execPath, vite, '--port', String(port), '--strictPort'],
    { ...options, env: { API_URL: api.url.replace('localhost', '127.0.0.1') } });
  return { url: web.url, get output() { return [...api.output, ...web.output]; }, stop: () => Promise.all([web.stop(), api.stop()]) };
}

const examples = [
  { name: 'scenarios/prisma7', set: 'next7', open: nextApp, watched: ['pg', 'Drizzle', 'Prisma 7'] },
  { name: 'scenarios/prisma6', set: 'next6', open: nextApp, watched: ['pg', 'Drizzle', 'Prisma 6'] },
  { name: 'scenarios/prisma5', set: 'next5', open: nextApp, watched: ['pg', 'Drizzle', 'Prisma 5'] },
  { name: 'next/drizzle', set: 'next7', open: nextApp, watched: ['pg', 'Drizzle'] },
  { name: 'next/prisma7', set: 'next7', open: nextApp, watched: ['Prisma 7'] },
  { name: 'next/prisma6', set: 'next6', open: nextApp, watched: ['Prisma 6'] },
  { name: 'vite/express', set: 'vite18', open: viteApp, watched: ['pg'] },
  { name: 'vite/fastify', set: 'vite19', open: viteApp, watched: ['pg'] },
  { name: 'vite/hono', set: 'vite19', open: viteApp, watched: ['pg'] },
];

/** The app's own test, which knows nothing of the tool: the name and the result of each of its tests. */
async function ownTest(folder, url) {
  const said = await new Promise((resolve) => {
    // With NODE_TEST_CONTEXT it would report to this test's own runner and print nothing.
    execFile(process.execPath, ['--test-reporter=tap', 'app.test.mjs'], { cwd: folder, timeout: allowed(180_000),
      env: { ...process.env, NODE_OPTIONS: '', NODE_TEST_CONTEXT: undefined, APP_URL: url } }, (error, stdout, stderr) => resolve(stdout + stderr));
  });
  return { said, results: [...said.matchAll(/^(ok|not ok) \d+ - (.*)$/gm)].map(([, result, name]) => `${result}: ${name}`) };
}

let postgres;
before(() => installSets(...new Set(examples.map(({ set }) => set))));
before(async () => { postgres = await startPostgres(); });
after(() => postgres?.stop());

describe('an app behaves the same with npx but-why in front of its command', { concurrency: 2 }, () => {
  for (const { name, set, open, watched } of examples) test(name, { timeout: allowed(400_000) }, async (t) => {
    const example = await prepareExample(name, set, postgres);
    t.after(example.stop);
    const [tables, tests] = await Promise.all(['schema.sql', 'app.test.mjs'].map((file) => readFile(path.join(example.folder, file), 'utf8')));
    const isNamed = (library, lines) => lines.some((line) => new RegExp(`^but-why: watching: .*\\b${library}\\b`).test(line));
    const run = async (tool) => {
      await example.sql(tables);
      const started = performance.now(), app = await open(example, { tool }), { said, results } = await ownTest(example.folder, app.url);
      const seconds = ((performance.now() - started) / 1000).toFixed(1), lines = () => app.output.join('').match(/^but-why: .*$/gm) ?? [];
      // What is loaded in one moment shares a line, so it comes a second later. The checks below say which one is missing.
      if (tool) await until(() => watched.every((library) => isNamed(library, lines())), 'the lines', allowed(10_000)).catch(() => {});
      await app.stop();
      return { results, seconds, about: `${said}\n${app.output.join('')}`, lines: lines() };
    };
    const alone = await run(false), together = await run(true);
    t.diagnostic(`${name}: start and own test ${alone.seconds} s without the tool, ${together.seconds} s with it`);

    assert.equal(alone.results.length, tests.match(/^test\(/gm).length, alone.about);
    assert.deepEqual(alone.results.filter((result) => !result.startsWith('ok')), [], alone.about);
    assert.deepEqual(together.results, alone.results, together.about);
    // The tool was at work the second time, and only then.
    assert.deepEqual(alone.lines, []);
    assert.ok(together.lines.every((line) => /^but-why: (?:watching|ready): /.test(line)), together.lines.join('\n'));
    for (const library of watched) assert.ok(isNamed(library, together.lines), `${library}: ${together.lines.join('\n')}`);
  });
});
