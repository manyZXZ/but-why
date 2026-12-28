// Runs small statements in a loop, as a slow page would, and prints how long that takes in ms.
import Database from 'better-sqlite3';
import { createServer } from 'node:http';

const db = new Database(process.env.DATABASE_FILE ?? ':memory:');
db.pragma('journal_mode = WAL');
db.pragma('synchronous = off');
db.exec('create table if not exists users (id integer primary key, name text, email text, age int)');
const insert = db.prepare('insert into users (name, email, age) values (?, ?, ?)'), get = db.prepare('select * from users where id = ?');
const count = Number(process.env.COUNT ?? 10_000), times = { run: [], get: [] };

function inLoop(kind, step) {
  const start = performance.now();
  for (let i = 0; i < count; i++) step(i);
  times[kind].push(performance.now() - start);
}

// In a request, where the stack is as deep as in an app.
const server = createServer((_request, response) => {
  db.transaction(() => inLoop('run', (i) => insert.run(`name ${i}`, `mail${i}@example.com`, i % 90)))();
  inLoop('get', (i) => get.get(i + 1));
  response.end();
}).listen(0, '127.0.0.1', async () => {
  for (let i = 0; i < 5; i++) await (await fetch(`http://127.0.0.1:${server.address().port}/`)).text();
  const median = (all) => all.sort((a, b) => a - b)[2];
  console.log(JSON.stringify({ run: median(times.run), get: median(times.get) }));
  server.close();
  server.closeAllConnections();
});
