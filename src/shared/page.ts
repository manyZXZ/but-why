// What the script in a page and the tool's own part of the server have in common.

/**
 * The tool's answers to a page begin with it: by the time a page asks, the app may run without the tool. JSON allows the white space.
 * A header would not do: a server in front of the app may drop one that it does not know.
 */
export const MARK = ' \t \t\n';

/** The ports that go without saying. */
export const PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };

/** A `Host` as a browser writes it, without such a port. A server in front of the app may add it. */
export function hostAt(protocol: string, host: string): string {
  const [name, port] = host.split(/:(?=\d+$)/);
  return port && port === PORTS[protocol] ? name! : host;
}
