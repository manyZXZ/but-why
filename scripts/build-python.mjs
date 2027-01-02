// Copies the Python side to dist/python, without what Python has written beside it.
import { cp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [from, to] = ['../src/python', '../dist/python'].map((folder) => fileURLToPath(new URL(folder, import.meta.url)));
await rm(to, { recursive: true, force: true, maxRetries: 5 });
await cp(from, to, { recursive: true, filter: (file) => path.basename(file) !== '__pycache__' });
