import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Collector } from '../collector/server.js';
import { proofOf } from '../shared/proof.js';

export interface Watching { name: string; known: boolean }
interface Place { url: string; token: string; pid: number }
export interface Shared extends Place { file: string; leave(): Promise<void> }

const patience = 2_000;                                      // for a collector whose process lives but does not answer

/**
 * Uses the collector of another terminal, or starts one here. When the other terminal closes, one is started here.
 * `heard` gets what the processes of this run report as watched, also what they reported before a change.
 */
export async function joinCollector(run: string, heard: (event: Watching) => void, failed: (error: unknown) => void): Promise<Shared> {
  const file = path.join(os.tmpdir(), `but-why-${userName()}.json`);
  let own: { collector: Collector; entry: string } | null = null;
  let stream: http.ClientRequest | null = null;
  let left = false;

  const join = async (): Promise<Place> => {
    const end = Date.now() + 5_000;
    for (;;) {
      const other = await findRunning(file);
      if (other) {
        await own?.collector.close();                        // another command was faster
        own = null;
        listen(other);
        return other;
      }
      if (!own) {
        const { startCollector } = await import('../collector/server.js');
        const collector = await startCollector();
        own = { collector, entry: JSON.stringify({ url: collector.url, token: collector.token, pid: process.pid } satisfies Place) };
      }
      try {
        writeFileSync(file, own.entry, { flag: 'wx', mode: 0o600 });
        own.collector.onWatching(run, heard);
        return JSON.parse(own.entry) as Place;
      } catch (error) {
        if (!isBusy(error) || Date.now() > end) throw error;
        await sleep(20);
      }
    }
  };

  /** Hears what the other terminal's collector knows about this run, and notices when it goes away. */
  const listen = (place: Place): void => {
    let over = false;
    const lost = (): void => {
      if (over || left) return;
      over = true;
      joined = sleep(50).then(join).catch((error: unknown) => {
        failed(error);
        return place;
      });
    };
    stream = ask(place, `/watching?run=${run}`, (response) => {
      let rest = '';
      response.setEncoding('utf8').on('data', (part: string) => {
        const lines = (rest + part).split('\n');
        rest = lines.pop()!;
        for (const line of lines) if (line) heard(JSON.parse(line) as Watching);
      });
      response.on('error', () => {}).on('close', lost);
    });
    stream.on('error', lost);
  };

  let joined = join();
  const place = await joined;
  return {
    ...place, file,
    async leave() {
      left = true;
      await joined;
      stream?.destroy();
      if (!own) return;
      discard(file, own.entry);
      await own.collector.close();
    },
  };
}

function userName(): string {
  try {
    return os.userInfo().username;
  } catch {
    return String(process.getuid?.());                       // a container may run under a number that has no name
  }
}

/** The collector that the file names, if it answers. An entry whose collector is gone is removed. */
async function findRunning(file: string): Promise<Place | null> {
  const end = Date.now() + patience;
  for (;;) {
    const entry = read(file);
    if (entry === null) return null;
    const place = parse(entry);                              // null: another command is writing it right now
    const dead = place && !isAlive(place.pid);
    if (place && !dead && await answers(place)) return place;
    if (dead || Date.now() > end) {
      discard(file, entry);
      return null;
    }
    await sleep(50);
  }
}

function read(file: string): string | null {
  let open: number | null = null;
  try {
    open = openSync(file, 'r');
    // Where all users share one temp folder, somebody else may have put it there to get this app's data.
    if (process.getuid && fstatSync(open).uid !== process.getuid()) throw new Error(`${file} belongs to another user`);
    return readFileSync(open, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (isBusy(error)) return '';
    throw error;
  } finally {
    if (open !== null) closeSync(open);
  }
}

function parse(entry: string): Place | null {
  try {
    const place = JSON.parse(entry) as Partial<Place> | null;
    return place?.url && place.token && place.pid ? place as Place : null;
  } catch {
    return null;
  }
}

/** Removes this entry. If another command has replaced it meanwhile, the new one stays. */
function discard(file: string, entry: string): void {
  if (read(file) !== entry) return;
  const aside = `${file}.${randomUUID()}`;
  try {
    renameSync(file, aside);                                 // of several commands only one gets it
    const found = readFileSync(aside, 'utf8');
    unlinkSync(aside);
    if (found !== entry) writeFileSync(file, found, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !isBusy(error)) throw error;
  }
}

/** Whether another command was faster. On Windows a file that somebody opens or removes at this moment gives an error of its own. */
function isBusy(error: unknown): boolean {
  const { code = '' } = error as NodeJS.ErrnoException;
  return code === 'EEXIST' || (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(code));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether the collector itself answers: by now its port may belong to a program that says yes to everything. */
function answers(place: Place): Promise<boolean> {
  return new Promise((resolve) => {
    const request = ask(place, '/health', (response) => {
      text(response).then((answer) => resolve(answer === proofOf(place.token)), () => resolve(false));
    }, AbortSignal.timeout(300));
    request.on('error', () => resolve(false));
  });
}

function ask({ url, token }: Place, address: string, answered: (response: http.IncomingMessage) => void, signal?: AbortSignal): http.ClientRequest {
  return http.get(url + address, { agent: false, headers: { authorization: `Bearer ${token}` }, signal }, answered);
}
