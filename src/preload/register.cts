// Every Node process of the app loads this file, also one that is too old for the tool. So it is written for Node 12, and
// loads nothing before the check.
const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
const { BUT_WHY_URL, BUT_WHY_TOKEN, BUT_WHY_RUN, NODE_ENV } = process.env;

/** As in rules.ts, which only a new Node can load from here. */
const isProduction = (name = ''): boolean => name.trim().toLowerCase() === 'production';

/** Tells the command why this process is not watched. It says so in the terminal, once for all processes. The app does not wait for this. */
const tell = (name: string): void => {
  if (!BUT_WHY_URL || !BUT_WHY_TOKEN) return;
  // As in proof.ts: another program may have the port by now, so the token goes out only after the proof, on the same connection.
  const { createHmac, randomBytes } = require('crypto'), question = randomBytes(16).toString('hex');
  const proof = createHmac('sha256', BUT_WHY_TOKEN).update(question).digest('hex'), { host, port } = new URL(BUT_WHY_URL);
  const text = JSON.stringify([{ t: 'watching', name, known: false }]);
  const socket: import('net').Socket = require('net').connect(Number(port), '127.0.0.1');
  socket.unref().on('error', () => {}).once('data', (answer) => {
    if (!answer.includes(proof)) socket.destroy();
    else socket.end(`POST /events HTTP/1.1\r\nhost: ${host}\r\nauthorization: Bearer ${BUT_WHY_TOKEN}\r\nx-but-why-run: ${BUT_WHY_RUN}\r\ncontent-length: ${text.length}\r\n\r\n${text}`);
  }).write(`GET /health HTTP/1.1\r\nhost: ${host}\r\nx-but-why-question: ${question}\r\n\r\n`);
};

if ((major > 22 || (major === 22 && minor >= 15)) && process.features.require_module) {
  if (!require('node:worker_threads').isInternalThread) {
    require('./register.js');
    // In production the tool does nothing in here. Only a process that opens a server says so: a script next to the app may well be production.
    const { subscribe, unsubscribe } = require('node:diagnostics_channel'), opened = 'tracing:net.server.listen:asyncEnd';
    const look = (): void => {
      if (!isProduction(process.env.NODE_ENV)) return;
      unsubscribe(opened, look);
      // `next start` and `vite preview` become production after their start. The tool was on until then, and says itself that it is off.
      tell(isProduction(NODE_ENV) ? 'production' : 'switched off');
    };
    subscribe(opened, look);
  }
} else tell(`Node ${process.versions.node}`);
