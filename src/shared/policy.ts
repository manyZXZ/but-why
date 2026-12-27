// What the Content-Security-Policies of a page let it do with its own server. Whatever they stop does nothing but write errors into the
// app's console and send reports. Several policies are separated by commas, as in the header, and every one of them has to agree.

/** For each policy the sources of the first of these rules that it has, `*` if it has none of them. */
const sourcesOf = (policies: string, names: string[]): string[][] => policies.toLowerCase().split(',').map((policy) => {
  const rules = policy.split(';').map((rule) => rule.trim().split(/\s+/));
  return names.map((name) => rules.find(([rule]) => rule === name)?.slice(1)).find(Boolean) ?? ['*'];
});

/** Whether a source is the server at `origin`. Without a port it means the usual one, and `http:` covers `https:` too. */
function covers(source: string, origin: string): boolean {
  const [, protocol = '', name = '', port = ''] = /^(\w+:)\/\/(.*?)(?::(\d+))?$/.exec(origin) ?? [];
  if (["'self'", '*', 'http:', protocol].includes(source)) return true;
  const [, scheme = protocol, server = '', itsPort = ''] = /^(?:(\w+:)\/\/)?([^/:]+)(?::(\d+|\*))?\/?$/.exec(source) ?? [];
  return (scheme === 'http:' || scheme === protocol) && (itsPort === '*' || itsPort === port)
    && (server === '*' || server === name || (server.startsWith('*.') && name.endsWith(server.slice(1))));
}

/** Whether a page of this origin may send requests to its own server. */
export function mayAsk(policies: string, origin: string): boolean {
  return sourcesOf(policies, ['connect-src', 'default-src']).every((sources) => sources.some((source) => covers(source, origin)));
}

/** Whether it may run a script of its own server, and stays a page of that server: in a sandbox it can be one of nobody. */
export function mayRun(policies: string, origin: string): boolean {
  return sourcesOf(policies, ['sandbox']).every((rights) => rights.includes('*') || ['allow-scripts', 'allow-same-origin'].every((right) => rights.includes(right)))
    && sourcesOf(policies, ['script-src-elem', 'script-src', 'default-src']).every((sources) => sources.some((source) => source.startsWith("'nonce-"))
      || (!sources.includes("'strict-dynamic'") && sources.some((source) => covers(source, origin))));
}
