import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { freePort, startPostgres } from './postgres.mjs';

const program = path.join(process.env.BUT_WHY_POSTGREST ?? '', process.platform === 'win32' ? 'postgrest.exe' : 'postgrest');
/** Why the tests that need a server are left out, or false. BUT_WHY_POSTGREST: the folder with `postgrest`, the server that Supabase puts in front of Postgres. */
export const noPostgrest = process.env.BUT_WHY_POSTGREST && existsSync(program) ? false : 'set BUT_WHY_POSTGREST to the folder with postgrest';

const SECRET = 'only-for-these-tests-0123456789-abcdefghij';
const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** What a project at Supabase has: Postgres with the role `anon`, PostgREST under `/rest/v1`, and the key that a page gets. Only on this machine. */
export async function startPostgrest(schema) {
  const postgres = await startPostgres(), port = await freePort();
  await postgres.sql(`create role anon nologin; create role authenticator login noinherit password 'sample'; grant anon to authenticator`);
  await postgres.sql(schema);
  // The program needs the client library of Postgres, which Windows looks for in PATH.
  const library = process.platform === 'win32' ? path.join(path.dirname(createRequire(import.meta.url).resolve('@embedded-postgres/windows-x64')), '../native/bin') : '';
  const server = spawn(program, [], { stdio: 'ignore', windowsHide: true, env: { ...process.env, PATH: `${library}${path.delimiter}${process.env.PATH}`, PGRST_DB_URI: postgres.url.replace(/\/\/[^@]*@/, '//authenticator:sample@'),
    PGRST_DB_SCHEMAS: 'public', PGRST_DB_ANON_ROLE: 'anon', PGRST_JWT_SECRET: SECRET, PGRST_SERVER_HOST: '127.0.0.1', PGRST_SERVER_PORT: String(port) } });
  const gone = once(server, 'exit'), onExit = () => server.kill();
  process.on('exit', onExit);
  const gate = http.createServer((request, response) => {
    if (!request.url.startsWith('/rest/v1')) return void response.writeHead(404).end();
    const to = http.request({ host: '127.0.0.1', port, method: request.method, path: request.url.slice('/rest/v1'.length) || '/', headers: request.headers }, (answer) => {
      response.writeHead(answer.statusCode, answer.headers);
      answer.pipe(response);
    });
    request.pipe(to.on('error', () => response.writeHead(503).end()));
  }).listen(0, '127.0.0.1');
  await once(gate, 'listening');
  const url = `http://127.0.0.1:${gate.address().port}`, body = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ role: 'anon', exp: 4_102_444_800 })}`;
  for (let i = 0; !await fetch(`${url}/rest/v1/`).then((answer) => answer.ok); i++) {
    if (i > 200) throw new Error('PostgREST does not start');
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  return { url, key: `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`, sql: postgres.sql,
    async stop() {
      gate.closeAllConnections();
      gate.close();
      server.kill();
      await gone;
      process.off('exit', onExit);
      await postgres.stop();
    } };
}
