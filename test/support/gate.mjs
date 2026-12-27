import { once } from 'node:events';
import net from 'node:net';

const GOODBYE = 'X'.charCodeAt();                            // the first of the five bytes of a client's last message

/**
 * Another way to this Postgres, as a proxy or a tunnel is one. `database`: it leads there, whatever a client asks for. `opened`: how many came.
 * Of the tool's own connections: `ours` came, `most` were there at once, `cut` ended without a goodbye. While it is `silent` it takes everybody
 * and never answers, not even a goodbye, as a database that hangs.
 */
export async function startGate(t, url, database = null) {
  const { hostname, port } = new URL(url);
  const gate = { port: 0, url: '', opened: 0, ours: 0, open: 0, most: 0, cut: 0, silent: false };
  const ignored = new Set();
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    gate.opened++;
    if (gate.silent) return void ignored.add(client.on('error', () => {}));
    const behind = net.connect(Number(port), hostname);
    client.once('data', (startup) => {
      behind.write(database ? asking(startup, database) : startup);
      client.pipe(behind);
    });
    const look = (part) => {                                 // before the startup message, a client may ask for TLS
      if (!part.includes('user\0')) return;
      client.off('data', look);
      if (!part.includes('application_name\0but-why\0')) return;
      gate.ours++;
      gate.most = Math.max(gate.most, ++gate.open);
      let last = part;
      client.on('data', (next) => { last = next; }).once('close', () => {
        gate.open--;
        if (last.at(-5) !== GOODBYE) gate.cut++;
      });
    };
    client.on('data', look);
    behind.pipe(client);
    for (const [one, other] of [[client, behind], [behind, client]]) one.on('error', () => {}).on('close', () => other.destroy());
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    for (const client of ignored) client.destroy();
  });
  gate.port = server.address().port;
  gate.url = Object.assign(new URL(url), { port: String(gate.port) }).href;
  return gate;
}

/** The first message of a client begins with its length. */
function asking(startup, database) {
  const message = Buffer.from(startup.toString('latin1').replace(/(?<=\0database\0)[^\0]*/, database), 'latin1');
  message.writeInt32BE(message.length);
  return message;
}
