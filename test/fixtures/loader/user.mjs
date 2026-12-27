const file = import.meta.filename;
seen.users.push({ file, before: seen.sources.filter((s) => s.file === file).map(({ source }) => source) });
