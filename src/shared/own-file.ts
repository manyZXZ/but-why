import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';

/** Whether a file with this owner belongs to somebody else than `user`. Windows has no such numbers, and each user a temp folder of their own. */
export function isForeign({ uid }: { uid: number }, user: number | undefined): boolean {
  return user !== undefined && uid !== user;
}

/**
 * The text of a file, if it belongs to the user of this process. Where all users share one temp folder, somebody else may have
 * put it there to get this app's data.
 */
export function readOwnFile(file: string): string {
  const open = openSync(file, 'r');
  try {
    if (isForeign(fstatSync(open), process.getuid?.())) throw new Error(`${file} belongs to another user`);
    return readFileSync(open, 'utf8');
  } finally {
    closeSync(open);
  }
}
