// An app that stops in a debugger while the answer to the tool's question is on its way.
import pg from 'pg';
import { askPg } from '../../../dist/preload/reader.js';

const { query } = pg.Client.prototype;
pg.Client.prototype.query = function (...args) {
  const answer = query.apply(this, args);
  if (String(args[0]?.text).startsWith('select coins')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
  return answer;
};
const alive = setInterval(() => {}, 1_000);                   // the tool's connection does not hold a process
await askPg(new pg.Client(process.env.DATABASE_URL))('select coins::text from users', []).catch(() => {});
clearInterval(alive);
