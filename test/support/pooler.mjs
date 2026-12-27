import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { until } from './app.mjs';

/** A pooler without a connection to spare: it lets the tool in like everybody, and then never answers it. `url`: the way through it. */
export async function startPooler(t, url) {
  const { hostname, port } = new URL(url);
  const server = net.createServer((client) => {
    const behind = net.connect(Number(port), hostname);
    let ours = false, ready = false;
    client.on('data', (part) => {
      ours ||= !ready && part.includes('but-why');           // not always in the first message: Prisma's engine asks for TLS before that
      if (!ours || !ready) behind.write(part);
    });
    behind.on('data', (part) => {
      ready ||= part.includes(Buffer.from('Z\0\0\0\x05I'));  // ready for the first query
      client.write(part);
    });
    for (const [one, other] of [[client, behind], [behind, client]]) one.on('error', () => {}).on('close', () => other.destroy());
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return Object.assign(new URL(url), { port: String(server.address().port) }).href;
}

/** For `NODE_OPTIONS`: the clock of the tool, and only that one, runs a hundred times faster. It writes down the waits that are longer than any limit of the tool. */
export const FAST_CLOCK = `--import "data:text/javascript,${`
  import timers from 'node:timers';
  import { syncBuiltinESMExports } from 'node:module';
  const { setTimeout } = timers;
  timers.setTimeout = (run, ms, ...rest) => {
    if (ms > 7000) console.log('waits ' + ms);
    return setTimeout(() => {
      if (ms > 7000) console.log('waited ' + ms);
      run(...rest);
    }, ms / 100);
  };
  syncBuiltinESMExports();`.replaceAll(/\s+/g, '%20')}"`;

/** All waits so far between the attempts of the tool to read this app's database, when the attempt after the first wait of `last` ms is over. */
export async function waitsUntil(app, last) {
  const found = (word) => [...app.output.join('').matchAll(new RegExp(`^${word} (\\d+)$`, 'gm'))].map(([, ms]) => Number(ms));
  await until(() => found('waited').includes(last), `the end of the wait of ${last} ms`);
  const { db } = app.collector.events.find(({ t }) => t === 'sql' || t === 'objects');
  const { error } = await app.collector.ask({ do: 'catalog', db });          // the tool asks one after the other, so this one comes after the attempt
  assert.ok(error);
  return found('waits').filter((ms) => ms <= 60_000);                       // the two minutes are no wait between attempts
}
