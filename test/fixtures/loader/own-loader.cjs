// Reads and compiles every file itself, as `tsx` does.
const { readFileSync } = require('node:fs');
const Module = require('node:module');

Module._extensions['.js'] = (module, file) => module._compile(`${readFileSync(file, 'utf8')}\n// compiled`, file);
require('pg');
require('./user.cjs');
finish();
