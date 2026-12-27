/** A column of a catalog from its type: `numeric(10,2)*`. `*` marks the primary key, `=qty,price` a column that is computed from these. What a column does not have is left out. */
export function typed(text) {
  const [, type, length, scale, key, sources] = /^(\w+)(?:\((\d+)(?:,(-?\d+))?\))?(\*?)(?:=(.*))?$/.exec(text);
  const modifier = type === 'numeric' ? (Number(length) << 16 | Number(scale ?? 0) & 0x7ff) + 4 : type.startsWith('time') ? Number(length) : Number(length) + 4;
  return { type, primaryKey: key === '*', ...(length ? { modifier } : {}), ...(sources === undefined ? {} : { generated: sources.split(',').filter(Boolean) }) };
}

/** The same catalog with a mark at one table: `view` or `triggered`. */
export const marked = (catalog, table, mark) => ({ ...catalog, columns: catalog.columns.map((column) => (column.table === table ? { ...column, [mark]: true } : column)) });
