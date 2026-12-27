// Opens the shop of the README with the built tool, to try it by hand: npm run build && node scripts/demo.mjs
// It brings its own Postgres and its own copy of the example; Ctrl+C stops both and removes them.
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopTree, until } from '../test/support/app.mjs';
import { freePort, startPostgres } from '../test/support/postgres.mjs';
import { makeFixture } from './fixture.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const pageFiles = fileURLToPath(new URL('./readme-page/', import.meta.url));
const windows = process.platform === 'win32';

console.log('Preparing the shop; the first time takes a minute or two.');
const work = await mkdtemp(path.join(os.tmpdir(), 'bw-demo-'));
let app, postgres, child, stopped = false;

async function stop() {
  if (stopped) return;
  stopped = true;
  if (child) await stopTree(child);
  await postgres?.stop();
  for (const folder of [app, work]) if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  process.exit(0);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => void stop());

try {
  app = await makeFixture('next/drizzle', 'next7');
  await cp(path.join(pageFiles, 'app'), path.join(app, 'app'), { recursive: true });
  // The purchase takes 1.5 s between reading and writing, as a payment would: time enough for the daily reward to get lost.
  const page = path.join(app, 'app/client/page.tsx');
  await writeFile(page, (await readFile(page, 'utf8')).replace("post('/api/buy')", "post('/api/buy?wait=1500')"));
  postgres = await startPostgres();
  await postgres.sql(await readFile(path.join(app, 'schema.sql'), 'utf8') + await readFile(path.join(pageFiles, 'items.sql'), 'utf8'));
  const port = Number(process.env.PORT) || await freePort();
  const url = `http://localhost:${port}`;
  child = spawn(process.execPath, [cli, 'npm', 'run', 'dev'], { cwd: app, detached: !windows, stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, TEMP: work, TMP: work, TMPDIR: work, PORT: String(port), DATABASE_URL: postgres.url, NEXT_TELEMETRY_DISABLED: '1' } });
  child.on('exit', () => void stop());
  for (const route of ['/client', '/api/me', '/api/items', '/api/buy', '/api/daily']) {
    await until(() => fetch(url + route).then(() => true, () => false), route, 120_000);
  }
  console.log(`\nReady: ${url}/client\n  1. Click "Buy", and "Daily reward" within a second.\n  2. Hold Alt and click the number of coins.\nCtrl+C stops it.\n`);
} catch (error) {
  console.error(error);
  await stop();
}
