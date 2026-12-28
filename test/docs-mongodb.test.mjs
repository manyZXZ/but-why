import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { Decimal128, Int32, Long, ObjectId } from 'mongodb';
import { docCells } from '../dist/collector/docs.js';
import { HistoryStore } from '../dist/collector/store.js';
import { covers, isPlaced, listOf } from '../dist/shared/docs.js';
import { noMongo, startMongo } from './support/mongo.mjs';

const catalog = { t: 'catalog', db: 'local', dialect: 'mongodb', identity: 'mongo:1', name: 'bot', searchPath: [], timeZone: null, columns: [] };
let mongo;
before(async () => { if (!noMongo) mongo = await startMongo(); });
after(() => mongo?.stop());

/** A value as the hook hands it over. */
function kept(value) {
  if (value === null || ['string', 'boolean', 'number'].includes(typeof value)) return value;
  if (value === undefined) return null;
  if (Array.isArray(value)) return { list: value.map(kept) };
  if (value instanceof Date) return { is: 'Date', as: value.toISOString() };
  if (value instanceof Int32) return value.valueOf();
  if (value instanceof RegExp) return { is: 'RegExp', as: String(value) };
  if (value._bsontype) return { is: value._bsontype, as: String(value) };
  return { doc: Object.fromEntries(Object.entries(value).map(([name, one]) => [name, kept(one)])) };
}

// ---- Numbers that are the same in every run
let seed;
const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
const number = (most) => Math.floor(random() * most), one = (list) => list[number(list.length)], maybe = (chance) => random() < chance;

let made = 0;
const newId = () => new ObjectId((++made).toString(16).padStart(24, '0'));
const scalar = () => one([() => number(20), () => `t${number(9)}`, () => maybe(0.5), () => null, () => new Date(1_700_000_000_000 + number(1e9)), () => Long.fromString('9007199254740993'), () => Decimal128.fromString(`${number(50)}.50`),
  () => ({ x: number(3) }), () => [{ x: 1 }]])();
const element = () => ({ _id: newId(), count: number(9), note: `n${number(5)}`, ...(maybe(0.3) && { by: { name: `b${number(5)}` } }) });
const several = (make, most = 3) => Array.from({ length: number(most + 1) }, make);
const settings = () => ({ prefix: one(['!', '?', '.']), ...(maybe(0.6) && { welcome: { on: maybe(0.5), text: `w${number(5)}` } }), ...(maybe(0.4) && { limit: number(10) }) });
const document = () => ({ name: `d${number(50)}`, coins: number(100), read: maybe(0.5), settings: settings(), items: several(element), tags: several(() => `t${number(5)}`), logs: several(() => ({ text: `l${number(5)}`, n: number(4) })),
  members: { 123456789012345678: { xp: number(5) } }, ...(maybe(0.5) && { extra: scalar() }), ...(maybe(0.3) && { byYear: { 2026: { xp: number(5) } } }) });

/** An update as an application writes it, for a document that it has read. */
function changeOf(doc) {
  const items = doc.items ?? [], at = number(Math.max(1, items.length)), item = items[at], id = item?._id ?? newId(), field = one(['count', 'note']);
  const value = field === 'count' ? number(9) : `n${number(5)}`, taken = one(['coins', 'extra', 'settings.limit', 'settings.prefix', 'settings.welcome.on', 'members.123456789012345678.xp', 'fresh.one.two']);
  return one([
    () => [{ $set: { [taken]: scalar() } }],
    () => [{ $set: { name: `d${number(50)}`, 'settings.welcome.text': `w${number(5)}` }, $inc: { coins: number(9) - 4 }, $unset: { extra: '' } }],
    () => [{ $set: { settings: settings() } }],
    () => [{ $set: { items: several(element), tags: several(() => 'x') } }],
    () => [{ $set: { [`items.${at}.${field}`]: value } }],
    () => [{ $set: { [`items.${at}`]: maybe(0.5) && item ? { ...item, [field]: value } : element() } }],
    () => [{ $set: { [`items.${number(5)}.count`]: 1, [`logs.${number(3)}.n`]: 4, [`tags.${number(3)}`]: 'z' } }],
    () => [{ $set: { 'byYear.2026.xp': number(9) } }],
    () => [{ $set: { [`items.$.${field}`]: value } }, { more: { 'items._id': id } }],
    () => [{ $set: { [`items.$.${field}`]: value } }, { more: { items: { $elemMatch: { _id: id } } } }],
    () => [{ $set: { 'items.$.count': 8 } }, { more: { name: doc.name, 'items._id': id } }],
    () => [{ $set: { 'items.$.count': 7 } }, { more: { tags: { $in: ['t1', 't2', 't3', 'x'] }, 'items._id': id } }],
    () => [{ $set: { 'items.$[it].note': 'same', updatedAt: number(1e6) } }, { arrayFilters: [{ 'it._id': maybe(0.5) ? newId() : id }] }],
    () => [{ $inc: { 'items.$.count': 2 } }, { more: { items: { $elemMatch: { count: { $gt: 3 } } } } }],
    () => [{ $inc: { 'items.$.count': 2 } }, { more: { 'items._id': id, 'items.count': { $gt: 3 } } }],
    () => [{ $inc: { 'items.$[].count': 1, 'logs.$[].n': 1 } }],
    () => [{ $set: { 'items.$[it].count': number(9) } }, { arrayFilters: [{ 'it._id': id }] }],
    () => [{ $set: { 'items.$[it].count': number(9) } }, { arrayFilters: [{ 'it.count': { $gte: 3 } }] }],
    () => [{ $push: { items: element() } }],
    () => [{ $push: { items: { $each: several(element), ...(maybe(0.4) && { $position: 0 }), ...(maybe(0.3) && { $slice: -2 }), ...(maybe(0.3) && { $sort: { count: 1 } }) } } }],
    () => [{ $push: { tags: `t${number(5)}`, logs: { text: 'new', n: 1 } } }],
    () => [{ $addToSet: { tags: `t${number(5)}`, items: maybe(0.5) && item ? item : element() } }],
    () => [{ $pull: { items: { _id: id } } }],
    () => [{ $pull: { items: { _id: { $in: [id, newId()] } } } }],
    () => [{ $pull: { items: { _id: id, count: { $gt: 3 } } } }],
    () => [{ $pull: { items: { count: { $gt: 4 } }, tags: 't1', logs: { n: 1 } } }],
    () => [{ $pullAll: { tags: ['t1', 't2'] } }],
    () => [{ $pop: { items: one([1, -1]), tags: 1 } }],
    () => [{ $rename: { extra: 'other' } }],
    () => [{ $rename: { settings: 'old' } }],
    () => [{ $unset: { [one(['settings', 'items', 'settings.welcome', `items.${at}.note`, 'members.123456789012345678', 'extra'])]: 1 } }],
    () => [{ $mul: { coins: 2 }, $min: { 'settings.limit': 3 }, $max: { 'settings.limit': 6 } }],
    () => [{ $currentDate: { seenAt: true }, $setOnInsert: { bornAt: 1 } }],
    () => [[{ $set: { coins: { $add: ['$coins', 1] }, 'settings.prefix': 'p' } }]],
  ].filter(() => true))();
}

/** Every scalar of every document, with the paths of the tool. */
async function everything(collection) {
  const docs = await collection.find({}, { promoteLongs: false }).toArray();
  const { reads } = docCells({ ...EMPTY, does: 'find', docs: docs.map(kept) }, catalog), cells = new Map(reads.map(({ cell, stored }) => [`${cell.key._id} ${cell.column}`, stored]));
  assert.equal(cells.size, reads.length);
  return cells;
}

const EMPTY = { t: 'docs', db: 'local', tx: null, database: 'bot', collection: 'things', writes: [], docs: [], shape: 'whole', truncated: false, error: null, requestId: null, site: { file: 'a.ts', line: 1 }, at: 0 };
const NOTHING = { row: null, rowIsNew: null, filter: null, change: null, many: false, upsert: false, matched: null, changed: null, removed: null, returned: null };

/** Runs one operation with the driver, and says as the hook what it did. */
async function operate(collection, doc, inBulk = false) {
  const _id = doc?._id ?? newId(), kind = number(20);
  if (kind === 0 || !doc) {
    const fresh = { _id: newId(), ...document() };
    await collection.insertOne(fresh);
    return { does: 'insert', writes: [{ ...NOTHING, does: 'insert', row: kept(fresh._id), rowIsNew: true, change: kept(fresh) }] };
  }
  if (kind === 1) {
    const filter = maybe(0.3) ? { _id: newId() } : { _id }, { deletedCount } = await collection.deleteOne(filter);
    return { does: 'delete', writes: [{ ...NOTHING, does: 'delete', row: deletedCount ? kept(_id) : null, filter: kept(filter), removed: deletedCount }] };
  }
  if (kind === 2) {
    const change = document(), result = await collection.replaceOne({ _id }, change);
    return { does: 'update', writes: [{ ...NOTHING, does: 'replace', row: kept(_id), rowIsNew: false, filter: kept({ _id }), change: kept(change), matched: result.matchedCount, changed: result.modifiedCount }] };
  }
  if (kind === 3) {
    const filter = { name: { $in: [doc.name, 'd1', 'd2', 'd3'] } }, change = { $set: { 'settings.prefix': one(['!', '?']) }, $inc: { coins: 1 } }, write = { ...NOTHING, does: 'update', many: true, filter: kept(filter), change: kept(change) };
    try {
      const result = await collection.updateMany(filter, change);
      return { does: 'update', writes: [{ ...write, matched: result.matchedCount, changed: result.modifiedCount }] };
    } catch (error) {                                        // it has changed the documents before the one that was refused: the hook says so in an event before that of the error
      if (!refused(error)) throw error;
      return { does: 'update', writes: [write] };
    }
  }
  if (kind === 4) {
    const filter = { _id: maybe(0.7) ? newId() : _id, name: 'made', coins: { $gte: 0 } }, change = { $set: { 'settings.prefix': '+' }, $inc: { points: 3 }, $setOnInsert: { items: several(element), tags: ['a'] }, $push: { logs: { text: 'x', n: 0 } }, $max: { top: 4 } };
    const result = await collection.updateOne(filter, change, { upsert: true }).catch((error) => { if (error.code !== 11000) throw error; });
    if (!result) return null;
    return { does: 'update', writes: [{ ...NOTHING, does: 'update', upsert: true, row: kept(filter._id), rowIsNew: result.upsertedCount === 1, filter: kept(filter), change: kept(change), matched: result.matchedCount, changed: result.modifiedCount }] };
  }
  const [change, { more = {}, arrayFilters } = {}] = changeOf(doc), filter = { _id, ...more }, given = arrayFilters ? { arrayFilters } : {};
  const write = { ...NOTHING, does: 'update', row: kept(_id), rowIsNew: false, filter: kept(filter), change: kept(change), ...(arrayFilters && { elements: kept(arrayFilters) }) };
  if (!inBulk && maybe(0.3)) {
    const returned = one(['before', 'after']), back = await collection.findOneAndUpdate(filter, change, { ...given, returnDocument: returned, promoteLongs: false });
    return { does: 'findAndModify', writes: [{ ...write, returned, matched: back ? 1 : 0, changed: back ? null : 0 }], docs: back ? [kept(back)] : [] };
  }
  const result = await collection.updateOne(filter, change, given);
  return { does: 'update', writes: [{ ...write, matched: result.matchedCount, changed: result.modifiedCount }] };
}

/** What a history could know that has seen this document. Now and then it has not. */
function shapesOf(doc) {
  const shapes = new Map(), walk = (value, path) => {
    if (Array.isArray(value)) {
      const all = value.map((one) => (one?._id ? String(one._id) : null)), ids = all.map((id) => (all.indexOf(id) === all.lastIndexOf(id) ? id : null));   // twice in a list: no name
      shapes.set(path, ids);
      value.forEach((one, i) => { if (ids[i]) walk(one, `${path}[${ids[i]}]`); });
    } else if (value && Object.getPrototypeOf(value) === Object.prototype) {
      shapes.set(path, 'doc');
      for (const [name, one] of Object.entries(value)) walk(one, path ? `${path}.${name}` : name);
    } else shapes.set(path, 'value');
  };
  walk(doc, '');
  return maybe(0.7) ? ({ column }) => shapes.get(column) : maybe(0.5) ? ({ column }) => (Array.isArray(shapes.get(column)) ? 'list' : undefined) : () => undefined;
}

/** Whether the database would refuse it: such an operation is left out here. */
const refused = (error) => error.name === 'MongoServerError' || /Mongo/.test(error.name);

/** One operation, or several on the same document in one, as `bulkWrite` does. Undefined: the database refused it. */
async function run(collection, doc) {
  const events = [], times = maybe(0.15) ? 3 : 1;
  for (let i = 0; i < times; i++) {
    const event = await operate(collection, doc, times > 1).catch((error) => { if (!refused(error)) throw error; });
    if (event) events.push(event);
  }
  return events.length > 1 ? { does: 'bulkWrite', writes: events.flatMap(({ writes }) => writes) } : events[0];
}

const show = (event) => event && JSON.stringify(event.writes.map(({ filter, change, elements, ...rest }) => ({ filter, change, elements, ...rest })));

// A long is more than a number of JavaScript can count exactly.
const isSum = (was, added, is) => ([was, added, is].every((one) => /^-?\d+$/.test(one)) ? BigInt(was) + BigInt(added) === BigInt(is) : Math.abs(Number(was) + added - Number(is)) < 1e-9);

test('what docCells says of generated writes is what they did on a real server', { skip: noMongo }, async () => {
  seed = 7;
  const collection = mongo.db('cells').collection('things');
  await collection.insertMany(Array.from({ length: 5 }, () => ({ _id: newId(), ...document() })));
  let before = await everything(collection), ran = 0, told = 0, open = 0, was = 0;
  for (let round = 0; round < 700; round++) {
    const doc = one(await collection.find().toArray());
    const event = await run(collection, doc);
    if (!event) continue;
    ran++;
    const { writes, tableWrites, wipes } = docCells({ ...EMPTY, ...event }, catalog, shapesOf(doc)), now = await everything(collection);
    const said = new Map(writes.map((write) => [`${write.cell.key._id} ${write.cell.column}`, write]));
    const isOpen = (name) => tableWrites.some(({ rows, key, columns }) => rows !== 0 && (key === null || key._id === name.split(' ')[0]) && (columns ?? ['']).some((column) => covers(column, name.split(' ')[1])));
    for (const [name, { stored, added, how }] of said) {
      assert(!isPlaced(name), `${name} has no name of its own: ${show(event)}`);
      if (event.writes.length > 1 && isOpen(name)) continue;  // another one of them may have changed it again
      if (how === 'deleted') assert(!now.has(name), `${name} is still there: ${show(event)}`);
      else if (stored !== undefined) assert.equal(now.get(name) ?? null, stored, `${name}: ${show(event)}`);
      if (added !== undefined && event.writes.length === 1) assert(isSum(before.get(name) ?? '0', added, now.get(name)), `${name}: ${before.get(name)} and ${added} is not ${now.get(name)}: ${show(event)}`);
    }
    for (const name of now.keys()) {
      const [id, path] = name.split(' '), isGone = !said.has(name) && path !== '_id' && !isPlaced(path) && !isOpen(name) && wipes.some(({ cell }) => cell.key._id === id && covers(cell.column, path));
      assert(!isGone, `${name} is still there: ${show(event)}`);
    }
    for (const name of new Set([...before.keys(), ...now.keys()])) {
      if (before.get(name) === now.get(name) && before.has(name) === now.has(name)) continue;
      const [id, path] = name.split(' ');
      was++;
      const mayBe = isOpen(name) || (isPlaced(path) && tableWrites.some(({ rows, key, columns }) => rows !== 0 && (key === null || key._id === id) && columns?.some((column) => covers(listOf(path), column))));
      const isTold = said.has(name) || (!now.has(name) && wipes.some(({ cell }) => cell.key._id === id && covers(cell.column, path)));
      assert(isTold || mayBe, `${name} was ${before.get(name)}, is ${now.get(name)}, and nobody says so: ${show(event)}`);
      if (isTold) told++;
      else if (!isPlaced(name)) open++;
    }
    before = now;
  }
  assert(ran > 400, `only ${ran} ran`);
  assert(told > was / 2, `${told} of ${was} told`);
  console.log(`${ran} writes, ${was} changed fields: ${told} told, ${open} with an _id left open`);
});

test('the history after generated writes: the last write of a field has its value, or an open one is newer', { skip: noMongo }, async () => {
  seed = 11;
  const collection = mongo.db('cells').collection('history'), store = new HistoryStore();
  await store.add([catalog], 'run1');
  const names = new Set();
  let at = 100, asked = 0, sure = 0, numbered = 0, places = 0;
  const add = (event) => store.add([{ ...EMPTY, ...event, collection: 'history' }], 'run1');
  await collection.insertMany(Array.from({ length: 4 }, () => ({ _id: newId(), ...document() })));
  for (let round = 0; round < 500; round++) {
    const doc = one(await collection.find({}, { promoteLongs: false }).toArray()), requestId = `r${round}`;
    await store.add([{ t: 'request', id: requestId, method: 'POST', path: '/', at: ++at }], 'run1');
    if (doc) await add({ does: 'find', docs: [kept(doc)], requestId, at: ++at });
    // Somebody else is faster.
    if (doc && maybe(0.2)) {
      const event = await run(collection, doc);
      if (event) await add({ ...event, requestId: maybe(0.5) ? null : 'other', at: ++at });
    }
    const event = await run(collection, doc);
    if (event) await add({ ...event, requestId, at: ++at });
    const [, place] = (event && JSON.stringify(event.writes[0].change).match(/"items\.(\d)\.count"/)) ?? [], element = place && doc.items?.[place];
    if (element && event.writes[0].changed) {
      numbered++;
      if (store.writes({ db: 'mongo:1', schema: 'bot', table: 'history', key: { _id: String(doc._id) }, column: `items[${element._id}].count` })[0]?.requestId === requestId) places++;
    }
    const now = await everything(collection);
    for (const name of now.keys()) names.add(name);
    // The same _id twice in a list: no name fits, and no application does that.
    if ([...now].some(([name, value]) => /items\[#\d+\]\._id$/.test(name) && value)) {
      const { deletedCount } = await collection.deleteMany({});
      await add({ does: 'delete', writes: [{ ...NOTHING, does: 'delete', many: true, filter: kept({}), removed: deletedCount }], at: ++at });
      await collection.insertMany(Array.from({ length: 4 }, () => ({ _id: newId(), ...document() })));
      continue;
    }
    for (const name of names) {
      const value = now.get(name) ?? null, [id, column] = name.split(' ');
      if (isPlaced(column) || (id !== String(doc?._id) && round % 25)) continue;
      const cell = { db: 'mongo:1', schema: 'bot', table: 'history', dialect: 'mongodb', key: { _id: id }, column };
      const [written] = store.writes(cell), read = store.looks(cell).at(-1)?.read, last = read && !(written?.at > read.at) ? { ...read, how: null } : written;
      if (!last) continue;
      asked++;
      const isOpen = store.tableWrites(cell).some((write) => write.at >= last.at && (write.key === null || write.key._id === id) && (write.columns ?? ['']).some((one) => covers(one, column)));
      if (isOpen) continue;
      if (last.how === 'deleted') assert(!now.has(name), `${name} is still there: ${show(event)}`);
      if (last.stored === undefined) continue;
      sure++;
      assert.equal(last.stored, value, `${name}: ${show(event)}`);
    }
  }
  assert(sure > 2000 && places > 0, `${asked} asked, ${sure} sure, ${places} of ${numbered} by their place`);
  console.log(`${asked} asked, ${sure} sure, ${places} of ${numbered} by their place`);
});
