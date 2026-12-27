// What a CommonJS entry sees of itself, and whether the tool is there.
const { id, parent, children, loaded, paths, filename } = module;
process.stdout.write(JSON.stringify({ tool: typeof globalThis.__BUT_WHY__, own: { id, parent, children: children.length, loaded, paths, filename,
  isMain: require.main === module, isMainInProcess: process.mainModule === module, argv: process.argv.slice(1), execArgv: process.execArgv } }));
