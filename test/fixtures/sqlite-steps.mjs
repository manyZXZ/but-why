// A server that runs the text it gets. `own` lives as long as the app.
import http from 'node:http';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';

const require = createRequire(import.meta.url), own = {}, AsyncFunction = (async () => {}).constructor;

http.createServer(async (request, response) => {
  let text = '';
  for await (const part of request) text += part;
  try {
    response.end(JSON.stringify(await new AsyncFunction('Database', 'own', 'require', text)(Database, own, require) ?? null));
  } catch (error) {
    response.writeHead(500).end(error.stack);
  }
}).listen(Number(process.env.PORT), 'localhost');
