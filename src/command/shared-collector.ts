import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Collector } from '../collector/server.js';
import { ownFolder, readOwnFile } from '../shared/own-file.js';
import { askForProof } from '../shared/proof.js';

export interface Watching { name: string; known: boolean }
interface Place { url: string; token: string; pid: number }
export interface Shared extends Place { file: string; leave(): Promise<void> }

const UNCLEAR = 2_000;                                       // ms for an entry that is half written, or where something else answers
const SILENT = 10_000;                                       // ms for a collector that says nothing: on a busy machine it may take that long

/**
 * Uses the collector of another terminal, or starts one here. When the other terminal closes, one is started here.
 * Only commands of the same version share one: an older collector may misread what the app reports.
 * `heard` gets what the processes of this run report as watched, also what they reported before a change.
 */
export async function joinCollector(run: string, heard: (event: Watching) => void, failed: (error: unknown) => void): Promise<Shared> {
  const file = entryFile();
  let own: { collector: Collector; entry: string } | null = null;
  let stream: http.ClientRequest | null = null;
  let left = false;

  const join = async (): Promise<Place> => {
    let end = 0;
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
        // Not from the start: on a busy machine it alone takes seconds to start a collector, and the faster one may be slow to answer.
        end ||= Date.now() + SILENT + 5_000;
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
    const proof = askForProof(place.token), headers = { ...proof.headers, authorization: `Bearer ${place.token}` };
    stream = http.get(`${place.url}/watching?run=${run}`, { agent: false, headers }, (response) => {
      if (!proof.isIn(response)) response.destroy();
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

const entryFile = (): string => path.join(ownFolder(), `but-why-${userName()}-${ownVersion()}.json`);

/** Puts a question to the collector that runs now. Null: none runs. Who only asks leaves every entry as it is, also one whose collector is gone. */
export async function askShared(address: string, body: unknown): Promise<unknown> {
  const entry = read(entryFile()), place = entry ? parse(entry) : null;
  if (!place || !isAlive(place.pid) || await answerOf(place) !== 'yes') return null;
  const proof = askForProof(place.token), headers = { ...proof.headers, authorization: `Bearer ${place.token}` };
  return new Promise((resolve, reject) => {
    http.request(place.url + address, { method: 'POST', agent: false, headers, signal: AbortSignal.timeout(2 * SILENT) }, (response) => {
      if (!proof.isIn(response)) return void response.destroy(new Error('another program answered'));
      let text = '';
      response.setEncoding('utf8').on('data', (part: string) => { text += part; }).on('error', reject).on('end', () => {
        try {
          const answer = JSON.parse(text) as { error?: string };
          if (answer.error === undefined) resolve(answer);
          else reject(new Error(answer.error));
        } catch {
          reject(new Error(`status ${response.statusCode}`));
        }
      });
    }).on('error', reject).end(JSON.stringify(body));
  });
}

export const ownVersion = (): string => JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

function userName(): string {
  try {
    return os.userInfo().username;
  } catch {
    return String(process.getuid?.());                       // a container may run under a number that has no name
  }
}

/** The collector that the file names, if it answers. An entry whose collector is gone is removed. */
async function findRunning(file: string): Promise<Place | null> {
  const end = Date.now() + UNCLEAR;
  for (;;) {
    const entry = read(file);
    if (entry === null) return null;
    const place = parse(entry);                              // null: another command is writing it right now
    const gone = place && !isAlive(place.pid), answer = place && !gone ? await answerOf(place) : 'unclear';
    if (answer === 'yes') return place;
    if (gone || answer === 'silent' || Date.now() > end) {
      discard(file, entry);
      return null;
    }
    await sleep(50);
  }
}

function read(file: string): string | null {
  try {
    return readOwnFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (isBusy(error)) return '';
    throw error;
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

/** Whether the collector itself answers: by now its port may belong to a program that says yes to everything. That one does not get the token. */
function answerOf({ url, token }: Place): Promise<'yes' | 'unclear' | 'silent'> {
  const { headers, isIn } = askForProof(token), signal = AbortSignal.timeout(SILENT);
  return new Promise((resolve) => {
    http.get(`${url}/health`, { agent: false, headers, signal }, (response) => {
      response.on('error', () => {}).resume();
      resolve(isIn(response) ? 'yes' : 'unclear');
    }).on('error', () => resolve(signal.aborted ? 'silent' : 'unclear'));
  });
}
