import { randomUUID } from 'node:crypto';
import http from 'node:http';
import Database from 'better-sqlite3';
import pg from 'pg';
import { askForProof } from '../../dist/shared/proof.js';

/** One kept connection, as `Line` in src/preload/link.ts: the token goes out on it only after the collector has proven itself there. */
class Line {
  agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  proven = null;
  last = Promise.resolve();

  constructor({ url, token }) { Object.assign(this, { url, token }); }

  /** Resolves as soon as the answer begins. */
  async open(method, address, headers, body) {
    if (!this.proven?.writable) await ended(await this.call('GET', '/health', {}));
    return this.call(method, address, { ...headers, authorization: `Bearer ${this.token}` }, body);
  }

  /** Resolves with the status. One after the other: a connection takes one request at a time. */
  post(address, headers, body) {
    const text = JSON.stringify(body), own = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) };
    const status = this.last.then(async () => ended(await this.open('POST', address, { ...headers, ...own }, text)));
    this.last = status.catch(() => {});
    return status;
  }

  call(method, address, headers, body) {
    const proof = askForProof(this.token);
    return new Promise((resolve, reject) => {
      const request = http.request(this.url + address, { method, agent: this.agent, headers: { ...headers, ...proof.headers } }, (response) => {
        if (!proof.isIn(response)) return reject(new Error(`No proof in the answer to ${address}`));
        this.proven = response.socket;
        resolve(response);
      });
      request.on('error', reject).on('socket', (socket) => { if (address !== '/health' && socket !== this.proven) request.destroy(new Error('Nobody has proven anything on this connection')); }).end(body);
    });
  }
}

async function ended(response) {
  await new Promise((resolve) => { response.on('close', resolve).resume(); });
  return response.statusCode;
}

/**
 * A process of another language as the collector sees it: it says what it did, and of its databases it only runs the questions. It uses the same addresses
 * and headers as src/preload/link.ts. `databases`: by name, a function that runs a question there and gives its rows, or throws.
 */
export function startRemote(t, collector, databases, { run = randomUUID(), root = 'C:/işler/shop app', mark = run.slice(0, 8) } = {}) {
  const headers = { 'x-but-why-run': run, 'x-but-why-root': encodeURIComponent(root), 'x-but-why-process': randomUUID() };
  const headersOf = (batch) => ({ ...headers, 'x-but-why-mark': mark, 'x-but-why-batch': batch });
  const lines = [new Line(collector), new Line(collector), new Line(collector)], [events, answers, commands] = lines;
  const it = { run, asked: [], answered: 0 };                // asked: the questions, without their ids
  let batch = 0;
  const obey = async ({ id, do: what, ...question }) => {
    const ask = databases[question.db];
    if (what !== 'ask' || !ask) return;                      // another process knows it
    it.asked.push(question);
    const answer = await (async () => ({ rows: await ask(question.sql, question.params) }))().catch(({ code, message }) => ({ error: { code: code ?? null, message } }));
    await answers.post('/answers', headersOf(0), { id, ...answer });
    it.answered++;
  };
  /** Sends these events as one batch. Resolves with the status of the answer. */
  it.tell = (...list) => events.post('/events', headersOf(++batch), list);
  /** From now on the collector can ask this process. */
  it.listen = async () => {
    const response = await commands.open('GET', '/commands', headers);
    let rest = '';
    response.setEncoding('utf8').on('error', () => {}).on('data', (part) => {
      const all = (rest + part).split('\n');
      rest = all.pop();
      for (const line of all) obey(JSON.parse(line)).catch(() => {});                 // the collector may be gone by now
    });
  };
  it.leave = () => { for (const { agent } of lines) agent.destroy(); };
  t.after(it.leave);
  return it;
}

/** What JSON has no room for: a whole number over 2^53 goes as text, and of bytes only that they are there. */
const inJson = (value) => (typeof value === 'bigint' ? (Number.isSafeInteger(Number(value)) ? Number(value) : String(value)) : value instanceof Uint8Array ? { omitted: true } : value);

/** Runs questions in this file of SQLite, and has it open only for the time of one. */
export const sqliteAt = (file) => (sql, params) => {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 0 });
  try {
    return db.prepare(sql).raw().safeIntegers().all(...params).map((row) => row.map(inJson));
  } finally {
    db.close();
  }
};

/** Runs questions in this Postgres, each in a transaction that may only read. */
export const postgresAt = (url) => async (sql, params) => {
  const client = new pg.Client({ connectionString: url, types: { getTypeParser: () => String } });
  await client.connect();
  try {
    await client.query('begin read only');
    return (await client.query({ text: sql, values: params, rowMode: 'array' })).rows;
  } finally {
    await client.end();
  }
};
