// Puts the page's script into one file, dist/overlay.js. `platform: 'browser'` refuses every import from `node:`.
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

await build({
  absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
  entryPoints: ['src/overlay/main.ts'],
  outfile: 'dist/overlay.js',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  charset: 'utf8',
  logLevel: 'warning',
});
