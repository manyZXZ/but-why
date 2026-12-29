import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { nodeBinary } from '../../scripts/with-node.mjs';
import { temporary } from '../support/temporary.mjs';
import { allowed } from '../support/speed.mjs';

const version = '22.15.0';
const cache = path.resolve('.cache/node');

// An inner `node --test` that finds this variable takes itself for a part of this run and runs nothing.
const { NODE_TEST_CONTEXT, ...env } = process.env;
const script = path.resolve('scripts/with-node.mjs');
const withNode = (args, options) => promisify(execFile)(process.execPath, [script, ...args],
  { env, timeout: allowed(300_000), ...options });

test('the program of a version comes from .cache/ and is that version', async () => {
  const binary = await nodeBinary(version);
  assert.equal(path.dirname(binary), path.join(cache, version));
  assert.equal((await promisify(execFile)(binary, ['-p', 'process.version'])).stdout.trim(), `v${version}`);
});

test('npm test, the tests it starts and their children run on the chosen version', async (t) => {
  const folder = mkdtempSync(path.join(temporary, 'but-why node '));
  t.after(() => rm(folder, { recursive: true, force: true }));
  writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ private: true, scripts: { test: 'node --test' } }));
  writeFileSync(path.join(folder, 'version.test.mjs'), `
    import test from 'node:test';
    import { execSync } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    test('version', () => writeFileSync('seen.json', JSON.stringify({
      test: process.version, child: execSync('node -v', { encoding: 'utf8' }).trim(), npm: process.env.npm_node_execpath,
    })));
  `);
  await withNode([version, 'npm', 'test'], { cwd: folder });
  // npm sets npm_node_execpath to the program it runs on itself.
  assert.deepEqual(JSON.parse(readFileSync(path.join(folder, 'seen.json'), 'utf8')),
    { test: `v${version}`, child: `v${version}`, npm: await nodeBinary(version) });
});

test('arguments and the exit code pass through', async () => {
  const args = ['a b', 'c"d', '$e %PATH% &f'];
  const { stdout } = await withNode([version, 'node', '-p', 'JSON.stringify(process.argv.slice(1))', ...args]);
  assert.deepEqual(JSON.parse(stdout), args);
  await assert.rejects(withNode([version, 'node', '-e', 'process.exit(3)']), { code: 3 });
  await assert.rejects(withNode([version, 'no-such-command-here']), { code: 1 });
  await assert.rejects(withNode([version]), { code: 2, stderr: /^Usage: / });
});

test('npm is also found when the script itself runs on such a version', async () => {
  const { stdout } = await withNode([version, 'node', script, version, 'npm', '--version']);
  assert.match(stdout, /^\d+\.\d+\.\d+/);
});

test('a version that is not there is an error and leaves nothing behind', async () => {
  const before = readdirSync(cache);      // may hold the folder of a download that is running elsewhere
  await assert.rejects(nodeBinary('22'), /Not a full Node version: 22/);
  await assert.rejects(nodeBinary('../../22.15.0'), /Not a full Node version/);
  await assert.rejects(nodeBinary('22.15.99'), /22\.15\.99/);
  assert.deepEqual(readdirSync(cache).filter((name) => !before.includes(name)), []);
});
