import test from 'node:test';
import assert from 'node:assert/strict';
import { docCells, isDocWrite } from '../dist/collector/docs.js';
import { covers, isPlaced, lastName, listOf } from '../dist/shared/docs.js';
import { doc, NOTHING, oid } from './support/documents.mjs';

const catalog = { identity: 'mongo:1' };

const eventOf = (does, writes, docs = [], more = {}) => ({ t: 'docs', db: 'local', tx: null, database: 'bot', collection: 'guilds', does, truncated: false, shape: 'whole', error: null,
  requestId: 'r1', site: { file: 'src/routes/guild.ts', line: 36 }, at: 7, writes, docs: docs.map(doc), ...more });
const cells = (event, shapeOf) => docCells(event, catalog, shapeOf);
const find = (...docs) => cells(eventOf('find', [], docs));
const update = (change, more = {}, { docs = [], shapeOf, ...rest } = {}) => cells(eventOf('update', [{ ...NOTHING, does: 'update', row: 'g1', rowIsNew: false, matched: 1, changed: 1, ...more,
  filter: doc(more.filter ?? { _id: 'g1' }), change: doc(change), elements: more.elements && doc(more.elements) }], docs, rest), shapeOf);
const write = (does, more, docs = [], rest = {}) => cells(eventOf(does, [{ ...NOTHING, does, ...more, filter: more.filter ? doc(more.filter) : null, change: more.change ? doc(more.change) : null }], docs, rest));

const nameOf = ({ key, column }) => `${key?._id ?? '?'} ${column}`;
const read = ({ reads }) => reads.map(({ cell, value }) => [nameOf(cell), value]);
const written = ({ writes }) => writes.map(({ cell, value, how, added }) => [nameOf(cell), value, how, ...(added === undefined ? [] : [added])]);
const unknown = ({ tableWrites }) => tableWrites.map(({ key, columns, rows, zeroIsFine }) => [key?._id ?? '?', columns, rows, ...(zeroIsFine ? ['fine'] : [])]);
const wiped = ({ wipes }) => wipes.map(({ cell, how }) => [cell.column, how]);
const A = 'a'.repeat(24), B = 'b'.repeat(24), G = '6'.repeat(24);

test('a read: every scalar of the document with its path', () => {
  const { reads, writes, tableWrites } = find({ _id: oid(G), prefix: '!', settings: { welcome: { on: true } }, items: [{ _id: oid(A), count: 3 }], tags: ['x', 'y'], none: null });
  assert.deepEqual(read({ reads }), [[`${G} _id`, G], [`${G} prefix`, '!'], [`${G} settings.welcome.on`, true], [`${G} items[${A}]._id`, A], [`${G} items[${A}].count`, 3],
    [`${G} tags[#0]`, 'x'], [`${G} tags[#1]`, 'y'], [`${G} none`, null]]);
  assert.deepEqual([writes, tableWrites], [[], []]);
  assert.deepEqual(reads[2], { requestId: 'r1', site: { file: 'src/routes/guild.ts', line: 36 }, at: 7, codeName: 'on', keyNames: { _id: '_id' }, value: true, stored: 'true', fromWrite: false,
    cell: { db: 'mongo:1', schema: 'bot', table: 'guilds', dialect: 'mongodb', key: { _id: G }, column: 'settings.welcome.on' } });
});
test('a read: the text of a date, a long and a decimal is that of the value', () => {
  const { reads } = find({ _id: 5, at: { is: 'Date', as: '2026-01-02T03:04:05.000Z' }, big: { is: 'Long', as: '9007199254740993' }, price: { is: 'Decimal128', as: '19.90' } });
  assert.deepEqual(reads.map(({ stored }) => stored), ['5', '2026-01-02T03:04:05.000Z', '9007199254740993', '19.90']);
  assert.deepEqual(reads[0].cell.key, { _id: '5' });
});
test('a read: what cannot be told apart is left open', () => {
  assert.deepEqual(read(find({ prefix: '!' })), [['? prefix', '!']]);                                   // a projection without _id
  assert.deepEqual(read(find({ _id: { a: 1 }, prefix: '!' })), [['? _id.a', 1], ['? prefix', '!']]);
  assert.deepEqual(read(find({ _id: 1, items: [{ _id: 2, n: 1 }, { _id: 2, n: 5 }] })).slice(1), [['1 items[#0]._id', 2], ['1 items[#0].n', 1], ['1 items[#1]._id', 2], ['1 items[#1].n', 5]]);
  assert.deepEqual(read(find({ _id: 1, 'a.b': 1, big: { omitted: true }, __v: 3 })), [['1 _id', 1]]);
  assert.deepEqual(read(cells(eventOf('aggregate', [], [{ _id: 'x', total: 5 }], { shape: 'computed' }))), []);
});

test('$set: single fields, nested ones and a whole subdocument', () => {
  assert.deepEqual(written(update({ $set: { 'settings.prefix': '?' } })), [['g1 settings.prefix', '?', 'literal']]);
  const whole = update({ $set: { settings: { prefix: '?', welcome: { on: false } } } });
  assert.deepEqual([written(whole), wiped(whole), unknown(whole)], [[['g1 settings.prefix', '?', 'literal'], ['g1 settings.welcome.on', false, 'literal']], [['settings', 'literal']], []]);
});
test('$inc says how much was added, and the value where the document came back', () => {
  assert.deepEqual(written(update({ $inc: { coins: 5 } })), [['g1 coins', undefined, 'computed', 5]]);
  assert.deepEqual(written(update({ $inc: { coins: 5 } }, { returned: 'after' }, { docs: [{ _id: 'g1', coins: 15 }] })), [['g1 coins', 15, 'computed']]);
  assert.deepEqual(written(update({ $inc: { coins: 5 } }, { returned: 'before' }, { docs: [{ _id: 'g1', coins: 10 }] })), [['g1 coins', 15, 'computed']]);
});
test('$mul, $min, $max and $currentDate: the new value is not known', () => {
  assert.deepEqual(written(update({ $mul: { a: 2 }, $min: { b: 1 }, $max: { c: 1 }, $currentDate: { d: true } })), ['a', 'b', 'c', 'd'].map((name) => [`g1 ${name}`, undefined, 'computed']));
});
test('$unset and $rename', () => {
  const gone = update({ $unset: { settings: '' } });
  assert.deepEqual([written(gone), wiped(gone)], [[['g1 settings', null, 'literal']], [['settings', 'literal']]]);
  assert.deepEqual(written(update({ $rename: { a: 'b' } }))[0], ['g1 a', null, 'literal']);
  assert.deepEqual(written(update({ $rename: { a: 'b' } }, { returned: 'before' }, { docs: [{ _id: 'g1', a: 4 }] })), [['g1 a', null, 'literal'], ['g1 b', 4, 'literal']]);
});

test('an element of a list: only if the write names its _id', () => {
  const filter = { _id: 'g1', 'items._id': A }, all = [['g1', ['items[*].count'], 1]];
  assert.deepEqual(written(update({ $set: { 'items.$.count': 2 } }, { filter })), [[`g1 items[${A}].count`, 2, 'literal']]);
  assert.deepEqual(written(update({ $set: { 'items.$.count': 2 } }, { filter: { items: { $elemMatch: { _id: A } } } })), [[`g1 items[${A}].count`, 2, 'literal']]);
  for (const other of [{ 'items.name': 'x' }, { 'items._id': A, 'items.name': 'x' }, { 'items._id': { $in: [A, B] } }]) assert.deepEqual(unknown(update({ $set: { 'items.$.count': 2 } }, { filter: other })), all);
  assert.deepEqual(unknown(update({ $set: { 'items.$[].count': 2 } })), all);
  // Without such an element nothing happens, and nobody says so.
  assert.deepEqual(unknown(update({ $inc: { 'items.$[one].count': 2 } }, { elements: [{ 'one._id': A }] })), [['g1', [`items[${A}].count`], 1]]);
  assert.deepEqual(written(update({ $inc: { 'items.$[one].count': 2 } }, { elements: [{ 'one._id': A }] }, { shapeOf: ({ column }) => (column === `items[${A}]` ? 'doc' : undefined) })), [[`g1 items[${A}].count`, undefined, 'computed', 2]]);
  // A real server takes the place it found in `tags`, if that is a list too.
  for (const shape of ['list', undefined]) assert.deepEqual(unknown(update({ $set: { 'items.$.count': 2 } }, { filter: { ...filter, tags: 'x' } }, { shapeOf: ({ column }) => (column === 'tags' ? shape : undefined) })), all);
  assert.deepEqual(written(update({ $set: { 'items.$.count': 2 } }, { filter: { ...filter, guildId: 'x' } }, { shapeOf: ({ column }) => (column === 'guildId' ? 'value' : undefined) })), [[`g1 items[${A}].count`, 2, 'literal']]);
  assert.deepEqual(unknown(update({ $set: { 'items.$[one].count': 2 } }, { elements: [{ 'one.count': { $gt: 5 } }] })), all);
});
test('a number in a path: a place only where the list is known, a long one is a name', () => {
  assert.deepEqual(unknown(update({ $set: { 'items.1.count': 2 } })), [['g1', ['items.1.count', 'items[*].count'], 1]]);
  assert.deepEqual(written(update({ $set: { 'items.1.count': 2 } }, {}, { shapeOf: ({ column }) => (column === 'items' ? [A, B] : undefined) })), [[`g1 items[${B}].count`, 2, 'literal']]);
  assert.deepEqual(unknown(update({ $set: { 'items.4.count': 2 } }, {}, { shapeOf: () => [A, B] })), [['g1', ['items[*].count'], 1]]);
  assert.deepEqual(written(update({ $set: { 'members.123456789012345678.xp': 2 } })), [['g1 members.123456789012345678.xp', 2, 'literal']]);
  assert.deepEqual(written(update({ $set: { 'byYear.2026.xp': 2 } }, {}, { shapeOf: () => 'doc' })), [['g1 byYear.2026.xp', 2, 'literal']]);
});
test('a place in a list where the same _id stands twice names no element', () => {
  const docs = [{ _id: 'g1', items: [{ _id: oid(A), n: 1 }, { _id: oid(B), n: 2 }, { _id: oid(A), n: 3 }] }], lists = find(...docs).lists.map(({ ids }) => ids);
  assert.deepEqual(lists, [[null, B, null]]);
  const other = update({ $set: { 'items.0.n': 5 } }, {}, { shapeOf: ({ column }) => (column === 'items' ? lists[0] : undefined) });
  assert(![...other.writes].some(({ cell }) => cell.column.includes(A)) && other.tableWrites.some(({ columns }) => columns.some((column) => covers(column, 'items[#0].n'))), JSON.stringify(other));
});
test('another element at a place of a list', () => {
  const other = update({ $set: { 'items.0': { _id: oid(B), n: 1 } } }, {}, { shapeOf: ({ column }) => (column === 'items' ? [A] : undefined) });
  assert.deepEqual([wiped(other)[0], written(other)], [[`items[${A}]`, 'literal'], [[`g1 items[${B}]._id`, B, 'literal'], [`g1 items[${B}].n`, 1, 'literal']]]);
});
test('lists: what comes, what goes, and what nobody can tell', () => {
  const push = update({ $push: { items: { _id: oid(B), count: 1 } } });
  assert.deepEqual([written(push), unknown(push)], [[[`g1 items[${B}]._id`, B, 'literal'], [`g1 items[${B}].count`, 1, 'literal']], []]);
  assert.deepEqual(unknown(update({ $push: { tags: 'x' } })), [['g1', ['tags[#]'], 1]]);
  assert.deepEqual(unknown(update({ $push: { tags: { $each: ['x'], $slice: -5 } } })), [['g1', ['tags'], 1]]);
  const pull = update({ $pull: { items: { _id: oid(A) } } });
  assert.deepEqual([wiped(pull), written(pull), unknown(pull)], [[[`items[${A}]`, 'literal']], [], [['g1', ['items[#]'], 1]]]);
  assert.deepEqual(unknown(update({ $pull: { items: { count: { $lt: 1 } } } })), [['g1', ['items'], 1]]);
  assert.deepEqual(unknown(update({ $pop: { items: 1 } })), [['g1', ['items'], 1]]);
  assert.deepEqual(unknown(update({ $addToSet: { tags: 'x' } })), [['g1', ['tags[#]'], 1]]);
});
test('a pipeline and an unknown operator: nobody knows what they did', () => {
  assert.deepEqual(unknown(update([{ $set: { coins: { $add: ['$coins', 1] } } }])), [['g1', [''], 1]]);
  assert.deepEqual(unknown(update({ $new: { coins: 1 } })), [['g1', ['coins'], 1]]);
});

test('matched, but nothing changed: no write', () => {
  const same = update({ $set: { prefix: '!' } }, { changed: 0 });
  assert.deepEqual([written(same), unknown(same)], [[], [['g1', ['prefix'], 0, 'fine']]]);
});
test('nothing matched: not saved, unless the filter asked for the other state', () => {
  const none = (change, filter) => unknown(update(change, { row: null, matched: 0, changed: 0, filter }));
  assert.deepEqual(none({ $set: { prefix: '?' } }, { _id: 'g1' }), [['g1', ['prefix'], 0]]);
  assert.deepEqual(none({ $set: { prefix: '?' } }, { name: 'x' }), [['?', ['prefix'], 0]]);
  assert.deepEqual(none({ $set: { read: true } }, { _id: 'g1', read: false }), [['g1', ['read'], 0, 'fine']]);
  assert.deepEqual(none({ $set: { read: true } }, { _id: 'g1', read: { $ne: true } }), [['g1', ['read'], 0, 'fine']]);
  assert.deepEqual(none({ $push: { likes: 'u1' } }, { _id: 'g1', likes: { $ne: 'u1' } }), [['g1', ['likes'], 0, 'fine']]);
  assert.deepEqual(none({ $inc: { coins: -5 } }, { _id: 'g1', coins: { $gte: 5 } }), [['g1', ['coins'], 0]]);
});
test('many documents: the paths are known, the documents are not', () => {
  assert.deepEqual(unknown(update({ $set: { prefix: '?' } }, { row: null, many: true, matched: 5, changed: 3, filter: {} })), [['?', ['prefix'], 3]]);
  assert.deepEqual(unknown(update({ $set: { prefix: '?' } }, { matched: null, changed: null })), [['g1', ['prefix'], null]]);
});

test('an upsert that made a document: the filter, $set, $inc and $setOnInsert', () => {
  const made = update({ $set: { a: 1 }, $inc: { n: 2 }, $setOnInsert: { b: 3 } }, { rowIsNew: true, upsert: true, matched: 0, changed: 0, filter: { userId: 'u1', x: { $gt: 3 } } });
  assert.deepEqual([written(made), unknown(made)], [[['g1 _id', 'g1', 'literal'], ['g1 userId', 'u1', 'literal'], ['g1 a', 1, 'literal'], ['g1 n', 2, 'computed'], ['g1 b', 3, 'literal']], []]);
  const found = update({ $set: { a: 1 }, $setOnInsert: { b: 3 } }, { upsert: true });
  assert.deepEqual([written(found), unknown(found)], [[['g1 a', 1, 'literal']], []]);
  assert.deepEqual(unknown(update({ $set: { a: 1 }, $setOnInsert: { b: 3 } }, { upsert: true, rowIsNew: null })), [['g1', ['b'], 1]]);
});
test('insert, replacement and delete', () => {
  const insert = write('insert', { row: oid(G), rowIsNew: true, change: { _id: oid(G), name: 'x', items: [{ _id: oid(A), n: 1 }], __v: 0 } });
  assert.deepEqual(written(insert), [[`${G} _id`, G, 'literal'], [`${G} name`, 'x', 'literal'], [`${G} items[${A}]._id`, A, 'literal'], [`${G} items[${A}].n`, 1, 'literal']]);
  const replace = write('replace', { row: 'g1', rowIsNew: false, matched: 1, changed: 1, change: { name: 'y' } });
  assert.deepEqual([written(replace), wiped(replace)], [[['g1 name', 'y', 'literal']], [['', 'literal'], ['name', 'literal']]]);
  const remove = write('delete', { row: 'g1', removed: 1, filter: { _id: 'g1' } });
  assert.deepEqual([written(remove), wiped(remove)], [[['g1 _id', undefined, 'deleted']], [['', 'deleted']]]);
  assert.deepEqual(unknown(write('delete', { many: true, removed: 4, filter: { old: true } })), [['?', null, 4, 'fine']]);
  assert.deepEqual(unknown(write('delete', { removed: 0, filter: { _id: 'g1' } })), [['g1', null, 0]]);
});
test('findOneAndUpdate that gives back only some fields still knows its document', () => {
  const event = update({ $set: { prefix: '?' } }, { returned: 'after' }, { docs: [{ prefix: '?' }], shape: 'part' });
  assert.deepEqual([read(event), event.reads[0].fromWrite, written(event)], [[['g1 prefix', '?']], true, [['g1 prefix', '?', 'literal']]]);
});
test('several writes of one operation to the same document: each one comes after the one before', () => {
  const one = (change, more = {}) => ({ ...NOTHING, does: 'update', row: 'g1', rowIsNew: false, matched: 1, changed: 1, filter: doc({ _id: 'g1' }), change: doc(change), ...more });
  const run = (...writes) => cells(eventOf('bulkWrite', writes), ({ column }) => (column === 'items' ? [A, B] : undefined));
  assert.deepEqual(unknown(run(one({ $pull: { items: { _id: A } } }), one({ $set: { 'items.1.count': 2 } }))).at(-1), ['g1', ['items[*].count'], 1]);
  assert.deepEqual(written(run(one({ $set: { 'settings.prefix': '?' } }), one({ $set: { settings: { on: true } } }))), [['g1 settings.prefix', '?', 'literal'], ['g1 settings.prefix', null, 'literal'], ['g1 settings.on', true, 'literal']]);
});
test('a refused operation wrote nothing, but it is a write', () => {
  const event = eventOf('insert', [{ ...NOTHING, does: 'insert', row: 'g1', change: doc({ name: 'x' }) }], [], { error: { code: 'E11000', message: 'duplicate key' } });
  assert.deepEqual(cells(event), { reads: [], writes: [], tableWrites: [], wipes: [], lists: [] });
  assert.equal(isDocWrite(event), true);
  assert.equal(isDocWrite(eventOf('find', [])), false);
});
test('more writes than can be looked at: the rest is only known by its kind', () => {
  const event = cells(eventOf('insert', Array.from({ length: 205 }, (_, i) => ({ ...NOTHING, does: 'insert', row: `r${i}`, rowIsNew: true, change: doc({ n: i }) }))));
  assert.deepEqual([event.writes.length, unknown(event)], [400, [['?', [''], null]]]);
});

test('patterns of paths', () => {
  for (const [pattern, path, is] of [['settings', 'settings.prefix', true], ['settings', 'settingsOld', false], ['settings.prefix', 'settings', false], ['', 'x.y', true], ['items[*].count', `items[${A}].count`, true],
    ['items[*].count', 'items[#2].count', true], ['items[#]', `items[${A}].count`, false], ['tags[#]', 'tags[#4]', true], [`items[${A}]`, `items[${B}].n`, false], ['items[*]', 'items', false]]) assert.equal(covers(pattern, path), is, `${pattern} ${path}`);
  assert.deepEqual([isPlaced('tags[#0]'), isPlaced(`items[${A}].n`), listOf('a.logs[#3].text'), lastName('a.logs[#3].text'), lastName('tags[#0]'), lastName('__v')], [true, false, 'a.logs', 'text', 'tags', '__v']);
});
