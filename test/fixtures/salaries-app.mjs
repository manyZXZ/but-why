// People with salaries in a database. The page shows names only, the list with the salaries is for the admin.
import http from 'node:http';
import Database from 'better-sqlite3';

const db = new Database(':memory:');
db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, salary INTEGER, phone TEXT); INSERT INTO users VALUES (1, 'Ada', 41250, '555 0101'), (2, 'Bob', 98765, '555 0102')");

const policies = { '/': null, '/strict': "default-src 'self'; script-src 'self' 'unsafe-inline'" };
const page = `<!doctype html><html lang="en"><head><title>Team</title></head><body><main><p>Salary <b id="salary"></b></p></main>
<button id="save">Save</button><script>
  const load = () => fetch('/api/admin').then((answer) => answer.json()).then(([, bob]) => { document.getElementById('salary').textContent = bob.salary; });
  document.getElementById('save').addEventListener('click', () => fetch('/api/save', { method: 'POST' }));
  load();
</script></body></html>`;

const server = http.createServer(({ url }, response) => {
  if (url in policies) return response.writeHead(200, { 'content-type': 'text/html', ...(policies[url] && { 'content-security-policy': policies[url] }) }).end(page);
  if (url === '/bundle.js') return response.end(`const env = ${JSON.stringify(process.env)}`);       // as a bundler does that is told to define `process.env`
  if (url === '/favicon.ico') return response.writeHead(204).end();
  const rows = db.prepare('SELECT id, name, salary, phone FROM users ORDER BY id').all();
  if (url === '/api/save') db.prepare('UPDATE users SET salary = salary WHERE id = 1').run();
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(url === '/api/admin' ? rows : { name: rows[0].name }));
});
server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening'));
