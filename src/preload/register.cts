// Every Node process of the app loads this file, also one that is too old for the tool. So it is written for Node 12, and
// loads nothing before the check.
const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
const { BUT_WHY_URL, BUT_WHY_TOKEN, BUT_WHY_RUN, NODE_ENV } = process.env;

if ((major > 22 || (major === 22 && minor >= 15)) && process.features.require_module) {
  if (!require('node:worker_threads').isInternalThread) require('./register.js');
} else if (BUT_WHY_URL && BUT_WHY_TOKEN && NODE_ENV !== 'production') {
  // The command says it in the terminal, once for all processes. The app does not wait for this.
  // As in proof.ts: another program may have the port by now, so the token goes out only after the proof, on the same connection.
  const { createHmac, randomBytes } = require('crypto'), question = randomBytes(16).toString('hex');
  const proof = createHmac('sha256', BUT_WHY_TOKEN).update(question).digest('hex'), { host, port } = new URL(BUT_WHY_URL);
  const text = JSON.stringify([{ t: 'watching', name: `Node ${process.versions.node}`, known: false }]);
  const socket: import('net').Socket = require('net').connect(Number(port), '127.0.0.1');
  socket.unref().on('error', () => {}).once('data', (answer) => {
    if (!answer.includes(proof)) socket.destroy();
    else socket.end(`POST /events HTTP/1.1\r\nhost: ${host}\r\nauthorization: Bearer ${BUT_WHY_TOKEN}\r\nx-but-why-run: ${BUT_WHY_RUN}\r\ncontent-length: ${text.length}\r\n\r\n${text}`);
  }).write(`GET /health HTTP/1.1\r\nhost: ${host}\r\nx-but-why-question: ${question}\r\n\r\n`);
}
