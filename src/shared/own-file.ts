import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Whether a file with this owner belongs to somebody else than `user`. Windows has no such numbers, and each user a temp folder of their own. */
export function isForeign({ uid }: { uid: number }, user: number | undefined): boolean {
  return user !== undefined && uid !== user;
}

/**
 * The text of a file, if it belongs to the user of this process. Where all users share one temp folder, somebody else may have
 * put it there to get this app's data.
 */
export function readOwnFile(file: string): string {
  // Not through a link, and without waiting for the other end of a pipe that somebody has put there. Windows knows neither flag.
  const open = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const found = fstatSync(open);
    if (!found.isFile()) throw new Error(`${file} is not a file`);
    if (isForeign(found, process.getuid?.())) throw new Error(`${file} belongs to another user`);
    return readFileSync(open, 'utf8');
  } finally {
    closeSync(open);
  }
}

/**
 * The folder for such a file. On Windows no file tells whose it is: what counts there is who can write into the folder. The usual temporary
 * folder of a user is their own, but `TEMP` may lead to one that all users share.
 */
export function ownFolder(temp = os.tmpdir(), home = os.homedir(), windows = process.platform === 'win32'): string {
  if (!windows) return temp;
  const { relative, isAbsolute, join } = path.win32, way = relative(home, temp);
  if (!way.startsWith('..') && !isAbsolute(way)) return temp;
  const usual = join(home, 'AppData', 'Local', 'Temp');
  return existsSync(usual) ? usual : home;
}
