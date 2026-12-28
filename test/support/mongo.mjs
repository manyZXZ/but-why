import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MongoClient } from 'mongodb';
import { freePort } from './postgres.mjs';

const program = path.join(process.env.BUT_WHY_MONGO ?? '', process.platform === 'win32' ? 'mongod.exe' : 'mongod');
/** Why the tests that need a server are left out, or false. BUT_WHY_MONGO: the folder with `mongod`. */
export const noMongo = process.env.BUT_WHY_MONGO && existsSync(program) ? false : 'set BUT_WHY_MONGO to the folder with mongod';

/**
 * A real MongoDB of its own for one test file: a replica set of one, because transactions need one. It only listens on this machine.
 * `isAlone`: no replica set, and nobody gets in without a password.
 */
export async function startMongo({ isAlone = false } = {}) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'bw-mongo-')), port = await freePort();
  const server = spawn(program, ['--dbpath', folder, '--port', port, '--bind_ip', '127.0.0.1', ...(isAlone ? ['--auth'] : ['--replSet', 'rs0', '--oplogSize', '16']), '--wiredTigerCacheSizeGB', '0.25', '--quiet'], { stdio: 'ignore', windowsHide: true });
  const gone = once(server, 'exit'), onExit = () => server.kill();
  process.on('exit', onExit);
  const connect = (user) => new MongoClient(`mongodb://${user}127.0.0.1:${port}/?directConnection=true`, { serverSelectionTimeoutMS: 20_000 }), user = isAlone ? 'app:secret@' : '';
  if (isAlone) {
    const first = connect('');                               // the first user can be made without one
    await first.db('admin').command({ createUser: 'app', pwd: 'secret', roles: ['root'] });
    await first.close();
  }
  const client = connect(user), admin = client.db('admin');
  if (!isAlone) await admin.command({ replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: `127.0.0.1:${port}` }] } });
  while (!(await admin.command({ hello: 1 })).isWritablePrimary) await new Promise((resolve) => { setTimeout(resolve, 20); });
  return {
    /** The address of a database on it. */
    url: (name) => `mongodb://${user}127.0.0.1:${port}/${name}?directConnection=true${isAlone ? '&authSource=admin' : ''}`, port,
    db: (name) => client.db(name),
    async stop() {
      await admin.command({ shutdown: 1, force: true }).catch(() => {});
      await client.close();
      await gone;
      process.off('exit', onExit);
      await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}
