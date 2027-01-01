import { randomUUID } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';
import { Mysql } from '../questions/mysql.js';
import type { Scalar } from '../shared/protocol.js';
import { systemTexts } from '../shared/text.js';
import { addReader, classOf, letGo, LIMIT, overOneLine, ownSocketOf, sayNothing, take, type Ask, type Stream } from './reader.js';

export interface MysqlConfig { host?: string; port?: number; user?: string; database?: string; socketPath?: string; stream?: Stream | object }
interface Connection extends EventEmitter {
  config: MysqlConfig; stream: Duplex & { unref?(): void }; _handshakePacket?: { serverVersion?: string } | null;
  connect(callback: (error?: Error | null) => void): void;
  query(sql: string, callback: Answered): void;
  execute(sql: string, params: Scalar[], callback: Answered): void;
  end(): void;
}
type Answered = (error: Error | null, rows?: unknown) => void;

const ways = new WeakMap<object, string>();                  // by function: an id

/** A part of the database's name, for a connection whose settings do not say where it goes. See `wayOf` for `pg`. */
export function wayOfMysql({ stream }: MysqlConfig): string {
  if (!stream) return '';
  if (typeof stream !== 'function') return ' elsewhere';
  if (!ways.has(stream)) ways.set(stream, randomUUID());
  return ` through ${ways.get(stream)}`;
}

/** Called with the app's connection at its first answer. What is needed of it is taken now, and it is not kept. `zone`: of the session, if the app has set one, like the other two. */
export function readWithMysql(db: string, app: object, { database, zone, ownMode = false, ownSteps = false }: { database: string | null; zone: string | null; ownMode?: boolean; ownSteps?: boolean }): void {
  const { config, stream, _handshakePacket: greeting } = app as Connection;
  if (config.stream && typeof config.stream !== 'function') return sayNothing(systemTexts().tool.oneSocket);
  take(stream);
  const isMaria = /mariadb/i.test(greeting?.serverVersion ?? '');
  addReader(db, askMysql(app, database, isMaria), new Mysql(database, zone, isMaria, ownMode, ownSteps));
}

/** In place of what the app has set for its own queries: every value comes as a text, and nothing of ours is written anywhere. */
const OURS = { rowsAsArray: true, typeCast: true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, decimalNumbers: false, jsonStrings: true, nestTables: undefined,
  namedPlaceholders: false, queryFormat: undefined, infileStreamFactory: undefined, pipelining: false, debug: false, trace: false, pool: undefined,
  connectTimeout: 0,                                         // its timer would keep the app alive, and there is one of ours
  charsetNumber: 45 };                                       // utf8mb4

/** Asks the server of this connection of `mysql2`. */
export function askMysql(app: object, database: string | null, isMaria: boolean): Ask {
  const { config } = app as Connection, Connection = classOf(app, 'query');
  const settings = Object.getOwnPropertyDescriptors({ ...config, ...OURS, database: database ?? undefined });          // `changeUser` writes into those of the app
  const { stream } = config, own = typeof stream === 'function' ? ownSocketOf(stream as Stream) : null;
  // The first limit is for an app that stands still in a debugger before our `commit`: the server ends the connection.
  const limits = `set session wait_timeout = ${LIMIT / 1_000}${isMaria ? `, max_statement_time = ${LIMIT / 1_000}` : ''}`;
  return overOneLine(() => {
    const config = Object.create(Object.getPrototypeOf((app as Connection).config), settings) as object;
    const connection = new Connection({ config: own ? Object.assign(config, { stream: own.open }) : config }) as Connection;
    let isOpen = true, isConnected = false, isAsking = false;
    const closed = (): void => { isOpen = false; };
    const end = new Promise<void>((resolve) => { connection.stream.once('close', resolve); });
    connection.on('error', closed).on('end', closed);        // an error nobody listens to would end the app
    connection.stream.once('close', closed);
    letGo(connection.stream);
    const run = async (sql: string, params: Scalar[] = []): Promise<Scalar[][]> => {
      isAsking = true;
      try {
        return await new Promise((resolve, reject) => {
          const answered: Answered = (error, rows) => (error ? reject(inPostgres(error)) : resolve(rows as Scalar[][]));
          // With values the statement is prepared, so that no setting of the server decides how a text is quoted.
          if (params.length) connection.execute(sql, params, answered);
          else connection.query(sql, answered);
        });
      } finally {
        isAsking = false;
      }
    };
    let settled: Promise<unknown> = Promise.resolve();
    return {
      ready: new Promise<void>((resolve, reject) => connection.connect((error) => (error ? reject(inPostgres(error)) : resolve()))).then(() => {
        isConnected = true;
        return run(limits);
      }),
      ask: async (sql, params) => {
        await settled;
        await run('start transaction read only');
        const rows = await run(isMaria ? sql : sql.replace(/^select\b/, `select /*+ max_execution_time(${LIMIT}) */`), params);
        settled = run('commit').catch(() => {});
        return rows;
      },
      isOpen: () => isOpen,
      close: async (now) => {
        if (!now) await settled;
        if (!isConnected || isAsking) connection.stream.destroy();                     // a goodbye would wait for the answer
        else if (isOpen) connection.end();
        await end;
      },
    };
  });
}

const CODES: Record<string, string> = { PROTOCOL_CONNECTION_LOST: '08006', ER_SERVER_SHUTDOWN: '08006', ER_CLIENT_INTERACTION_TIMEOUT: '08006', ER_SESSION_WAS_KILLED: '08006',
  ER_BAD_DB_ERROR: '3D000', ER_BAD_FIELD_ERROR: '42703', ER_NO_SUCH_TABLE: '42P01' };

/** The same error under the code that Postgres has for it, which is what the rest of the tool knows. */
function inPostgres(error: Error & { code?: string; sqlState?: string }): Error {
  const code = CODES[error.code ?? ''] ?? error.sqlState ?? error.code;
  return Object.assign(new Error(error.message), { code });
}
