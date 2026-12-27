// Loads the compiled app in DIST, with `require` or `import`. Its module `leaf` asks the database in the moment it is
// loaded. With CHANGE its files change on the disk just before that.
const { writeFileSync } = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const pg = require('pg');

const [entry, leaf] = ['entry.mjs', 'leaf.mjs'].map((name) => path.join(process.env.DIST, name));
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
globalThis.app = {
  pool,
  change() {
    if (!process.env.CHANGE) return;
    writeFileSync(leaf, '// newer');
    writeFileSync(`${leaf}.map`, '{"version":3,"sources":[],"names":[],"mappings":""}');
  },
};

(async () => {
  const { asked } = process.env.HOW === 'require' ? require(entry) : await import(pathToFileURL(entry).href);
  process.stdout.write(JSON.stringify((await asked).rows));
  await pool.end();
})();
