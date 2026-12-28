import { randomUUID } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';
import type { Catalog, CatalogColumn, Cell, Scalar } from '../shared/protocol.js';
import { cutsOff, roundsUp } from '../shared/rules.js';
import { systemTexts } from '../shared/text.js';
import { isPlainMode } from './mysql-text.js';
import { addReader, classOf, KEEP, letGo, LIMIT, overOneLine, ownSocketOf, sayNothing, take, type Ask, type Questions, type Stream } from './reader.js';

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

type Row = [schema: string, table: string, position: number, column: string, dataType: string, columnType: string, length: Scalar, precision: Scalar, scale: Scalar,
  fraction: Scalar, key: string, extra: string, expression: string | null, collation: string | null];

const IN_ALL = `not in ('information_schema', 'performance_schema', 'mysql', 'sys')`;
const SETTINGS = ['version', 'server_uuid', 'hostname', 'port', 'datadir', 'sql_mode', 'time_zone', 'auto_increment_increment'];
const BEFORE_INSERT = 4, BEFORE_UPDATE = 16;

const quote = (name: string): string => `\`${name.replaceAll('`', '``')}\``;
const idOf = (...names: string[]): string => JSON.stringify(names);

class Mysql implements Questions {
  private readonly keys = new Map<string, string>();         // of the columns of primary keys: how to compare one with a text
  private readonly values = new Map<string, string>();       // of all columns: what to ask for, with `$` for the column

  constructor(private readonly database: string | null, private readonly zone: string | null, private readonly isMaria: boolean, private readonly ownMode: boolean, private readonly ownSteps: boolean) {}

  async catalog(ask: Ask, keep: number): Promise<Omit<Catalog, 'db'>> {
    const set = Object.fromEntries(await ask(`show variables where variable_name in (${SETTINGS.map((name) => `'${name}'`).join(', ')})`, [], keep)) as Record<string, string | undefined>;
    const timeZone = await zoneOf(ask, this.zone ?? set.time_zone ?? 'SYSTEM', keep);
    // An app can name any database of its server. When there are too many to ask for all of them, the current one has to do.
    const parts = await this.tables(ask, IN_ALL, keep).catch((error: Error) => {
      if (!this.database) throw error;
      return this.tables(ask, '= database()', keep);
    });
    return { dialect: 'mysql', name: this.database ?? '', searchPath: this.database ? [this.database] : [], timeZone,
      identity: [set.server_uuid ?? set.datadir, set.hostname, set.port].join(':'), columns: this.columns(parts, set, timeZone) };
  }

  private async tables(ask: Ask, which: string, keep: number): Promise<{ rows: Row[]; views: Set<string>; unique: Set<string>; triggers: Scalar[][]; grants: string[] }> {
    const rows = await ask(`select table_schema, table_name, ordinal_position, column_name, data_type, column_type, character_maximum_length, numeric_precision, numeric_scale,
      datetime_precision, column_key, extra, generation_expression, collation_name from information_schema.columns where table_schema ${which} order by table_schema, table_name, ordinal_position`, [], keep);
    const views = await ask(`select table_schema, table_name from information_schema.tables where table_type like '%VIEW%' and table_schema ${which}`, [], keep);
    const triggers = await ask(`select event_object_schema, event_object_table, event_manipulation from information_schema.triggers
      where action_timing = 'BEFORE' and event_object_schema ${which}`, [], keep);
    const unique = await ask(`select distinct table_schema, table_name from information_schema.statistics where non_unique = 0 and index_name <> 'PRIMARY' and table_schema ${which}`, [], keep);
    const grants = (await ask('show grants', [], keep)).map(([grant]) => String(grant));
    const idsOf = (tables: Scalar[][]): Set<string> => new Set(tables.map(([schema, table]) => idOf(String(schema), String(table))));
    return { rows: rows as Row[], views: idsOf(views), unique: idsOf(unique), triggers, grants };
  }

  private columns({ rows, views, unique, triggers, grants }: Awaited<ReturnType<Mysql['tables']>>, set: Record<string, string | undefined>, timeZone: string | null): CatalogColumn[] {
    const modes = set.sql_mode ?? '', isPlain = !this.ownMode && isPlainMode(modes);
    const cutsTime = this.isMaria ? !modes.includes('TIME_ROUND_FRACTIONAL') : modes.includes('TIME_TRUNCATE_FRACTIONAL');
    // Without a strict mode MySQL changes what does not fit and says nothing, just as a trigger can.
    const changed = new Map<string, number>(), always = isPlain ? 0 : BEFORE_INSERT | BEFORE_UPDATE, seesTriggers = triggersSeenWith(grants);
    for (const [schema, table, event] of triggers) {
      const id = idOf(String(schema), String(table)), bit = event === 'INSERT' ? BEFORE_INSERT : event === 'UPDATE' ? BEFORE_UPDATE : 0;
      changed.set(id, (changed.get(id) ?? 0) | bit);
    }
    const ids = new Map<string, number>(), names = new Map<string, string[]>(), keyed = new Set<string>();
    for (const [schema, table, , column, , , , , , , key] of rows) {
      const id = idOf(schema, table);
      if (!ids.has(id) && !seesTriggers(schema, table)) changed.set(id, BEFORE_INSERT | BEFORE_UPDATE);
      if (key === 'PRI') keyed.add(id);
      if (!ids.has(id)) ids.set(id, ids.size + 1);
      names.set(id, [...names.get(id) ?? [], column]);
    }
    this.keys.clear();
    return rows.map((row) => {
      const [schema, table, position, column, , columnType, , , , , key, extra, expression, collation] = row, id = idOf(schema, table), primaryKey = key === 'PRI';
      const isAnyCase = collation?.endsWith('_ci') === true, isTurkish = /_(?:tr|turkish)_/.test(collation ?? '');
      let [type, modifier] = typeOf(row, timeZone !== null, cutsTime);
      if (isTurkish && isAnyCase && /^(?:text|varchar|bpchar)$/.test(type)) [type, modifier] = ['citext', -1];         // there `I` and `i` are two letters
      this.values.set(idOf(schema, table, column), this.valueOf(row, type));
      if (primaryKey) this.keys.set(idOf(schema, table, column), comparedWith(row, type));
      const labels = type === 'enum' ? [...String(columnType).matchAll(/'((?:[^']|'')*)'/g)].map(([, label]) => label!.replaceAll("''", "'")) : null;
      return { tableId: ids.get(id)!, schema, table, columnId: Number(position), column, type, primaryKey, modifier,
        generated: sourcesOf(expression, names.get(id)!), view: views.has(id), triggered: (changed.get(id) ?? 0) | always,
        // Several new rows are only numbered one by one where the server does not leave gaps, as in a cluster.
        ...(/\bauto_increment\b/i.test(extra) && !this.ownSteps && (set.auto_increment_increment ?? '1') === '1' && { auto: true as const }),
        ...(labels && { labels }), ...(isAnyCase && !isTurkish && { anyCase: true as const }), ...(/\bon update\b/i.test(extra) && { onUpdate: true as const }),
        ...(keyed.has(id) && !unique.has(id) && { onlyKey: true as const }) };
    });
  }

  private valueOf([, , , , dataType]: Row, type: string): string {
    if (type === 'timestamptz') return 'unix_timestamp($)';  // the moment itself, so that no time zone matters
    if (dataType === 'timestamp' && this.zone !== null) return `convert_tz($, @@session.time_zone, '${plainZone(this.zone)}')`;
    return type === 'bytea' || type === 'bit' ? 'hex($)' : '$';
  }

  knows({ schema, table, key, column }: Cell): boolean {
    return this.values.has(idOf(schema, table, column)) && Object.keys(key ?? {}).every((name) => this.keys.has(idOf(schema, table, name)));
  }

  async cell(ask: Ask, { schema, table, key, column }: Cell): Promise<string | null | undefined> {
    const place = `${quote(schema)}.${quote(table)}`, value = this.values.get(idOf(schema, table, column)) ?? '$';
    const params: Scalar[] = [];
    const where = Object.entries(key ?? {}).map(([one, value]) => {
      const compared = this.keys.get(idOf(schema, table, one));
      if (!compared) throw Object.assign(new Error(`${one} is not in the primary key of ${place}`), { code: '42703' });
      const text = compared.replaceAll('$', () => quote(one));
      for (const _ of text.matchAll(/\?/g)) params.push(value);
      return text;
    });
    const rows = await ask(`select cast(${value.replace('$', () => quote(column))} as char) from ${place} where ${where.join(' and ')} limit 2`, params, KEEP);
    if (rows.length > 1) throw new Error('More than one row has this key');
    const [text] = rows[0] ?? [];
    if (!value.startsWith('unix_timestamp') || typeof text !== 'string') return text as string | null | undefined;
    return new Date(Math.floor(Number(text) * 1_000 + 1e-4)).toISOString();
  }
}

/** Whether this user would see the triggers of a table. MySQL hides them from everybody without the right to make some, and then nobody knows what they change. */
function triggersSeenWith(grants: string[]): (schema: string, table: string) => boolean {
  const rights = grants.flatMap((grant) => {
    const [, privileges = '', schema, table] = /^GRANT (.+?) ON (\*|[`"].+?[`"])\.(\*|[`"].+[`"]) TO /.exec(grant) ?? [];
    if (!schema || !table || !/\bTRIGGER\b|^ALL PRIVILEGES$/.test(privileges)) return [];
    const plain = (name: string): string => name.slice(1, -1).replaceAll('``', '`');
    // The name of a database is a pattern as LIKE takes it.
    const pattern = schema === '*' ? /^/ : new RegExp(`^${plain(schema).replace(/\\?[^]/g, (one) => (one === '%' ? '.*' : one === '_' ? '.' : one.at(-1)!.replace(/[^\w]/, '\\$&')))}$`, 'is');
    return [{ pattern, table: table === '*' ? null : plain(table) }];
  });
  return (schema, table) => rights.some((right) => right.pattern.test(schema) && (right.table ?? table) === table);
}

/** The type of Postgres that holds the same, and its modifier. A name that Postgres does not have: nobody can tell from what was written what the column holds. */
function typeOf([, , , , dataType, columnType, length, precision, scale, fraction]: Row, hasZone: boolean, cutsTime: boolean): [type: string, modifier: number] {
  const isUnsigned = columnType.includes('unsigned'), time = (cutsTime ? cutsOff : roundsUp)(Number(fraction ?? 0)), sized = Number(length) + 4;
  switch (dataType) {
    case 'tinyint': return ['int2', -1];
    case 'smallint': return [isUnsigned ? 'int4' : 'int2', -1];
    case 'mediumint': return ['int4', -1];
    case 'int': return [isUnsigned ? 'int8' : 'int4', -1];
    case 'bigint': return ['int8', -1];
    case 'decimal': return ['numeric', ((Number(precision) << 16) | Number(scale)) + 4];
    case 'float': return ['float', scale === null ? -1 : Number(scale)];
    case 'double': return ['float8', scale === null ? -1 : Number(scale)];
    case 'date': return ['date', cutsTime ? -1 : time];
    case 'varchar': return ['varchar', sized];
    case 'char': return ['bpchar', sized];
    case 'tinytext': case 'text': case 'mediumtext': case 'longtext': return ['text', -1];
    case 'binary': case 'varbinary': case 'tinyblob': case 'blob': case 'mediumblob': case 'longblob': return ['bytea', -1];
    case 'datetime': return ['timestamp', time];
    case 'timestamp': return [hasZone ? 'timestamptz' : 'timestamp', time];
    case 'time': return ['time', time];
    default: return [dataType, -1];                          // enum, json and uuid are called the same
  }
}

/** How a column of a key, `$`, is compared with the text of `storedText`, `?`: as its own type, so that MySQL uses the index and rounds nothing. */
function comparedWith([, , , , dataType, columnType, , precision, scale]: Row, type: string): string {
  const text = 'cast(? as char)';                            // without it MySQL takes the `?` for a signed number, and cuts a larger one
  const moment = (given: string): string => `$ >= ${given} and $ < ${given} + interval 1000 microsecond`;       // the key is cut to the millisecond
  if (type === 'timestamptz') return moment(`cast(convert_tz(cast(replace(replace(${text}, 'T', ' '), 'Z', '') as datetime(6)), '+00:00', @@session.time_zone) as datetime(6))`);
  if (type === 'timestamp') return moment(`cast(${text} as datetime(6))`);
  if (/int$|^year$/.test(dataType)) return `$ = cast(${text} as ${columnType.includes('unsigned') ? 'unsigned' : 'signed'})`;
  if (type === 'numeric') return `$ = cast(${text} as decimal(${precision}, ${scale}))`;
  if (type === 'date') return `$ = cast(${text} as date)`;
  return type === 'time' ? `$ = cast(${text} as time(6))` : '$ = ?';
}

/** The columns that this one is computed from. Null: it is not. */
function sourcesOf(expression: string | null, all: string[]): string[] | null {
  if (!expression) return null;
  const named = new Set([...expression.matchAll(/`((?:[^`]|``)+)`/g)].map(([, name]) => name!.replaceAll('``', '`').toLowerCase()));
  return all.filter((name) => named.has(name.toLowerCase()));
}

const plainZone = (zone: string): string => zone.replaceAll(/['\\]/g, '');
const MOMENTS = Array.from({ length: 28 }, (_, i) => ['01-15', '04-05', '07-15', '10-29'].map((day) => `${2000 + i}-${day} 12:00:00`)).flat();

/** A name for this time zone of the session that JavaScript knows and that shows the same clock at all times. Null: there is none. `SYSTEM` says nothing about it. */
async function zoneOf(ask: Ask, zone: string, keep: number): Promise<string | null> {
  const [clocks = []] = await ask(`select ${MOMENTS.map((moment) => `cast(convert_tz('${moment}', '+00:00', '${plainZone(zone)}') as char)`).join(', ')}`, [], keep);
  const inUtc = MOMENTS.map((moment) => Date.parse(`${moment.replace(' ', 'T')}Z`));
  const shown = clocks.map((clock) => Date.parse(`${String(clock).replace(' ', 'T')}Z`));
  const minutes = (shown.at(-1)! - inUtc.at(-1)!) / 60_000, hours = minutes / 60;
  const fixed = minutes === 0 ? 'UTC' : Number.isInteger(hours) ? `Etc/GMT${hours < 0 ? '+' : '-'}${Math.abs(hours)}`
    : `${minutes < 0 ? '-' : '+'}${String(Math.trunc(Math.abs(hours))).padStart(2, '0')}:${String(Math.abs(minutes) % 60).padStart(2, '0')}`;
  // Not every Node version knows an offset by its own name.
  return (/^[+-]/.test(zone) ? [fixed] : [zone, Intl.DateTimeFormat().resolvedOptions().timeZone, fixed]).find((name) => {
    try {
      const clock = new Intl.DateTimeFormat('sv-SE', { timeZone: name, dateStyle: 'short', timeStyle: 'medium' });
      return inUtc.every((at, i) => Date.parse(`${clock.format(at).replace(' ', 'T')}Z`) === shown[i]);
    } catch {
      return false;                                          // JavaScript does not know the name
    }
  }) ?? null;
}
