import type { Catalog, Cell } from '../shared/protocol.js';
import { systemTexts } from '../shared/text.js';
import { KEEP, noWay, type Ask, type Questions } from './types.js';

// One text: every library gives it back unchanged, whatever type parsers the app has set.
// `attgenerated` is read by its name, because Postgres 11 does not have it. What a generated column is computed from hangs on the column up to Postgres 14,
// later on its default. The bits of `tgtype`: 1 for each row, 2 before, 4 insert, 8 delete, 16 update. A trigger can also stand on a partition alone.
const CATALOG = `select json_build_object(
  'version', version(),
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

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** `shifted`: the app sees `timestamptz` moved by the session's time zone, so the catalog names that zone. */
export class Postgres implements Questions {
  private keyTypes = new Map<string, string>();              // only columns of primary keys, as SQL writes the type

  constructor(private readonly shifted = false) {}

  async catalog(ask: Ask, keep: number): Promise<Omit<Catalog, 'db'>> {
    const [row] = await ask(CATALOG, [], keep);
    const { version, identity, name, searchPath, timeZone, columns } = JSON.parse(String(row![0])) as
      { version: string; identity: string; name: string; searchPath: string[]; timeZone: string; columns: CatalogRow[] };
    if (version.includes('emcc')) throw noWay(systemTexts().tool.pglite);              // PGlite again, where nothing told it before
    this.keyTypes = new Map(columns.flatMap(([, schema, table, , column, , keyType]) =>
      keyType === null ? [] : [[JSON.stringify([schema, table, column]), keyType] as const]));
    return { identity, name, searchPath, timeZone: this.shifted ? timeZone : null,
      columns: columns.map(([tableId, schema, table, columnId, column, type, keyType, modifier, generated, view, triggered]) =>
        ({ tableId, schema, table, columnId, column, type, primaryKey: keyType !== null, modifier, generated, view, triggered })) };
  }

  private typeOf({ schema, table }: Cell, column: string): string | undefined {
    return this.keyTypes.get(JSON.stringify([schema, table, column]));
  }

  knows(cell: Cell): boolean {
    return Object.keys(cell.key ?? {}).every((column) => this.typeOf(cell, column));
  }

  async cell(ask: Ask, cell: Cell): Promise<string | null | undefined> {
    const key = Object.entries(cell.key ?? {}), table = `${quote(cell.schema)}.${quote(cell.table)}`;
    const where = key.map(([column, ], i) => {
      const type = this.typeOf(cell, column);
      if (!type) throw Object.assign(new Error(`${column} is not in the primary key of ${table}`), { code: '42703' });
      // Compared as its own type: only so can Postgres use the index. The key of a moment is cut to the millisecond, the row holds more.
      const given = `$${i + 1}::${type}`;
      return type.startsWith('timestamp') ? `${quote(column)} >= ${given} and ${quote(column)} < ${given} + interval '1 millisecond'` : `${quote(column)} = ${given}`;
    });
    const rows = await ask(`select ${quote(cell.column)}::text from ${table} where ${where.join(' and ')} limit 2`, key.map(([, value]) => value), KEEP);
    if (rows.length > 1) throw new Error('More than one row has this key');
    if (rows[0]) return rows[0][0] as string | null;
    const [hidden] = await ask('select row_security_active($1::text)::text', [table], KEEP);
    if (hidden![0] === 'true') throw new Error('Row security may hide this row');
    return undefined;
  }
}
