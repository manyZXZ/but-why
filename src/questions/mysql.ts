import type { Catalog, CatalogColumn, Cell, Scalar } from '../shared/protocol.js';
import { cutsOff, isPlainMode, roundsUp } from '../shared/rules.js';
import { KEEP, type Ask, type Questions } from './types.js';

type Row = [schema: string, table: string, position: number, column: string, dataType: string, columnType: string, length: Scalar, precision: Scalar, scale: Scalar,
  fraction: Scalar, key: string, extra: string, expression: string | null, collation: string | null];

const IN_ALL = `not in ('information_schema', 'performance_schema', 'mysql', 'sys')`;
const SETTINGS = ['version', 'server_uuid', 'hostname', 'port', 'datadir', 'sql_mode', 'time_zone', 'auto_increment_increment'];
const BEFORE_INSERT = 4, BEFORE_UPDATE = 16;

const quote = (name: string): string => `\`${name.replaceAll('`', '``')}\``;
const idOf = (...names: string[]): string => JSON.stringify(names);

export class Mysql implements Questions {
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
        ...(/\binvisible\b/i.test(extra) && { hidden: true as const }),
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
