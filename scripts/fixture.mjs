import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const sources = fileURLToPath(new URL('../fixtures/', import.meta.url));
export const cache = path.join(realpathSync.native(os.tmpdir()), 'but-why-fixtures');   // Windows can write it short, and Vite and Next.js name files by where they really are

const next = (prisma, extra = {}) => ({
  next: '16.5.3', react: '19.3.1', 'react-dom': '19.3.1', pg: '8.23.1', 'drizzle-orm': '0.45.4',
  prisma, '@prisma/client': prisma, ...extra,
  typescript: '5.9.3', '@types/node': '22.19.0', '@types/react': '19.3.0', '@types/react-dom': '19.2.0', '@types/pg': '8.15.0',
});
const vite = (react, extra) => ({ vite: '8.4.6', '@vitejs/plugin-react': '6.4.0', react, 'react-dom': react, pg: '8.23.1', tsx: '4.23.16', ...extra });

const web = { pg: '8.23.1', postgres: '4.4.0', 'better-sqlite3': '13.2.0', mysql2: '3.27.0' };

const mongo = (mongoose, mongodb) => ({
  mongoose, mongodb, fastify: '5.12.10', typescript: '5.9.3', 'ts-node': '10.9.2', 'tsconfig-paths': '4.2.0', '@types/node': '22.19.0', concurrently: '10.1.0',
  vite: '8.4.6', svelte: '5.63.0', '@sveltejs/vite-plugin-svelte': '7.4.0', react: '19.3.1', 'react-dom': '19.3.1', '@vitejs/plugin-react': '6.4.0',
});

export const sets = {
  nextdb: { next: '16.5.3', react: '19.3.1', 'react-dom': '19.3.1', postgres: '4.4.0', mysql2: '3.27.0', 'better-sqlite3': '13.2.0',
    mongodb: '7.9.0', mongoose: '9.13.7', 'drizzle-orm': '0.45.4', typescript: '5.9.3', '@types/node': '22.19.0', '@types/react': '19.3.0', '@types/react-dom': '19.2.0' },
  next5: next('5.22.0'),
  next6: next('6.19.3'),
  next7: next('7.10.1', { '@prisma/adapter-pg': '7.10.1' }),
  vite18: vite('18.3.1', { express: '5.3.0', typescript: '5.9.3', 'ts-node': '10.9.2',
    '@types/express': '5.0.3', '@types/node': '22.19.0', '@types/pg': '8.15.0' }),
  vite19: vite('19.3.1', { fastify: '5.12.10', hono: '5.0.6', '@hono/node-server': '2.2.0' }),
  express: { express: '5.3.0', ...web },
  sveltekit: { '@sveltejs/kit': '3.7.0', '@sveltejs/vite-plugin-svelte': '7.4.0', svelte: '5.63.0', vite: '8.4.6', ...web },
  nuxt: { nuxt: '4.7.1', vue: '3.5.48', ...web },
  astro: { astro: '7.5.3', '@astrojs/node': '11.2.2', ...web },
  supabase: { '@supabase/supabase-js': '2.121.0', '@vitejs/plugin-react': '6.4.0', react: '19.3.1', 'react-dom': '19.3.1', vite: '8.4.6' },
  mongoose9: mongo('9.13.7', '7.9.0'),
  mongoose8: mongo('8.24.15', '6.20.0'),
};

const run = (command, args, options) => promisify(execFile)(command, args, { maxBuffer: 1 << 26, ...options }).catch((error) => {
  throw new Error(`${command} ${args.join(' ')} failed:\n${error.stdout ?? ''}${error.stderr ?? error.message}`);
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/**
 * Marks the packages of a set as just read. Windows writes that down once an hour for each file, and `node --watch` takes it for a change:
 * the first app of the hour that reads them would start a second time right after its first answer.
 */
export async function readNow(set) {
  const packages = await readdir(path.join(cache, set, 'node_modules'), { recursive: true, withFileTypes: true }).catch(() => []);       // none yet: then they are new
  await Promise.all(packages.filter((file) => file.isFile() && /\.(?:[cm]?js|json)$/.test(file.name)).map(async (file) => {
    const place = path.join(file.parentPath, file.name);
    await utimes(place, new Date(), (await stat(place)).mtime);
  }));
}

/** Runs `work` while this process alone holds the lock folder of a set. A lock of a dead process is taken over. */
export async function locked(folder, work) {
  const lock = `${folder}.lock`;
  const owner = path.join(lock, 'pid');
  const end = Date.now() + 15 * 60_000;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const pid = Number(await readFile(owner, 'utf8').catch(() => 0));
    const age = Date.now() - (await stat(lock).then((s) => s.mtimeMs, () => Date.now()));
    if (pid ? !alive(pid) : age > 10_000) await rm(lock, { recursive: true, force: true });
    else if (Date.now() > end) throw new Error(`Gave up waiting for ${lock}`);
    else await new Promise((resolve) => setTimeout(resolve, 200));
  }
  try {
    await writeFile(owner, String(process.pid));
    return await work();
  } finally {
    await rm(lock, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function install(folder, dependencies) {
  const done = path.join(folder, 'installed.json');
  const wanted = JSON.stringify(dependencies);
  if ((await readFile(done, 'utf8').catch(() => '')) === wanted) return;
  await rm(folder, { recursive: true, force: true, maxRetries: 5 });
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'package.json'), JSON.stringify({ private: true, dependencies, allowScripts: { 'better-sqlite3': false } }, null, 2));
  // npm is a .cmd file on Windows and needs a shell there.
  await run('npm install --no-audit --no-fund', [], { cwd: folder, shell: true,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', NEXT_TELEMETRY_DISABLED: '1' } });
  await writeFile(done, wanted);
}

const installed = (set) => locked(path.join(cache, set), () => install(path.join(cache, set), sets[set]));

/**
 * Installs these sets, if they are not there yet. For before the tests: on a new machine npm needs minutes for it, which a test with a time limit
 * does not have, and a page that is open meanwhile waits half a minute for the disk.
 */
export async function installSets(...names) {
  await mkdir(cache, { recursive: true });
  await Promise.all(names.map(installed));
}

/**
 * Copies `fixtures/<name>/` (after the `base/` beside it, if there is one) into a fresh folder that resolves
 * the packages of the set, generates its Prisma client and returns the folder.
 */
export async function makeFixture(name, set) {
  if (!sets[set]) throw new Error(`Unknown package set ${set}`);
  const source = path.join(sources, name);
  if (!existsSync(source)) throw new Error(`No example in ${source}`);
  const folder = path.join(cache, set);
  await installSets(set);

  const app = path.join(folder, 'apps', `${name.replaceAll('/', '-')}-${randomUUID().slice(0, 8)}`);
  const base = path.join(source, '..', 'base');
  for (const from of [base, source]) if (existsSync(from)) await cp(from, app, { recursive: true });

  const schema = ['schema.prisma', 'prisma/schema.prisma'].map((file) => path.join(app, file)).find(existsSync);
  // Prisma 5 and 6 copy their engine into the set itself, so one set generates one client at a time.
  if (schema) await locked(folder, () => run(process.execPath, [path.join(folder, 'node_modules/prisma/build/index.js'), 'generate', '--schema', schema],
    { cwd: app, env: { ...process.env, PRISMA_GENERATE_SKIP_AUTOINSTALL: '1', CHECKPOINT_DISABLE: '1' } }));
  return app;
}
