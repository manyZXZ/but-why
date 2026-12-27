// A plain Node server that does all its work in the events of a request: it reads the body, writes it to the database and answers.
// It needs a table: notes (name text).
import http from 'node:http';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const write = (name) => pool.query('insert into notes values ($1)', [name]);

http.createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8').on('data', (part) => { body += part; }).on('end', async () => {
    await write(body);
    response.end();
  });
  // The browser went away before the answer.
  for (const part of [request, response]) part.on('close', () => { if (!request.complete) write(`${body} gone`); });
}).listen(Number(process.env.PORT), 'localhost');
