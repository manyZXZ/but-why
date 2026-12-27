// Loads what is not a plain JavaScript file on disk, and what cannot be loaded. Prints what the app gets.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const loads = {
  'import json': () => import('../../../package.json', { with: { type: 'json' } }).then((module) => module.default.name),
  'require json': () => require('../../../package.json').name,
  'import builtin': () => import('node:path').then((module) => typeof module.join),
  'require builtin': () => typeof require('node:path').join,
  'import data': () => import('data:text/javascript,export default 7').then((module) => module.default),
  'import TypeScript': () => import('./typed.ts').then((module) => module.default),
  'import same file again': () => import('./typed.ts?again').then((module) => module.default),
  'import missing': () => import('./missing.mjs'),
  'require missing': () => require('./missing.cjs'),
  'import broken': () => import('./broken.txt'),
  'require broken': () => require('./broken.txt'),
};
for (const [name, load] of Object.entries(loads)) {
  try {
    console.log(name, JSON.stringify(await load()));
  } catch (error) {
    console.log(name, error.name, error.code, error.message);
  }
}
