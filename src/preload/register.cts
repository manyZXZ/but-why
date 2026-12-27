// Every Node process of the app loads this file, also one that is too old for the tool. So it is written for Node 12, and
// loads nothing before the check.
const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
const { BUT_WHY_URL, BUT_WHY_TOKEN, BUT_WHY_RUN, NODE_ENV } = process.env;

if ((major > 22 || (major === 22 && minor >= 15)) && process.features.require_module) {
  if (!require('node:worker_threads').isInternalThread) require('./register.js');
} else if (BUT_WHY_URL && NODE_ENV !== 'production') {
  // The command says it in the terminal, once for all processes. The app does not wait for this.
  const headers = { authorization: `Bearer ${BUT_WHY_TOKEN}`, 'x-but-why-run': `${BUT_WHY_RUN}` };
  require('http').request(`${BUT_WHY_URL}/events`, { method: 'POST', agent: false, headers })
    .on('error', () => {}).on('socket', (socket: import('net').Socket) => socket.unref())
    .end(JSON.stringify([{ t: 'watching', name: `Node ${process.versions.node}`, known: false }]));
}
