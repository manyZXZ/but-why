import { storedText } from '../../dist/collector/stored.js';
import { typed } from './catalog.mjs';

/**
 * A catalog for MySQL or SQLite from lines like `items: id int8*!, name text`. Behind a type: `!` for a column that numbers new rows,
 * `^` for one that gets the time of each UPDATE, `~` for one whose texts are the same in any letters. Behind the name of a table: `+` when its primary key is not its only unique one.
 */
export function otherCatalog(dialect, tables, more = {}) {
  const schema = dialect === 'mysql' ? 'shop' : 'main';
  const columns = Object.entries(tables).flatMap(([name, list], at) => list.split(', ').map((entry, index) => {
    const [column, type] = entry.split(' '), marks = /[!^~]*$/.exec(type)[0];
    return { tableId: at + 1, schema, table: name.replace('+', ''), columnId: index + 1, column, modifier: -1, generated: null, view: false, triggered: 0, ...typed(type.slice(0, type.length - marks.length)),
      ...(marks.includes('!') && { auto: true }), ...(marks.includes('^') && { onUpdate: true }), ...(marks.includes('~') && { anyCase: true }), ...(!name.endsWith('+') && { onlyKey: true }) };
  }));
  return { dialect, db: 'local', identity: 'shop:5:1', name: 'shop', searchPath: [schema], columns, timeZone: null, ...more };
}

const nameOf = ({ table, key, column }) => `${table}.${Object.values(key).join('+')}.${column}`;
const columnOf = (catalog, cell) => catalog.columns.find(({ table, column }) => table === cell.table && column === cell.column);

/** Every cell of these rows, by the name of its row: `rows(table)` gives all rows of one table as objects. */
export async function everything(catalog, rows) {
  const cells = new Map();
  for (const table of new Set(catalog.columns.filter(({ view }) => !view).map(({ table }) => table))) {
    const columns = catalog.columns.filter((one) => one.table === table), text = (row, { column, type }) => { const is = storedText(row[column] ?? null, type); return is === undefined ? `? ${row[column]}` : is; };
    for (const row of await rows(table)) {
      const key = Object.fromEntries(columns.filter(({ primaryKey }) => primaryKey).map((column) => [column.column, text(row, column)]));
      for (const column of columns) cells.set(nameOf({ table, key, column: column.column }), text(row, column));
    }
  }
  return cells;
}

/** What is not true in what is said about a statement. `before` and `after`: every cell. `count`: how many rows it left or took away. */
export function untrue(catalog, { text, rowCount: count }, { reads, writes, tableWrites }, before, after) {
  const problems = [], said = new Set(writes.map(({ cell }) => nameOf(cell))), word = /^\s*(?:\/\*.*?\*\/)?\s*(\w+)/.exec(text)[1].toLowerCase(), isDelete = word === 'delete';
  const rowOf = ({ table, key }) => (table ? `${table.table}.${key ? `${Object.values(key).join('+')}.` : ''}` : ''), endOf = (name) => name.split('.').at(-1);
  const isKeySet = writes.some(({ cell }) => columnOf(catalog, cell).primaryKey) && (word === 'update' || /\bduplicate key update\b/i.test(text) && before.size === after.size);
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(name) === after.get(name) || said.has(name)) continue;
    // With another key it is another row for us: what stayed as it was in it was not written.
    if (isKeySet && before.has(name) !== after.has(name)) continue;
    const isSaid = tableWrites.some((write) => write.rows !== 0 && name.startsWith(rowOf(write)) && (!write.columns || write.columns.includes(endOf(name)))
      && (write.how === 'insert' ? !before.has(name) : write.how === 'delete' ? !after.has(name) : true));
    if (!isSaid) problems.push(`${name} went from ${before.get(name)} to ${after.get(name)}, and nothing says so`);
  }
  const last = new Map(writes.map((write) => [nameOf(write.cell), write])), mayBeGone = tableWrites.some(({ how, columns }) => how === 'delete' || columns === null);
  for (const [name, { cell, stored, how }] of last) {
    if (how === 'deleted') { if (after.has(name)) problems.push(`${name} is not deleted`); continue; }
    if (!after.has(name)) { if (!mayBeGone) problems.push(`${name}: there is no such row`); continue; }
    if (stored !== undefined && stored !== after.get(name)) problems.push(`${name} is ${after.get(name)}, not ${stored}`);
    const { generated } = columnOf(catalog, cell);
    if (before.get(name) === after.get(name) && !/\breplace\b/i.test(text) && ![cell.column, ...generated ?? []].some((column) => new RegExp(`\\b${column}\\b|\\b(rowid|oid|_rowid_|default|values|select)\\b`, 'i').test(text)))
      problems.push(`${name} is said to be written, and it was not`);
  }
  for (const name of said) {
    const steps = writes.filter(({ cell }) => nameOf(cell) === name).map(({ added }) => added), sum = steps.reduce((all, added) => all + added, 0);
    if (!isKeySet && typeof before.get(name) === 'string' && !Number.isNaN(sum) && Number(after.get(name)) - Number(before.get(name)) !== sum) problems.push(`${name}: ${sum} was not added`);
  }
  const rows = new Set(writes.map(({ cell }) => nameOf({ ...cell, column: '' })));
  if (count > 0 && rows.size === count && catalog.dialect === 'sqlite' && tableWrites.some(({ how, table, key }) => how === 'change' && !(key && rows.has(nameOf({ ...table, key, column: '' })))))
    problems.push('it names its rows, and another one is in doubt');
  // One statement can meet a row twice, and the result shows it each time.
  const shown = new Map(reads.map((read, index) => [read.cell.key ? nameOf(read.cell) : index, read]));
  for (const { cell, stored } of shown.values()) {
    const places = isDelete ? before : after, all = () => [...before, ...after].some(([name, value]) => name.startsWith(`${cell.table}.`) && endOf(name) === cell.column && value === stored);
    if (stored === null && !cell.key || cell.key && mayBeGone && !places.has(nameOf(cell))) continue;                // a join without a match, or a row that a later one replaced
    // The app has seen it so, and a trigger of SQLite changed it afterwards. And who asks for one row of several sees it before a later one meets it again.
    if (word !== 'select' && columnOf(catalog, cell).triggered) continue;
    if (cell.key && word !== 'select' && tableWrites.some(({ rows, how }) => rows === null && how === 'change')) continue;
    if (cell.key ? places.get(nameOf(cell)) !== stored : !all()) problems.push(`${cell.key ? nameOf(cell) : `a ${cell.table}.${cell.column}`} was read as ${stored}, and it is ${cell.key ? places.get(nameOf(cell)) : 'nowhere'}`);
  }
  if (tableWrites.some(({ rows, zeroIsFine, table }) => rows === 0 && !zeroIsFine && !table)) problems.push('0 rows in an unknown table');
  return problems;
}

/** Always the same numbers. */
export function dice(seed = 7) {
  const below = (count) => (seed = seed * 48_271 % 2_147_483_647) % count, one = (list) => list[below(list.length)];
  return { below, one, maybe: (text, chance = 0.5) => (below(1000) < chance * 1000 ? text : '') };
}
