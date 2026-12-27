seen.users.push({ file: __filename, before: seen.sources.filter(({ file }) => file === __filename).map(({ source }) => source) });
