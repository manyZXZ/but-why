import { once } from 'node:events';
import net from 'node:net';

const GOODBYE = 'X'.charCodeAt();                            // the first of the five bytes of a client's last message
const READY = Buffer.from('Z\0\0\0\x05I');                   // for the first question

/**
 * Another way to this Postgres, as a proxy or a tunnel is one. `database`: it leads there, whatever a client asks for. `opened`: how many came.
 * Of the tool's own connections: `ours` came, `most` were there at once, `cut` ended without a goodbye. One is there until the tool hangs up:
 * Postgres can take most of a second after that to end its side, and only a Prisma 7 client or one of `pg` waits for it. While it is `silent` it takes everybody
 * and never answers, not even a goodbye, as a database that hangs. `mute`: only the tool gets no answer. With 'questions' it is let in, and what it
 * asks then waits for `answer`, as at a pooler that has no connection left. `came` is called for each connection of the tool.
 */
export async function startGate(t, url, database = null) {
  const { hostname, port } = new URL(url);
  const gate = { port: 0, url: '', opened: 0, ours: 0, open: 0, most: 0, cut: 0, silent: false, mute: false, drops: false, came() {}, answer() {
    gate.mute = false;
    for (const goOn of waiting.splice(0)) goOn();
  } };
  const ignored = new Set(), waiting = [];
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    gate.opened++;
    if (gate.silent) return void ignored.add(client.on('error', () => {}));
    const behind = net.connect(Number(port), hostname);
    let first = true, own = false, ready = false;
    client.on('data', (part) => {
      const message = first && database ? asking(part, database) : part;
      first = false;
      if (own && ready && gate.drops) {                      // the next question ends its connection
        gate.drops = false;
        client.end();
        behind.destroy();
      } else if (own && ready && gate.mute === 'questions') waiting.push(() => behind.write(message));
      else behind.write(message);
    }).on('end', () => behind.end());
    behind.on('data', (part) => { ready ||= part.includes(READY); });
    const look = (part) => {                                 // before the startup message, a client may ask for TLS
      if (!part.includes('user\0')) return;
      client.off('data', look);
      if (!part.includes('application_name\0but-why\0')) return;
      gate.ours++;
      gate.came();
      own = true;
      if (gate.mute === true) behind.unpipe(client);
      gate.most = Math.max(gate.most, ++gate.open);
      let last = part;
      const left = () => {
        if (!last) return;
        gate.open--;
        if (last.at(-5) !== GOODBYE) gate.cut++;
        last = null;
      };
      client.on('data', (next) => { last = next; }).once('end', left).once('close', left);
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
