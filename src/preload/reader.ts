import { clearTimeout, setTimeout } from 'node:timers';
import type { Cell, Scalar } from '../shared/protocol.js';
import { systemTexts } from '../shared/text.js';
import { runWithCall } from './context.js';
import { isOn } from './guard.js';
import { beforeEnd, listen, outside, send } from './link.js';

export type Ask = (sql: string, params: Scalar[]) => Promise<Scalar[][]>;
interface Reader { ask: Ask; shifted: boolean; keyTypes: Map<string, string> }     // keyTypes: only columns of primary keys, as SQL writes the type
/** A connection of our own. */
interface Line { ask: Ask; isOpen(): boolean; close(): Promise<unknown> }

const LIMIT = 2_000;                                         // ms for one query
const CONNECT = 5_000;                                       // a database far away needs about ten round trips
const IDLE = 5_000;
const readers = new Map<string, Reader>();

// One text: every library gives it back unchanged, whatever type parsers the app has set.
// `attgenerated` is read by its name, because Postgres 11 does not have it. What a generated column is computed from hangs on the column up to Postgres 14,
// later on its default. The bits of `tgtype`: 1 for each row, 2 before. A trigger can also stand on a partition alone.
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
      (c.relhastriggers or c.relhassubclass) and exists (select from pg_trigger g where g.tgrelid in (select c.oid union all select i.inhrelid from pg_inherits i where i.inhparent = c.oid)
        and not g.tgisinternal and g.tgenabled in ('O', 'A') and g.tgtype & 3 = 3)) order by c.oid, a.attnum), '[]')
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    join pg_type t on t.oid = a.atttypid
    left join pg_type b on b.oid = t.typbasetype
    left join pg_constraint k on k.conrelid = c.oid and k.contype = 'p' and a.attnum = any (k.conkey)
    where c.relkind in ('r', 'p', 'v', 'm', 'f') and n.nspname !~ '^pg_' and n.nspname <> 'information_schema')
)::text`;
type CatalogRow = [tableId: number, schema: string, table: string, columnId: number, column: string, type: string, keyType: string | null,
  modifier: number, generated: string[] | null, view: boolean, triggered: boolean];

/**
 * Tells the tool how to ask this database on a connection of its own. The first time it also sends the catalog.
 * `shifted`: the app sees `timestamptz` moved by the session's time zone, so the catalog names that zone.
 */
export function addReader(db: string, query: Ask, shifted = false): void {
  if (readers.has(db)) return;
  readers.set(db, { ask: (sql, params) => outside(() => runWithCall({ requestId: null, site: null }, 'tool', () => query(sql, params))),
    shifted, keyTypes: new Map() });
  listen({ knows: (name) => readers.has(name), read: readCell, catalog: refreshCatalog });
  outside(() => introduce(db));
}

/** Nothing of this database can be shown before the collector has its catalog, so this goes on until it works. */
function introduce(db: string, wait = 5_000): void {
  if (!isOn()) return;
  const first = refreshCatalog(db);
  beforeEnd(first);
  first.catch((error: Error) => {
    if (wait === 5_000) process.stderr.write(`but-why: ${systemTexts().tool.noReader(error.message.trim().split('\n').at(-1)!)}\n`);
    setTimeout(() => introduce(db, Math.min(wait * 2, 60_000)), wait).unref();
  });
}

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
  const rows = await reader.ask(`select ${quote(cell.column)}::text from ${table} where ${where.join(' and ')} limit 2`, key.map(([, value]) => value));
  if (rows.length > 1) throw new Error('More than one row has this key');
  if (rows[0]) return rows[0][0] as string | null;
  const [hidden] = await reader.ask('select row_security_active($1::text)::text', [table]);
  if (hidden![0] === 'true') throw new Error('Row security may hide this row');
  return undefined;
}

/** Called with the app's client at its first query on this database: reads later go through a connection of our own with the same settings. */
export function readWithPg(db: string, client: object): void {
  addReader(db, askPg(client));
}

/** The same for a Prisma client. */
export function readWithPrisma(db: string, client: object): void {
  addReader(db, askPrisma(client), Boolean((client as PrismaClient)._originalClient._engineConfig.adapter));
}

/** One query after the other over one connection. It opens when it is needed and closes after five quiet seconds or an error. */
function overOneLine(open: () => Promise<Line>): Ask {
  let line: Promise<Line> | undefined;
  let quiet: NodeJS.Timeout | undefined;
  let last: Promise<unknown> = Promise.resolve();
  const hangUp = (): void => {
    line?.then((it) => it.close()).catch(() => {});
    line = undefined;
  };
  return (sql, params) => {
    const answer = last.then(async () => {
      clearTimeout(quiet);
      try {
        if (line && !(await line).isOpen()) line = undefined;
        line ??= open();
        return await inTime((await line).ask(sql, params));
      } catch (error) {
        hangUp();
        throw error;
      } finally {
        quiet = setTimeout(hangUp, IDLE).unref();
      }
    });
    last = answer.catch(() => {});
    return answer;
  };
}

function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`The database did not answer within ${LIMIT} ms`)), LIMIT).unref();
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

interface PgClient { connectionParameters: { password?: unknown }; password?: unknown; enableChannelBinding?: boolean }

/** Asks the database of this `pg` client. */
export function askPg(app: object): Ask {
  return overOneLine(async () => {
    const { connectionParameters: given, password, enableChannelBinding } = app as PgClient;
    // `pg` hides the password from a copy. Text stays text, whatever parsers the app has set.
    const client = new (classOf(app, 'connect'))({ ...given, password: password ?? given.password, enableChannelBinding, replication: undefined, binary: false,
      query_timeout: 0, application_name: 'but-why', connectionTimeoutMillis: CONNECT, types: { getTypeParser: () => String } });
    let open = true;
    const closed = (): void => { open = false; };
    client.on('error', closed).on('end', closed);            // an error nobody listens to would end the app
    client.unref();
    await client.connect();
    let settled: Promise<unknown> | undefined;               // one query at a time: `pg` is about to stop queueing them
    return {
      ask: async (sql, params) => {
        await settled;
        // Inside the transaction, not as settings of the connection: a pooler like PgBouncer refuses those or hands them on to the app.
        await client.query(`begin read only; set local statement_timeout = ${LIMIT}`);
        const { rows } = await client.query({ text: sql, values: params, rowMode: 'array' });
        settled = client.query('commit').catch(() => {});
        return rows;
      },
      isOpen: () => open,
      close: () => client.end(),
    };
  });
}

interface PrismaError extends Error { meta?: { code?: string; message?: string; driverAdapterError?: { cause?: { originalCode?: string; originalMessage?: string } } } }
interface PrismaAdapter { constructor: Function; config?: { password?: unknown }; options?: { schema?: string } }
interface PrismaClient { _originalClient: PrismaClient; _engineConfig: { adapter?: PrismaAdapter; overrideDatasources?: object } }

/** Asks the database of this Prisma client, through a second client. A new one each time: the last one may still be closing. */
export function askPrisma(app: object): Ask {
  return overOneLine(async () => {
    const client = secondClient((app as PrismaClient)._originalClient);
    const close = (): Promise<unknown> => client.$disconnect();
    const ask: Ask = async (sql, params) => (await client.$queryRawUnsafe(sql, ...params).catch((error: PrismaError) => {
      // What Postgres said: Prisma 5 and 6 keep it in one place, 7 in another.
      const cause = error.meta?.driverAdapterError?.cause;
      throw Object.assign(new Error(cause?.originalMessage ?? error.meta?.message ?? error.message), { code: cause?.originalCode ?? error.meta?.code });
    })).map((row: object) => Object.values(row));
    // Prisma connects with the first query, and connecting may take longer than the limit of a query.
    await ask('select 1', []).catch((error) => {
      close().catch(() => {});
      throw error;
    });
    return { ask, isOpen: () => true, close };
  });
}

function secondClient(app: PrismaClient): any {
  const { adapter, overrideDatasources } = app._engineConfig;
  const Client = classOf(app, '_request');
  if (!adapter) return new Client({ log: [], datasources: overrideDatasources });
  // A wrapper around an adapter. To use it as it is could close the app's own pool.
  if (!adapter.config) throw new Error('this Prisma adapter does not show its settings');
  const Adapter = adapter.constructor as new (config: object, options: object) => object;
  return new Client({ log: [], adapter: new Adapter({ ...adapter.config, password: adapter.config.password, max: 1, min: 0, idleTimeoutMillis: IDLE,
    connectionTimeoutMillis: CONNECT, allowExitOnIdle: true, application_name: 'but-why', log: undefined, onConnect: undefined, verify: undefined,
  }, { schema: adapter.options?.schema }) });
}
