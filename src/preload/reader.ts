import { Socket } from 'node:net';
import { clearTimeout, setTimeout } from 'node:timers';
import type { Cell, Scalar } from '../shared/protocol.js';
import { systemTexts } from '../shared/text.js';
import { runWithCall } from './context.js';
import { isOn } from './guard.js';
import { beforeEnd, listen, outside, send } from './link.js';

/** `keep`: how many ms the connection stays for the next question. */
export type Ask = (sql: string, params: Scalar[], keep?: number) => Promise<Scalar[][]>;
interface Reader { ask: Ask; shifted: boolean; keyTypes: Map<string, string> }     // keyTypes: only columns of primary keys, as SQL writes the type
/** A connection of our own. `close(true)`: at once, also in the middle of a question. */
interface Line { ready: Promise<unknown>; ask(sql: string, params: Scalar[]): Promise<Scalar[][]>; isOpen(): boolean; close(now: boolean): Promise<unknown> }

const LIMIT = 2_000;                                         // ms for one query
const CONNECT = 5_000;                                       // a database far away needs about ten round trips
const KEEP = 500;                                            // for the other values of a card. No longer: `drop database` waits for it
const readers = new Map<string, Reader>();

// One text: every library gives it back unchanged, whatever type parsers the app has set.
// `attgenerated` is read by its name, because Postgres 11 does not have it. What a generated column is computed from hangs on the column up to Postgres 14,
// later on its default. The bits of `tgtype`: 1 for each row, 2 before, 4 insert, 8 delete, 16 update. A trigger can also stand on a partition alone.
const CATALOG = `select json_build_object(
  'identity', current_database() || ':' || (select oid from pg_database where datname = current_database())
    || ':' || extract(epoch from pg_postmaster_start_time())::numeric,
  'name', current_database(),
  'searchPath', current_schemas(false),
  'timeZone', current_setting('TimeZone'),
  'columns', (select coalesce(json_agg(json_build_array(c.oid::int8, n.nspname, c.relname, a.attnum, a.attname,
      case coalesce(b.typtype, t.typtype) when 'e' then 'enum' else coalesce(b.typname, t.typname) end,
      case when k.oid is not null then format_type(a.atttypid, a.atttypmod) end,
      case t.typtype when 'd' then t.typtypmod else a.atttypmod end, case when to_jsonb(a) ->> 'attgenerated' <> '' then (
        select coalesce(json_agg(s.attname order by s.attnum), '[]') from pg_depend p join pg_attribute s on s.attrelid = c.oid and s.attnum = p.refobjsubid
        where p.refclassid = 'pg_class'::regclass and p.refobjid = c.oid and s.attnum not in (0, a.attnum) and (p.classid, p.objid, p.objsubid) in (('pg_class'::regclass, c.oid, a.attnum),
          ('pg_attrdef'::regclass, (select d.oid from pg_attrdef d where d.adrelid = c.oid and d.adnum = a.attnum), 0))) end, c.relkind in ('v', 'm'),
      case when c.relhastriggers or c.relhassubclass then (select coalesce(bit_or(g.tgtype) & 28, 0) from pg_trigger g where not g.tgisinternal and g.tgenabled in ('O', 'A') and g.tgtype & 3 = 3
        and g.tgrelid in (select c.oid union all select i.inhrelid from pg_inherits i where i.inhparent = c.oid)) else 0 end) order by c.oid, a.attnum), '[]')
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    join pg_type t on t.oid = a.atttypid
    left join pg_type b on b.oid = t.typbasetype
    left join pg_constraint k on k.conrelid = c.oid and k.contype = 'p' and a.attnum = any (k.conkey)
    where c.relkind in ('r', 'p', 'v', 'm', 'f') and n.nspname !~ '^pg_' and n.nspname <> 'information_schema')
)::text`;
type CatalogRow = [tableId: number, schema: string, table: string, columnId: number, column: string, type: string, keyType: string | null,
  modifier: number, generated: string[] | null, view: boolean, triggered: number];

/**
 * Tells the tool how to ask this database on a connection of its own. The first time it also sends the catalog.
 * `shifted`: the app sees `timestamptz` moved by the session's time zone, so the catalog names that zone.
 */
export function addReader(db: string, query: Ask, shifted = false): void {
  if (readers.has(db)) return;
  readers.set(db, { ask: (sql, params, keep) => outside(() => runWithCall({ requestId: null, site: null }, 'tool', () => query(sql, params, keep))),
    shifted, keyTypes: new Map() });
  listen({ knows: (name) => readers.has(name), read: readCell, catalog: refreshCatalog });
  outside(() => introduce(db));
}

/** Nothing of this database can be shown before the collector has its catalog, so this goes on until it works. */
function introduce(db: string, wait = 5_000): void {
  if (!isOn()) return;
  const first = refreshCatalog(db);
  beforeEnd(first);
  first.catch(({ message, code }: Error & { code?: string }) => {
    // Silent about a database that is not there: the app has dropped it by now, or finds that out itself.
    if (wait === 5_000 && code !== '3D000' && code !== 'P1003') sayNoReader(message);
    setTimeout(() => introduce(db, Math.min(wait * 2, 60_000)), wait).unref();
  });
}

const sayNoReader = (reason: string): unknown => process.stderr.write(`but-why: ${systemTexts().tool.noReader(reason)}\n`);

function readerOf(db: string): Reader {
  const reader = readers.get(db);
  if (!reader) throw new Error(`No reader for ${db}`);
  return reader;
}

export async function refreshCatalog(db: string): Promise<void> {
  const reader = readerOf(db);
  const [row] = await reader.ask(CATALOG, []);
  const { identity, name, searchPath, timeZone, columns } = JSON.parse(String(row![0])) as
    { identity: string; name: string; searchPath: string[]; timeZone: string; columns: CatalogRow[] };
  reader.keyTypes = new Map(columns.flatMap(([, schema, table, , column, , keyType]) =>
    keyType === null ? [] : [[JSON.stringify([schema, table, column]), keyType] as const]));
  send({ t: 'catalog', db, identity, name, searchPath, timeZone: reader.shifted ? timeZone : null,
    columns: columns.map(([tableId, schema, table, columnId, column, type, keyType, modifier, generated, view, triggered]) =>
      ({ tableId, schema, table, columnId, column, type, primaryKey: keyType !== null, modifier, generated, view, triggered })) });
}

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** What Postgres holds in this cell now, as text. Undefined: the row is gone. */
export async function readCell(cell: Cell, db: string): Promise<string | null | undefined> {
  const reader = readerOf(db);
  const key = Object.entries(cell.key ?? {});
  if (!key.length) throw new Error('The row of this cell is not known');
  const typeOf = (column: string): string | undefined => reader.keyTypes.get(JSON.stringify([cell.schema, cell.table, column]));
  if (!key.every(([column]) => typeOf(column))) await refreshCatalog(db);              // the table is newer than our catalog
  const table = `${quote(cell.schema)}.${quote(cell.table)}`;
  const where = key.map(([column, ], i) => {
    const type = typeOf(column);
    if (!type) throw Object.assign(new Error(`${column} is not in the primary key of ${table}`), { code: '42703' });
    // Compared as its own type: only so can Postgres use the index. The key of a moment is cut to the millisecond, the row holds more.
    const given = `$${i + 1}::${type}`;
    return type.startsWith('timestamp') ? `${quote(column)} >= ${given} and ${quote(column)} < ${given} + interval '1 millisecond'` : `${quote(column)} = ${given}`;
  });
  const rows = await reader.ask(`select ${quote(cell.column)}::text from ${table} where ${where.join(' and ')} limit 2`, key.map(([, value]) => value), KEEP);
  if (rows.length > 1) throw new Error('More than one row has this key');
  if (rows[0]) return rows[0][0] as string | null;
  const [hidden] = await reader.ask('select row_security_active($1::text)::text', [table], KEEP);
  if (hidden![0] === 'true') throw new Error('Row security may hide this row');
  return undefined;
}

/**
 * Called with the app's client at its first query on this database: reads later go through a connection of our own with the same settings.
 * What is needed of that client is taken now, and the client itself is not kept: an app that forgets it must get its connections back.
 */
export function readWithPg(db: string, client: object): void {
  const { host, port } = (client as PgClient).connectionParameters;
  if (goesElsewhere(client as PgClient)) sayNoReader(systemTexts().tool.otherPlace(`${host}:${port}`));
  else addReader(db, askPg(client));
}

/** The same for a Prisma client. `reasonOf` makes one line of an error of Prisma. It is handed over, because an import would go round in a circle. */
export function readWithPrisma(db: string, client: object, reasonOf: (error: Error) => string): void {
  addReader(db, askPrisma(client, reasonOf), Boolean((client as PrismaClient)._originalClient._engineConfig.adapter));
}

/** One question after the other over one connection. It opens when it is needed, and closes after an error or when nobody asks for `keep` ms. */
function overOneLine(open: () => Line): Ask {
  let line: Line | undefined;
  let quiet: NodeJS.Timeout | undefined;
  let last: Promise<unknown> = Promise.resolve();

  const hangUp = (now: boolean): void => {
    line?.close(now).catch(() => {});
    line = undefined;
  };
  const askOnce = async (sql: string, params: Scalar[]): Promise<Scalar[][]> => {
    line ??= open();
    await inTime(line.ready, CONNECT);
    return inTime(line.ask(sql, params), LIMIT);
  };

  return (sql, params, keep = 0) => {
    const answer = last.then(async () => {
      clearTimeout(quiet);
      if (line && !line.isOpen()) hangUp(true);
      const kept = line !== undefined;
      try {
        return await askOnce(sql, params).catch((error: { code?: string }) => {
          if (!kept || !wasClosed(error)) throw error;
          hangUp(true);
          return askOnce(sql, params);
        });
      } catch (error) {
        hangUp(true);
        // Node tries every address of a name. When all of them fail, only the errors inside say so.
        const { message, code, errors } = error as AggregateError & { code?: string };
        throw Object.assign(new Error(message || errors?.[0]?.message), { code });
      } finally {
        quiet = setTimeout(hangUp, keep, false).unref();
      }
    });
    last = answer.catch(() => {});
    return answer;
  };
}

/** Whether this is no answer but the end of the connection: SQLSTATE 08… and 57P…, a code of Node, or none. */
const wasClosed = ({ code }: { code?: string }): boolean => !code || /^(08|57P|E)/.test(code);

function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`The database did not answer within ${ms} ms`), { code: '57014' })), ms).unref();
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The library's own class, also when the app extends it: the app's constructor never runs for us. */
function classOf(object: object, method: string): new (options: object) => any {
  let own: object | undefined;
  for (let p = Object.getPrototypeOf(object); p; p = Object.getPrototypeOf(p)) if (Object.hasOwn(p, method)) own = p;
  if (!own) throw new Error(`No class with ${method}`);
  return own.constructor as new (options: object) => any;
}

interface PgClient {
  connectionParameters: { host: string; port: number; isDomainSocket?: boolean; password?: unknown };
  connection: { stream: Socket & { _parent?: Socket } };
  password?: unknown;
  enableChannelBinding?: boolean;
}

/** Whether a connector or a tunnel gave `pg` a socket to some other place. No trace of that stays in the settings. */
function goesElsewhere({ connectionParameters: { host, port, isDomainSocket }, connection: { stream } }: PgClient): boolean {
  const socket = stream._parent ?? stream;                   // what lies under TLS
  const samePort = socket.remotePort === port;
  // Dialled by `pg` itself. The one that Node puts between TLS and a tunnel looks the same, but has no port.
  if (socket instanceof Socket && socket.connect === Socket.prototype.connect) return !samePort && !isDomainSocket && !socket.pending;
  const { remoteAddress = '' } = socket;
  return !samePort || (remoteAddress !== host && !(host === 'localhost' && /^(127\.|::1$|::ffff:127\.)/.test(remoteAddress)));
}

/** Asks the database of this `pg` client. */
export function askPg(app: object): Ask {
  const { connectionParameters: given, password, enableChannelBinding } = app as PgClient;
  const Client = classOf(app, 'connect');
  // `pg` hides the password from a copy. Text stays text, whatever parsers the app has set.
  const settings = { ...given, password: password ?? given.password, enableChannelBinding, replication: undefined, binary: false,
    query_timeout: 0, application_name: 'but-why', connectionTimeoutMillis: CONNECT, types: { getTypeParser: () => String } };
  return overOneLine(() => {
    const client = new Client(settings);
    let open = true;
    const closed = (): void => { open = false; };
    client.on('error', closed).on('end', closed);            // an error nobody listens to would end the app
    client.unref();
    let settled: Promise<unknown> = Promise.resolve();       // one query at a time: `pg` is about to stop queueing them
    return {
      ready: client.connect(),
      ask: async (sql, params) => {
        await settled;
        // Inside the transaction, not as settings of the connection: a pooler like PgBouncer refuses those or hands them on to the app.
        // The last one is for an app that stands still in a debugger before our `commit`.
        await client.query(`begin read only; set local statement_timeout = ${LIMIT}; set local idle_in_transaction_session_timeout = ${LIMIT}`);
        const { rows } = await client.query({ text: sql, values: params, rowMode: 'array' });
        settled = client.query('commit').catch(() => {});
        return rows;
      },
      isOpen: () => open,
      close: async (now) => {
        if (!now) await inTime(settled, LIMIT).catch(() => {});
        await client.end();                                  // in the middle of a query it destroys the socket
      },
    };
  });
}

interface PrismaError extends Error { errorCode?: string; meta?: { code?: string; message?: string; driverAdapterError?: { cause?: { originalCode?: string; originalMessage?: string } } } }
interface PrismaAdapter { constructor: Function; config?: { password?: unknown; stream?: Socket | ((options: object) => Socket) }; options?: { schema?: string } }
interface PrismaClient {
  _originalClient: PrismaClient;
  _engineConfig: { adapter?: PrismaAdapter; env?: Record<string, string>; overrideDatasources?: Record<string, { url?: string }>;
    inlineDatasources?: Record<string, { url: { value?: string | null; fromEnvVar?: string | null } }> };                       // not in 7
}
/** A client of our own. `cut` ends its connection in the middle of a query, where that is possible. */
interface Twin { client: any; connect(): Promise<unknown>; cut?(): void }

const LIMITS = `select set_config('transaction_read_only', 'on', true), set_config('statement_timeout', '${LIMIT}', true),
  set_config('idle_in_transaction_session_timeout', '${LIMIT}', true)`;

/** Asks the database of this Prisma client, through a second client. A new one each time: the last one may still be closing. */
function askPrisma(app: object, reasonOf: (error: Error) => string): Ask {
  const twin = twinsOf((app as PrismaClient)._originalClient);
  // What Postgres said, if it said something: Prisma 5 and 6 keep it in one place, 7 in another.
  const explain = (error: PrismaError): never => {
    const cause = error.meta?.driverAdapterError?.cause;
    const reason = reasonOf(error).replace(/^Raw query failed\. Code: `N\/A`\. Message: `(.*)`$/, '$1');                          // 7, without an answer of Postgres
    throw Object.assign(new Error(cause?.originalMessage ?? error.meta?.message ?? reason), { code: cause?.originalCode ?? error.meta?.code ?? error.errorCode });
  };
  return overOneLine(() => {
    const { client, connect, cut } = twin();
    return {
      ready: connect().catch(explain),
      ask: async (sql, params) => {
        const [, rows] = await client.$transaction([client.$queryRawUnsafe(LIMITS), client.$queryRawUnsafe(sql, ...params)]).catch(explain);
        return rows.map((row: object) => Object.values(row));
      },
      isOpen: () => true,
      close: (now) => {
        if (now) cut?.();
        return client.$disconnect();
      },
    };
  });
}

function twinsOf(app: PrismaClient): () => Twin {
  const { adapter } = app._engineConfig;
  const Client = classOf(app, '_request');
  if (!adapter) {
    const datasources = addressOf(app);
    return () => {
      const client = new Client({ log: [], datasources });
      return { client, connect: () => client.$connect() };
    };
  }

  // A wrapper around an adapter. To use it as it is could close the app's own pool.
  if (!adapter.config) return () => { throw new Error('this Prisma adapter does not show its settings'); };
  const { stream } = adapter.config, { schema } = adapter.options ?? {};
  if (typeof stream === 'object') return () => { throw new Error('this Prisma adapter was given a socket, and there is only that one'); };
  const Adapter = adapter.constructor as new (config: object, options: object) => object;
  // No limits here: the timers of `pg` would keep the app alive.
  const settings = { ...adapter.config, password: adapter.config.password, max: 1, min: 0, idleTimeoutMillis: 0, connectionTimeoutMillis: 0, query_timeout: 0,
    allowExitOnIdle: false, application_name: 'but-why', log: undefined, onConnect: undefined, verify: undefined };
  return () => {
    let socket: Socket | undefined;
    const client = new Client({ log: [], adapter: new Adapter({ ...settings, stream: (options: object) => {
      socket = stream ? stream(options) : new Socket();
      socket.unref?.();                                      // a tunnel does not have it
      return socket;
    } }, { schema }) });
    // `$connect` only makes a pool here. Connecting may take longer than the limit of a query.
    return { client, connect: () => client.$queryRawUnsafe('select 1'), cut: () => socket?.destroy() };
  };
}

/**
 * Where a client of Prisma 5 or 6 goes. The variable is read now: an app with one client for each tenant sets it anew for the next one.
 * The engine cannot be let go, it keeps the app alive until it gives up. Its limits stand in the address, in seconds, and the last of a name counts.
 */
function addressOf({ _engineConfig: { inlineDatasources = {}, overrideDatasources = {}, env } }: PrismaClient): Record<string, { url: string }> | undefined {
  const [name = '', source] = Object.entries(inlineDatasources)[0] ?? [];
  const address = overrideDatasources[name]?.url ?? source?.url.value ?? { ...env, ...process.env }[source?.url.fromEnvVar ?? ''];
  if (!address) return undefined;                            // Prisma says it best
  const ours = `connection_limit=1&connect_timeout=${CONNECT / 1_000}&pool_timeout=${CONNECT / 1_000}&socket_timeout=${LIMIT / 1_000}&application_name=but-why`;
  return { [name]: { url: /^postgres(ql)?:/.test(address) ? `${address}${address.includes('?') ? '&' : '?'}${ours}` : address } };
}
