/** A column of a catalog from its type: `numeric(10,2)*`. `*` marks the primary key, `=qty,price` a column that is computed from these. What a column does not have is left out. */
export function typed(text) {
  const [, type, length, scale, key, sources] = /^(\w+)(?:\((\d+)(?:,(-?\d+))?\))?(\*?)(?:=(.*))?$/.exec(text);
  const modifier = type === 'numeric' ? (Number(length) << 16 | Number(scale ?? 0) & 0x7ff) + 4 : type.startsWith('time') ? Number(length) : Number(length) + 4;
  return { type, primaryKey: key === '*', ...(length ? { modifier } : {}), ...(sources === undefined ? {} : { generated: sources.split(',').filter(Boolean) }) };
}

/** The same catalog with a mark at one table, for example `view`. */
export const marked = (catalog, table, mark, value = true) => ({ ...catalog, columns: catalog.columns.map((column) => (column.table === table ? { ...column, [mark]: value } : column)) });

const EVENTS = { insert: 4, delete: 8, update: 16 };
/** The same catalog with a trigger on one table that runs before each of these events. */
export const triggered = (catalog, table, ...events) => marked(catalog, table, 'triggered', events.reduce((bits, event) => bits | EVENTS[event], 0));
