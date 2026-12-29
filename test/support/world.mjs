import assert from 'node:assert/strict';
import { answerPage } from '../../dist/collector/api.js';
import { HistoryStore } from '../../dist/collector/store.js';
import { cardView } from '../../dist/shared/sentences.js';
import { shownAs } from './history.mjs';

const siteOf = (place) => ({ file: place.slice(0, place.lastIndexOf(':')), line: Number(place.slice(place.lastIndexOf(':') + 1)) });
/** Where a query comes from: a line, or the calls that led to it, the innermost first. After "@": the function around it, and which call in there. */
const placeOf = (place) => {
  if (!Array.isArray(place)) return { site: siteOf(place) };
  const stack = place.map((one) => {
    const [line, block = one] = one.split('@'), [name, spot = '1'] = block.split(' ');
    return { ...siteOf(line), block: name, spot };
  });
  return { site: { file: stack[0].file, line: stack[0].line }, stack };
};
const json = (value) => JSON.parse(JSON.stringify(value ?? null));

/** Objects that hold the value on screen, as the page finds them. */
export const inAnswer = (requestId, key, siblings, more) => ({ from: 'json', requestId, key, siblings, distance: 99, row: 'none', passed: false, asProp: false, ...more });
export const inReact = (key, siblings, more) => ({ from: 'react', requestId: null, key, siblings, distance: 1, row: 'none', passed: false, asProp: false, ...more });

/**
 * The real history and the real answers to the page. Only what the app and the page report is written by hand, every event a millisecond after the one before.
 * `tables`: `{ users: { id: 'text!', coins: 'int4' } }`, with `!` at the primary key. Null: the app uses no database that the tool can see. `models`: `{ User: ['users', { id: 'String', coins: 'Int' }] }`.
 * `limits`: how much the history keeps.
 */
export function world(tables, models = {}, limits = undefined) {
  const store = new HistoryStore(limits), names = Object.keys(tables ?? {});
  const tableId = (table) => 20_000 + names.indexOf(table), columnId = (table, column) => Object.keys(tables[table]).indexOf(column) + 1;
  let at = 1_000, clicks = 0, waiting = tables === null ? [] : [
    { t: 'catalog', db: 'local', identity: 'app:1', name: 'app', searchPath: ['public'], timeZone: null, columns: names.flatMap((table) => Object.entries(tables[table]).map(([column, type]) =>
      ({ tableId: tableId(table), schema: 'public', table, columnId: columnId(table, column), column, type: type.replace('!', ''), primaryKey: type.endsWith('!') }))) },
    { t: 'models', db: 'local', models: Object.fromEntries(Object.entries(models).map(([model, [table, fields]]) =>
      [model, { schema: null, table, fields: Object.entries(fields).map(([name, type]) => ({ name, column: name, kind: 'scalar', type, labels: null })) }])) },
  ];
  const tell = (event) => { waiting.push({ at: ++at, ...event }); return steps; };
  const arrive = async () => { const events = waiting; waiting = []; await store.add(events, 'run'); };
  const sources = (now) => ({ store, root: () => null, readNow: async () => (now === undefined ? { error: 'timeout' } : now === 'gone' ? { gone: true } : now?.error ? now : { stored: now === null ? null : String(now) }) });
  const ask = async (name, body, now, late) => { await arrive(); return json(await answerPage(sources(now), name, json(body), late)); };

  const steps = {
    store, arrive,
    /** `parent`: the request that led to this one. `click`: the button that did. `sameClick`: with the click before. `page`: false if the page does not know this request, or belongs to another tab. */
    request(id, line, { parent, click, sameClick = false, page = !parent } = {}) {
      const [method, path] = line.split(' ');
      tell({ t: 'request', id, method, path });
      if (parent) tell({ t: 'child', parent, id });
      // The page keeps quiet about a GET that no click started.
      if (page && (click || method !== 'GET')) waiting.push({ t: 'initiator', tab: 'tab', requestId: id, clickId: click ? `c${sameClick ? clicks : ++clicks}` : null, label: click ?? null });
      return steps;
    },
    response: (id, status = 200) => tell({ t: 'response', id, status }),
    /** The request went on to a server on this machine that has no tool. `answered` false: the connection broke, and nobody knows what is behind it. */
    beyond: (id, { answered = true } = {}) => tell({ t: 'child', parent: id, id: null, ...(answered && { unwatched: true }) }),
    /** Under load the app has dropped something that this request did. */
    dropped: (requestId) => tell({ t: 'dropped', requestId }),
    wait: (ms) => { at += ms; return steps; },
    tx: (tx, state) => tell({ t: 'tx', tx, state, savepoint: null }),
    /** `rows`: what came back, all of it from `table`. `rowCount` null: the driver did not say it. `as`: the names in the code of columns that have another one. */
    sql(requestId, place, text, params = [], { table, rows = [], as = {}, rowCount, tx = null, error = null, truncated = false, at: given, secrets, moreSecrets } = {}) {
      const columns = Object.keys(rows[0] ?? {});
      return tell({ t: 'sql', via: null, db: 'local', tx, text, params, truncated, rowCount: error ? null : rowCount === undefined ? rows.length : rowCount, error, requestId, ...placeOf(place),
        fields: columns.map((column) => ({ name: as[column] ?? column, codeName: null, tableId: tableId(table), columnId: columnId(table, column) })), rows: rows.map((row) => Object.values(row)), ...(secrets && { secrets }), ...(moreSecrets && { moreSecrets }), ...(given ? { at: given } : {}) });
    },
    prisma: (requestId, place, model, action, args, result, { tx = null, error = null } = {}) =>
      tell({ t: 'objects', via: 'prisma', db: 'local', tx, model, action, args, result, truncated: false, error, requestId, ...placeOf(place) }),

    /** `late`: the app has not sent everything yet when the page asks. */
    card: (shown, requestIds, now, { late, ...more } = {}) => ask('card', { requestIds, shown, label: null, page: '/', lang: 'en', ...more }, now, late),
    xray: (items, requestIds) => ask('xray', { requestIds, items }),
    last: (requestIds, page = '/', lang = 'en') => ask('last', { requestIds, tab: 'tab', page, lang }),
    /** The likely cause and the lines it names, or "no". The card, its text for the AI and the X-ray have to agree. */
    async cause(text, requestIds, now, more) {
      const shown = shownAs(String(text), more), card = await steps.card(shown, requestIds, now), [mark] = await steps.xray([shown], requestIds);
      const found = card.diagnoses.find(({ kind }) => kind === 'stale'), lost = card.diagnoses.find(({ kind }) => kind === 'lost-update');
      const titles = [...(found ? ['Likely cause: stale screen'] : []), ...(lost ? ['Likely cause: lost write'] : [])];
      assert.deepEqual(cardView(card, 'en').causes.map(({ title }) => title), titles, 'the card');
      assert.deepEqual(card.prompt.match(/^Likely cause: [\w ]+/gm) ?? [], titles, 'the text for the AI');
      // Only the database knows of a change that nobody saw, or what an atomic write left behind.
      if (!found || (found.writer && (found.writer.how === 'deleted' || found.writer.stored !== undefined))) assert.equal(mark.stale, found !== undefined, 'the X-ray');
      const at = (write) => (write ? `${write.site.file}:${write.site.line}` : 'unseen');
      return [...(found ? [`stale: ${at(found.writer)}`] : []), ...(lost ? [`lost: ${at(lost.winner)} over ${at(lost.overwritten)}`] : [])].join(', ') || 'no';
    },
  };
  return steps;
}
