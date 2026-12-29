import { realpathSync } from 'node:fs';
import os from 'node:os';

/**
 * The temporary folder under its real name. Windows can write it short (`C:\Users\RUNNER~1`), and on a Mac a link leads to it. Vite and Next.js
 * name files by where they really are, so an app that is started under the other name does not look like the place of its own files.
 */
export const temporary = realpathSync.native(os.tmpdir());
