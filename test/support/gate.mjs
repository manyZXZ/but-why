import { once } from 'node:events';
import net from 'node:net';

/** Another way to this Postgres, as a proxy or a tunnel is one. `database`: it leads there, whatever a client asks for. `opened`: how many came. */
export async function startGate(t, url, database = null) {
  const { hostname, port } = new URL(url);
  const gate = { port: 0, opened: 0 };
  const server = net.createServer((client) => {
    gate.opened++;
    const behind = net.connect(Number(port), hostname);
    client.once('data', (startup) => {
      behind.write(database ? asking(startup, database) : startup);
      client.pipe(behind);
    });
    behind.pipe(client);
    for (const [one, other] of [[client, behind], [behind, client]]) one.on('error', () => {}).on('close', () => other.destroy());
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  gate.port = server.address().port;
  return gate;
}

/** The first message of a client begins with its length. */
function asking(startup, database) {
  const message = Buffer.from(startup.toString('latin1').replace(/(?<=\0database\0)[^\0]*/, database), 'latin1');
  message.writeInt32BE(message.length);
  return message;
}
