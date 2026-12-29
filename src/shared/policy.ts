// What the Content-Security-Policies of a page let it do with its own server. Whatever they stop does nothing but write errors into the
// app's console and send reports. Several policies are separated by commas, as in the header, and every one of them has to agree.
import { PORTS } from './page.js';

/** For each policy the sources of the first of these rules that it has, `*` if it has none of them. Capital letters count in a nonce only. */
const sourcesOf = (policies: string, names: string[]): string[][] => policies.split(',').map((policy) => {
  const rules = policy.split(';').map((rule) => rule.trim().split(/\s+/).map((word) => (/^'nonce-/i.test(word) ? word : word.toLowerCase())));
  return names.map((name) => rules.find(([rule]) => rule === name)?.slice(1)).find(Boolean) ?? ['*'];
});

const noncesOf = (sources: string[]): string[] => sources.flatMap((source) => /^'nonce-([\w+/=-]+)'$/i.exec(source)?.[1] ?? []);

/** Whether a source is the server at `origin`. Without a port it means the usual one. `http:` covers `https:` too, with a port only the usual one. */
function covers(source: string, origin: string): boolean {
  const [, protocol = '', name = '', port = ''] = /^(\w+:)\/\/(.*?)(?::(\d+))?$/.exec(origin) ?? [];
  if (["'self'", '*', 'http:', protocol].includes(source)) return true;
  const [, scheme = protocol, server = '', itsPort = ''] = /^(?:(\w+:)\/\/)?([^/:]+)(?::(\d+|\*))?\/?$/.exec(source) ?? [];
  const here = port || PORTS[protocol]!, there = itsPort || PORTS[scheme]!;
  const ports = scheme === protocol ? ['*', here] : here === '443' ? ['*', '80', '443'] : ['*'];
  return (scheme === protocol || scheme === 'http:') && ports.includes(there)
    && (server === '*' || server === name || (server.startsWith('*.') && name.endsWith(server.slice(1))));
}

/** Whether a page of this origin may send requests to its own server. */
export function mayAsk(policies: string, origin: string): boolean {
  return sourcesOf(policies, ['connect-src', 'default-src']).every((sources) => sources.some((source) => covers(source, origin)));
}

/** Whether it may also send them to this other server. */
export function mayReach(policies: string, address: string): boolean {
  return sourcesOf(policies, ['connect-src', 'default-src']).every((sources) => sources.some((source) => source !== "'self'" && covers(source, address)));
}

/**
 * The nonce with which a page of this origin runs a script of its own server, '' if it needs none. Null: it runs none, or it is in a
 * sandbox and no page of that server any more.
 */
export function nonceFor(policies: string, origin: string): string | null {
  const needed = ['allow-scripts', 'allow-same-origin'];
  if (sourcesOf(policies, ['sandbox']).some((rights) => !rights.includes('*') && !needed.every((right) => rights.includes(right)))) return null;
  const rules = sourcesOf(policies, ['script-src-elem', 'script-src', 'default-src']);
  const byAddress = (sources: string[]): boolean => !sources.includes("'strict-dynamic'") && sources.some((source) => covers(source, origin));
  return [...noncesOf(rules.flat()), ''].find((nonce) => rules.every((sources) => byAddress(sources) || noncesOf(sources).includes(nonce))) ?? null;
}
