import { sameValue } from '../../dist/shared/value.js';

export const cellOf = (table, key, column) => ({ db: 'app', schema: 'public', table, key, column });
const siteOf = (place) => {
  const parts = place?.match(/^(.*):(\d+)$/);
  return parts ? { file: parts[1], line: Number(parts[2]) } : null;
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const newestFirst = (list) => [...list].sort((a, b) => b.at - a.at);
/** As the real history: every table and line that a request wrote, once. */
const noteWrite = (request, table, site) => {
  const one = { table: table && { db: table.db, schema: table.schema, table: table.table }, site };
  if (!request.wrote.some((other) => same(other, one))) request.wrote.push(one);
};
const onlyReads = (method) => ['GET', 'HEAD', 'OPTIONS'].includes(method);

/** A history from plain data. Every step happens one millisecond after the one before, unless it says `at`. */
export function story() {
  let at = 0, no = 0;
  const requests = new Map(), reads = [], writes = [], tableWrites = [];
  const when = (given) => { at = Math.max(at + 1, given ?? 0); return given ?? at; };

  const steps = {
    send(id, line, { status = 200, click = null, label = click, tab = 'tab', at: given, ...rest } = {}) {
      const [method, path] = line.split(' ');
      requests.set(id, { id, run: 'run', method, path, status, at: when(given), tab, clickId: click, label, writes: 0, tableWrites: [], rolledBack: null,
        queries: [], errors: [], wrote: [], truncated: false, unanswered: false, unwatched: false, ...rest });
      return steps;
    },
    read(requestId, cell, value, { site, at: given, stored = value === null ? null : String(value), fromWrite = false, codeName = cell.column, keyNames = {} } = {}) {
      reads.push({ requestId, site: siteOf(site), at: when(given), cell, codeName, keyNames, value, stored, fromWrite, no: ++no });
      requests.get(requestId)?.queries.push(siteOf(site));
      return steps;
    },
    write(requestId, cell, value, { site, how = 'literal', at: given, ranAt, added, stored = value === undefined || value === null ? value : String(value) } = {}) {
      const time = when(given);
      writes.push({ requestId, site: siteOf(site), at: time, ranAt: ranAt ?? time, cell, value, stored, how, ...(added !== undefined && { added }) });
      const request = requests.get(requestId);
      if (request) {
        request.writes++;
        noteWrite(request, cell, siteOf(site));
      }
      return steps;
    },
    /** A write whose row is not known, or one that changed nothing. */
    change(requestId, table, rows, { site, columns = null, zeroIsFine = false, key = null, how, at: given, ranAt } = {}) {
      const write = { requestId, site: siteOf(site), at: when(given), table: table && { db: 'app', schema: 'public', table }, columns, rows, zeroIsFine, key, ...(how && { how }), ...(ranAt !== undefined && { ranAt }) };
      const request = requests.get(requestId);
      request?.tableWrites.push(write);
      if (rows === 0) return steps;
      tableWrites.push(write);
      if (request) {
        request.writes++;
        noteWrite(request, write.table, write.site);
      }
      return steps;
    },
    fail(requestId, code, message, { site, write = true } = {}) {
      requests.get(requestId).errors.push({ code, message, site: siteOf(site), write });
      return steps;
    },
    rollBack(requestId, site) {
      requests.get(requestId).rolledBack = siteOf(site);
      return steps;
    },

    /** What the page reports: which tab sent a request, and which click started it. */
    async add(events) {
      for (const { requestId, tab, clickId, label } of events) if (requests.has(requestId)) Object.assign(requests.get(requestId), { tab, clickId, label });
    },
    requests: (...ids) => ids.map((id) => requests.get(id)),
    secrets: () => [],
    hasMoreSecrets: () => false,
    reads: (ids) => reads.filter(({ requestId }) => ids.includes(requestId)),
    find(text, locales, ids) {
      const fits = reads.filter(({ value }) => sameValue(text, value, locales)), known = steps.reads(ids);
      return { fed: fits.filter((read) => known.includes(read)), older: fits.filter((read) => !known.some(({ cell }) => same(cell, read.cell))) };
    },
    rowsWithKey(value) {
      const rows = new Map();
      for (const { cell: { db, schema, table, key }, codeName, value: seen } of reads) {
        if (!key || !Object.values(key).includes(value)) continue;
        const id = JSON.stringify([table, key]), row = rows.get(id) ?? { table: { db, schema, table }, key, values: {} };
        row.values[codeName] = seen;
        rows.set(id, row);
      }
      return [...rows.values()];
    },
    writes: (cell) => newestFirst(writes.filter((write) => same(write.cell, cell))),
    looks: (cell) => reads.filter((read) => !read.fromWrite && same(read.cell, cell)).sort((a, b) => a.at - b.at)
      .map((read) => { const from = requests.get(read.requestId)?.at ?? read.at; return { read, since: from, from, isSure: true }; }),
    tableWrites: (table) => newestFirst(tableWrites.filter((write) => !write.table || write.table.table === table.table)),
    request: (id) => requests.get(id),
    forgot: () => false,
    heardOf: () => true,
    outermost: (id) => id,
    together: (id) => [id],
    firstSeen: ({ table, key }) => [...reads, ...writes].filter(({ cell }) => cell.table === table && same(cell.key, key)).sort((a, b) => a.at - b.at)[0] ?? null,
    action(tab) {
      const sent = newestFirst([...requests.values()].filter((request) => request.tab !== null && request.tab === tab));
      const click = sent.find(({ clickId, method }) => clickId && !onlyReads(method))?.clickId;
      return click ? sent.filter(({ clickId }) => clickId === click).reverse() : sent.filter(({ method }) => !onlyReads(method)).slice(0, 1);
    },
    forgotWrites: false,
    queried: () => true,
  };
  return steps;
}

/** What the card asks: this history, the current value of every cell (`null`: cannot be read) and the project folder. */
export const sourcesOf = (store, now = null, root = null) =>
  ({ store, readNow: async () => (now === null ? { error: 'timeout' } : typeof now === 'object' ? now : { stored: String(now) }), root: () => root });

export const shownAs = (text, more = {}) => ({ text, locales: ['en'], evidence: [], rowHints: [], rival: false, literal: false, cut: false, held: [], single: false, ...more });
