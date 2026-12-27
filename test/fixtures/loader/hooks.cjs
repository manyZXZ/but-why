// Loaded first with --require, as the tool itself is. Collects what the loader reports and what the added code calls.
const { realpathSync } = require('node:fs');
const { pathToFileURL } = require('node:url');

// Node's own thread for module hooks runs --require files too.
if (!require('node:worker_threads').isInternalThread) {
  const { installLoader, receiveTexts } = require('../../../dist/preload/loader.js');
  const seen = globalThis.seen = { calls: [], loaded: [], sources: [], users: [] };
  if (!process.env.NO_TOOL) globalThis.__BUT_WHY__ = {
    pgClient: (Client) => { seen.calls.push(`pgClient ${Client.name}`); },
    pgPool: (Pool) => { seen.calls.push(`pgPool ${Pool.name}`); },
    born: () => { seen.calls.push('born'); },
    run: (query, execute) => { seen.calls.push('run'); return execute(); },
  };
  installLoader({
    loaded: (info) => { seen.loaded.push(info); },
    source: (file, source) => { seen.sources.push({ file, source }); },
  });

  globalThis.textsOf = (file) => {
    receiveTexts();
    return seen.sources.filter((given) => given.file === file).map(({ source }) => source);
  };

  globalThis.runQuery = async (QueryPromise) => {
    class Query extends QueryPromise {
      execute() { seen.calls.push('execute'); return Promise.resolve('rows'); }
    }
    seen.result = await new Query();
  };

  // Reports about imported files are messages on older Node versions. Messages keep their order: once the file loaded
  // last is reported, a second report about an earlier file would be here too.
  globalThis.finish = async () => {
    const last = realpathSync('node_modules/drizzle-orm/pg-core/query-builders/select.js');
    await import(pathToFileURL(last));
    const deadline = Date.now() + 10_000;
    while (!seen.loaded.some(({ file }) => file === last)) {
      if (Date.now() > deadline) throw new Error('the last file was not reported');
      await new Promise((resolve) => setImmediate(resolve));
    }
    console.log(JSON.stringify(seen));
  };
}
