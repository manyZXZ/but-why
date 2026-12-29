import test from 'node:test';
import assert from 'node:assert/strict';
import { answerPage } from '../dist/collector/api.js';
import { HistoryStore } from '../dist/collector/store.js';
import { actionView, cardView } from '../dist/shared/sentences.js';
import { doc, NOTHING, oid } from './support/documents.mjs';
import { shownAs } from './support/history.mjs';

const G = '66f0000000000000000000a1', H = '66f0000000000000000000a2', X = '66f0000000000000000000b1', Y = '66f0000000000000000000b2';
const catalog = { t: 'catalog', db: 'local', dialect: 'mongodb', identity: 'mongo:1', name: 'bot', searchPath: [], timeZone: null, columns: [] };

/** A history as the app sends it. Every step comes a millisecond after the one before. */
function bot() {
  const store = new HistoryStore(), events = [catalog];
  let at = 0;
  const send = (event) => { events.push({ at: ++at, ...event }); return steps; };
  const docs = (does, requestId, line, more) => send({ t: 'docs', db: 'local', tx: null, database: 'bot', collection: 'guilds', does, writes: [], docs: [], shape: 'whole', truncated: false, error: null, requestId, site: { file: 'src/guild.ts', line }, ...more });
  const steps = {
    ask: (id, line, click = null) => { const [method, path] = line.split(' '); send({ t: 'request', id, method, path }); if (click) send({ t: 'initiator', tab: 'tab', requestId: id, clickId: click, label: click }); return steps; },
    answer: (id, status = 200) => send({ t: 'response', id, status }),
    find: (requestId, line, found, more) => docs('find', requestId, line, { docs: found.map(doc), ...more }),
    update: (requestId, line, id, change, { filter = { _id: oid(id) }, elements, tx = null, error = null, ...more } = {}) => docs('update', requestId, line, { tx, error,
      writes: [{ ...NOTHING, does: 'update', row: oid(id), rowIsNew: false, filter: doc(filter), change: doc(change), matched: 1, changed: 1, ...(elements && { elements: doc(elements) }), ...more }] }),
    write: (requestId, line, write, more) => docs(write.does, requestId, line, { writes: [{ ...NOTHING, ...write, filter: write.filter ? doc(write.filter) : null, change: write.change ? doc(write.change) : null }], ...more }),
    tx: (state, tx = 'tx1') => send({ t: 'tx', tx, state, savepoint: null }),
    async card(text, { ids, evidence = [], now = text, lang = 'en', page = '/', ...shown }) {
      await store.add(events.splice(0), 'run1');
      const readNow = async () => (typeof now === 'object' && now !== null ? now : { stored: now === null ? null : String(now) });
      const card = JSON.parse(JSON.stringify(await answerPage({ store, readNow, root: () => null }, 'card', { requestIds: ids, shown: shownAs(String(text), { evidence, ...shown }), label: null, page, lang })));
      return Object.assign(card, { view: cardView(card, lang, at + 5000) });
    },
    async last(ids, lang = 'en') {
      await store.add(events.splice(0), 'run1');
      const action = JSON.parse(JSON.stringify(await answerPage({ store, readNow: async () => ({ error: 'no' }), root: () => null }, 'last', { requestIds: ids, tab: 'tab', page: '/', lang })));
      return { ...action, view: actionView(action, lang) };
    },
    async store() { await store.add(events.splice(0), 'run1'); return store; },
  };
  return steps;
}
const json = (requestId, key, siblings = {}, outer) => ({ from: 'json', requestId, key, siblings, distance: 99, row: 'none', passed: false, asProp: false, ...(outer && { outer }) });
const react = (key, siblings = {}, outer) => ({ ...json(null, key, siblings, outer), from: 'react', distance: 1 });
const lineOf = ({ view }, name) => view.lines.filter((line) => line.name === name).map(({ text }) => text).join(' | ');
const source = (card) => lineOf(card, 'Source');
const guild = (more = {}, id = G) => ({ _id: oid(id), guildId: 'g20', prefix: '!', coins: 50, settings: { prefix: '$', welcome: { text: 'Hi' } }, warnings: [{ _id: oid(X), reason: 'Spam', count: 3 }, { _id: oid(Y), reason: 'Links', count: 7 }], tags: ['red', 'blue'], ...more });
const open = () => bot().ask('page', 'GET /api/guild').find('page', 6, [guild()]).answer('page');

test('the source line speaks of a collection, a document and a field, in both languages', async () => {
  const card = await open().card('50', { ids: ['page'], evidence: [json('page', 'coins', { _id: G })] });
  assert.equal(source(card), `guilds collection, _id = ${G}, coins field (strong match)`);
  assert.match(card.prompt, new RegExp(`^Source: guilds\\.coins, _id = ${G} \\(strong match\\)$`, 'm'));
  const tr = await open().card('50', { ids: ['page'], evidence: [json('page', 'coins', { _id: G })], lang: 'tr' });
  assert.equal(lineOf(tr, 'Kaynak'), `guilds koleksiyonu, _id = ${G}, coins alanı (güçlü eşleşme)`);
});

test('a field in a subdocument is told by the object around it, or by the id that the answer gives beside it', async () => {
  const nested = (evidence) => bot().ask('page', 'GET /api/guilds').find('page', 6, [guild(), guild({}, H)]).card('$', { ids: ['page'], evidence });
  for (const one of [json('page', 'prefix', {}, [{ key: 'settings', id: H }]), json('page', 'prefix', { id: H }), json('page', 'prefix', { _id: Y }, [{ key: 'settings', id: H }, { key: 'guilds', id: null }])]) {
    assert.equal(source(await nested([one])), `guilds collection, _id = ${H}, settings.prefix field (strong match)`);
  }
  for (const nothing of [[], [json('page', 'prefix')], [json('page', 'prefix', {}, [{ key: 'settings', id: null }])], [json('page', 'prefix', {}, [{ key: 'other', id: null }])]]) assert.equal((await nested(nothing)).source.kind, 'candidates');
});

test('an element of a list is told by its own _id, else by the document if only one element has the value', async () => {
  const about = (text, evidence) => open().card(text, { ids: ['page'], evidence });
  assert.equal(source(await about('7', [react('count', { _id: Y, reason: 'Links' })])), `guilds collection, _id = ${G}, warnings[${Y}].count field (strong match)`);
  assert.equal((await about('7', [react('count', { id: X, reason: 'Links' })])).source.kind, 'missing');                       // it says another one
  assert.match(source(await about('7', [react('count', { reason: 'Links' }, [{ key: 'warnings', id: G }])])), /warnings\[66f0000000000000000000b2\]\.count field \(strong match\)/);
});

test('an _id beside an id of another kind', async () => {
  const store = () => bot().ask('page', 'GET /api').find('page', 6, [guild({ id: 'g20' }), guild({ id: 'g21' }, H)]);
  assert.match(source(await store().card('50', { ids: ['page'], evidence: [react('coins', { id: 'g20', _id: H })] })), new RegExp(`_id = ${H}, coins field \\(strong match\\)`));
});

test('a subdocument with an _id of its own is no other document; where nothing proves the document, nothing is claimed', async () => {
  const S = '66f0000000000000000000c1', one = guild({ settings: { _id: oid(S), prefix: '$' } }), two = guild({ settings: { _id: oid(Y), prefix: '$' } }, H);
  const about = (docs, evidence) => bot().ask('page', 'GET /api').find('page', 6, docs).card('$', { ids: ['page'], evidence });
  assert.equal((await about([one], [react('prefix', { _id: S })])).source.kind, 'weak');
  assert.equal((await about([one, two], [react('prefix', { _id: S })])).source.kind, 'candidates');
  assert.equal((await about([one], [react('prefix', { _id: H })])).source.kind, 'weak');                                 // H is not known, so it may be that of the settings
  assert.notEqual((await about([one, guild({ settings: { prefix: 'x' } }, H)], [react('prefix', { _id: H })])).source.kind, 'strong');
});

test('the same _id in two collections, as with ids of Discord', async () => {
  const both = (evidence) => bot().ask('page', 'GET /api').find('page', 6, [{ _id: '123456789012345678', name: 'Bot', coins: 5 }]).find('page', 7, [{ _id: '123456789012345678', week: 3, coins: 5 }], { collection: 'stats' }).card('5', { ids: ['page'], evidence });
  assert.match(source(await both([react('coins', { _id: '123456789012345678', name: 'Bot' })])), /^guilds collection, .* \(strong match\)$/);
  assert.match(source(await both([react('coins', { _id: '123456789012345678', week: 3 })])), /^stats collection, .* \(strong match\)$/);
  assert.equal((await both([react('coins', { _id: '123456789012345678' })])).source.kind, 'candidates');
});

test('written with its line, and the value before', async () => {
  const card = await open().ask('save', 'POST /api/prefix', 'Save').update('save', 36, G, { $set: { 'settings.prefix': '?' } }).answer('save')
    .ask('again', 'GET /api/guild').find('again', 6, [guild({ settings: { prefix: '?' } })]).card('?', { ids: ['page', 'save', 'again'], evidence: [json('again', 'prefix', {}, [{ key: 'settings', id: G }])] });
  assert.deepEqual(card.writes.map(({ stored, site }) => [stored, site.line]), [['?', 36]]);
  assert.match(lineOf(card, 'Written'), /"Save", src\/guild\.ts:36/);
  assert.deepEqual(card.diagnoses, []);
});

test('a write of the whole subdocument also wrote the field, and took away the one it lacks', async () => {
  const store = await open().ask('save', 'POST /api').update('save', 40, G, { $set: { settings: { prefix: '?' } } }).store();
  const cell = (column) => ({ db: 'mongo:1', schema: 'bot', table: 'guilds', key: { _id: G }, column });
  assert.deepEqual(['settings.prefix', 'settings.welcome.text', 'coins'].map((column) => store.writes(cell(column)).map(({ stored }) => stored)), [['?'], [null], []]);
});

test('stale: the page shows what was there before another request wrote', async () => {
  const card = await open().ask('save', 'POST /api/prefix', 'Save').update('save', 36, G, { $set: { coins: 20 } }).answer('save').card('50', { ids: ['page', 'save'], evidence: [json('page', 'coins', { _id: G })], now: 20 });
  assert.equal(card.diagnoses[0]?.kind, 'stale');
});

const race = (change) => open().ask('buy', 'POST /api/buy', 'Buy').ask('daily', 'POST /api/daily', 'Daily').find('buy', 24, [guild()]).find('daily', 12, [guild()])
  .update('daily', 18, G, change(150)).update('buy', 31, G, change(20)).answer('daily').answer('buy').ask('again', 'GET /api/guild').find('again', 6, [guild({ coins: 20 })]).card('20', { ids: ['page', 'buy', 'daily', 'again'], evidence: [json('again', 'coins', { _id: G })] });
test('a lost write: $set of a value that was read before. $inc loses nothing', async () => {
  const card = await race((coins) => ({ $set: { coins } }));
  assert.deepEqual(card.diagnoses.map(({ kind }) => kind), ['lost-update']);
  assert.match(card.prompt, /lost write\. \/api\/buy overwrote the 150 written by \/api\/daily without seeing it\./);
  assert.deepEqual((await race((coins) => ({ $inc: { coins } }))).diagnoses.filter(({ kind }) => kind === 'lost-update'), []);
});

test('$inc of a long beyond the safe numbers, and of a decimal: the sum is the value that is read later', async () => {
  const long = (as) => ({ is: 'Long', as }), decimal = (as) => ({ is: 'Decimal128', as });
  for (const [was, added, is] of [[long('9007199254740999'), 6, long('9007199254741005')], [decimal('6.50'), decimal('0.01'), decimal('6.51')], [undefined, 5, 5]]) {
    const text = String(is.as ?? is), card = await bot().ask('page', 'GET /api').find('page', 6, [guild(was === undefined ? { coins: null } : { coins: was })]).ask('save', 'POST /api/daily', 'Daily').update('save', 18, G, { $inc: { coins: added } }).answer('save')
      .ask('again', 'GET /api').find('again', 6, [guild({ coins: is })]).card(text, { ids: ['page', 'save', 'again'], evidence: [json('again', 'coins', { _id: G, coins: text })] });
    assert.deepEqual([card.unseen, card.diagnoses, card.view.notes], ['no', [], []], text);
    assert.match(lineOf(card, 'Written'), /"Daily", src\/guild\.ts:18/);
  }
});

test('an event of a bot, outside of any request, can be what was overwritten', async () => {
  const joined = (more = (steps) => steps, lang = 'en') => more(open().ask('save', 'POST /api/remove-bots', 'Remove bots').find('save', 20, [guild()]).update(null, 12, G, { $inc: { coins: 1 } })).update('save', 22, G, { $set: { coins: 45 } }).answer('save')
    .ask('again', 'GET /api/guild').find('again', 6, [guild({ coins: 45 })]).card('45', { ids: ['page', 'save', 'again'], evidence: [json('again', 'coins', { _id: G })], lang });
  const card = await joined();
  assert.deepEqual(card.view.causes, [{ title: 'Likely cause: lost write', text: ['"Remove bots" read 50, then code outside a request wrote another value.', '"Remove bots" wrote 45 without seeing it.'] }]);
  assert.match(card.prompt, /^Likely cause: lost write\. \/api\/remove-bots overwrote the value written by code outside a request without seeing it\.$/m);
  assert.match((await joined(undefined, 'tr')).view.causes[0].text[0], /^"Remove bots" 50 okudu, araya istek dışındaki kod girip başka bir değer yazdı\.$/);
  assert.deepEqual((await joined((steps) => steps.find('save', 21, [guild({ coins: 51 })]))).diagnoses, []);
  assert.deepEqual((await joined((steps) => steps.find(null, 21, [guild({ coins: 51 })]))).diagnoses, []);
});

const refused = (change, more, status = 200, lang = 'en') => open().ask('save', 'POST /api/prefix', 'Save').update('save', 36, G, change, more).answer('save', status).last(['page', 'save'], lang);
test('not saved: nothing matched, a validation error, a transaction that was rolled back', async () => {
  const none = await refused({ $set: { prefix: '?' } }, { matched: 0, changed: 0, row: null });
  assert.deepEqual([none.view.title, none.view.causes[0].title], ['"Save", POST /api/prefix, 200, 0 documents changed', 'Not saved: the write at src/guild.ts:36 changed 0 documents.']);
  const tr = await refused({ $set: { prefix: '?' } }, { matched: 0, changed: 0, row: null }, 200, 'tr');
  assert.deepEqual([tr.view.title, tr.view.causes[0].title], ['"Save", POST /api/prefix, 200, 0 belge değişti', 'Kayıt olmadı: yazma 0 belge değiştirdi (src/guild.ts:36).']);
  const invalid = await refused({ $set: { prefix: 'too long' } }, { matched: null, changed: null, error: { code: 'ValidationError', message: 'prefix is too long' } });
  assert.match(invalid.prompt, /Database error: prefix is too long \(src\/guild\.ts:36\)/);
  const rolledBack = await open().ask('save', 'POST /api/prefix', 'Save').update('save', 36, G, { $set: { prefix: '?' } }, { tx: 'tx1' }).tx('rollback').answer('save').last(['page', 'save']);
  assert.match(rolledBack.prompt, /rolled back/);
});
test('a document that was found and did not change is no failure', async () => {
  assert.deepEqual((await refused({ $set: { prefix: '!' } }, { changed: 0 })).view.causes, []);
});
test('E11000 on a page that says 409: the error with its line', async () => {
  const card = await refused({ $set: { prefix: '?' } }, { matched: null, changed: null, error: { code: 'E11000', message: 'E11000 duplicate key error collection: bot.guilds' } }, 409);
  assert.match(card.prompt, /E11000 duplicate key error collection/);
});

test('an element without an _id: no writer and no cause, but the last write to its list', async () => {
  const card = await open().ask('save', 'POST /api/tags', 'Tag').update('save', 50, G, { $push: { tags: 'green' } }).answer('save').card('red', { ids: ['page', 'save'], evidence: [json('page', 'tags', { _id: G })] });
  assert.equal(source(card).replace(/ \(.*/, ''), `guilds collection, _id = ${G}, tags[#0] field`);
  assert.deepEqual([card.writes, card.diagnoses, card.now], [[], [], null]);
  assert.match(card.view.notes.join('\n'), /This element of a list has no _id, so I cannot tell who wrote it\.\nLast write to its list: .*"Tag", src\/guild\.ts:50/);
});

test('a place in a list becomes an element only for the request that has read the list, if nothing moved since', async () => {
  const cell = { db: 'mongo:1', schema: 'bot', table: 'guilds', key: { _id: G }, column: `warnings[${Y}].count` };
  const save = (steps, by = 'save') => steps.update(by, 47, G, { $set: { 'warnings.1.count': 1 } });
  const read = () => open().ask('save', 'POST /api').find('save', 44, [guild()]);
  assert.deepEqual((await save(read()).store()).writes(cell).map(({ stored }) => stored), ['1']);
  const pull = { $pull: { warnings: { _id: oid(X) } } }, unknown = async (steps) => {
    const store = await steps.store();
    assert.deepEqual(store.writes(cell), []);
    assert.deepEqual(store.tableWrites(cell)[0].columns, ['warnings.1.count', 'warnings[*].count'].slice(store.tableWrites(cell)[0].columns.length === 1 ? 1 : 0));
  };
  await unknown(save(open().ask('save', 'POST /api')));                                                    // it has not read the list itself
  await unknown(save(read().ask('other', 'POST /api/remove').update('other', 60, G, pull)));               // somebody has moved it
  await unknown(save(read().update('save', 60, G, pull)));
  await unknown(save(read().update(null, 60, G, { $set: { warnings: [] } }, { row: null, many: true, matched: 3, changed: 3, filter: {} })));
});
test('a write of a transaction moves a list at its COMMIT', async () => {
  const cell = { db: 'mongo:1', schema: 'bot', table: 'guilds', key: { _id: G }, column: `warnings[${Y}].count` };
  const store = await open().ask('other', 'POST /api').update('other', 60, G, { $pull: { warnings: { _id: oid(X) } } }, { tx: 'tx1' }).ask('save', 'POST /api').find('save', 44, [guild()]).tx('commit').update('save', 47, G, { $set: { 'warnings.1.count': 1 } }).store();
  assert.deepEqual(store.writes(cell), []);
});

test('a deleted document', async () => {
  const card = await open().ask('remove', 'POST /api/remove', 'Remove').write('remove', 70, { does: 'delete', row: oid(G), filter: { _id: oid(G) }, removed: 1 }).answer('remove').card('50', { ids: ['page', 'remove'], evidence: [json('page', 'coins', { _id: G })], now: { gone: true } });
  assert.match(JSON.stringify(card.view), /deleted, .*\\"Remove\\", src\/guild\.ts:70/);
  assert.doesNotMatch(JSON.stringify(card.view), /\brow\b|\btable\b|\bcolumn\b/);
});

test('a write to unknown documents of the collection is said as a doubt', async () => {
  const card = await open().ask('all', 'POST /api/reset', 'Reset').update('all', 80, G, { $set: { coins: 0 } }, { row: null, many: true, matched: 9, changed: 9, filter: {} }).answer('all').card('50', { ids: ['page', 'all'], evidence: [json('page', 'coins', { _id: G })], now: 0 });
  assert.match(JSON.stringify(card.view), /I saw a write to this collection but do not know which document: src\/guild\.ts:80/);
});

test('secrets by the name of the field, wherever it is on the path', async () => {
  const steps = bot().ask('page', 'GET /api').find('page', 6, [{ _id: oid(G), bot: { token: 'abc-def-ghi' }, webhook: { url: 'https://x.test/hook-1' }, name: 'Panel' }]);
  const card = await steps.card('abc-def-ghi', { ids: ['page'], evidence: [json('page', 'token', {}, [{ key: 'bot', id: G }])] });
  assert.doesNotMatch(JSON.stringify([card.prompt, card.view]), /abc-def-ghi/);
  assert.doesNotMatch((await steps.card('https://x.test/hook-1', { ids: ['page'], evidence: [json('page', 'url', {}, [{ key: 'webhook', id: G }])] })).prompt, /hook-1/);
  const token = ['MTIzNDU2Nzg5MDEyMzQ1Njc4', 'GAbCdE', 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789ab'].join('.'), hook = `https://discord.com/api/webhooks/123456789012345678/${'aB3'.repeat(20)}`;
  for (const secret of [token, hook]) {
    const { prompt } = await bot().ask('page', 'GET /api').find('page', 6, [{ _id: oid(G), log: { target: secret } }]).card(secret, { ids: ['page'], evidence: [json('page', 'target', {}, [{ key: 'log', id: G }])] });
    assert.ok(!prompt.includes(secret.slice(-20)), prompt);
  }
  const lists = bot().ask('page', 'GET /api').find('page', 6, [{ _id: oid(G), fcmTokens: ['abc-list-1'], tokens: [{ _id: oid(X), value: 'abc-list-2' }], webhooks: [{ _id: oid(Y), url: 'https://x.test/abc-list-3' }], usage: { tokens: 1234 } }]);
  for (const [text, key, outer] of [['abc-list-1', '0', 'fcmTokens'], ['abc-list-2', 'value', 'tokens'], ['https://x.test/abc-list-3', 'url', 'webhooks']]) {
    const { prompt, view } = await lists.card(text, { ids: ['page'], evidence: [json('page', key, {}, [{ key: outer, id: null }])] });
    assert.doesNotMatch(JSON.stringify([prompt, view]), /abc-list/, key);
  }
  assert.match((await lists.card('1234', { ids: ['page'], evidence: [json('page', 'tokens', {}, [{ key: 'usage', id: G }])] })).prompt, /1234/);
  assert.match((await steps.card('Panel', { ids: ['page'], evidence: [json('page', 'name', { _id: G })] })).prompt, /Panel/);
});

test('a secret in the message of an error', async () => {
  const failed = (code, message, change, more = {}) => bot().ask('save', 'POST /api/bot', 'Save').write('save', 30, { does: 'insert', rowIsNew: true, change }, { error: { code, message }, ...more }).answer('save', 500).last(['save']);
  const duplicate = (key) => `E11000 duplicate key error collection: bot.guilds index: a_1 dup key: { ${key} }`;
  for (const [code, message, change, left] of [
    ['E11000', duplicate('apiToken: "tok "with" quote"'), { apiToken: 'tok "with" quote' }, /dup key: \{ apiToken: ••• \}/],
    ['E11000', duplicate('guildId: "g1", bot.token: "tok, with: more"'), { guildId: 'g1' }, /guildId: "g1", bot\.token: ••• \}/],
    ['E11000', duplicate('password: 5'), { password: 5 }, /password: ••• \}/],
    ['CannotCreateField', 'Cannot create field \'x\' in element {apiToken: "tok-old"}', { $set: { 'apiToken.x': 1 } }, /\{apiToken: •••\}/],
    ['ValidationError', 'Guild validation failed: password: Path `password` (`tok two`, length 7) is shorter than the minimum allowed length (12).', { password: 'tok two' }, /Path `password` \(`•••`/],
    ['ValidationError', 'Guild validation failed: pin: Cast to Number failed for value "tok-99" (type string) at path "pin" for model "Guild"', { pin: 'tok-99' }, /failed for value "•••" \(type string\) at path "pin"/],
    ['CastError', 'Cast to string failed for value "{ a: \'tok\' }" (type Object) at path "bot.token" for model "Guild"', { name: 'x' }, /failed for value "•••" \(type Object\)/],
    ['ValidationError', 'Guild validation failed: bots.0.token: Path `token` is invalid (tok-www).', { bots: [{ token: 'tok-www' }] }, /is invalid \(•••\)/],
    // The document could not be told: only the message has the value.
    ['ValidationError', 'Guild validation failed: password: Path `password` (`tok two`) is longer than the maximum allowed length (5)., name: Path `name` (`Al`) is shorter than the minimum allowed length (3).', null, /\(`•••`\) is longer than the maximum allowed length \(5\)\., name: Path `name` \(`Al`\) is shorter/],
    ['ValidationError', 'Guild validation failed: password: Path `password` (`tok two`, length 7) is shorter than the minimum allowed length (12).', null, /\(`•••`, length 7\) is shorter/],
    ['ValidationError', 'Guild validation failed: bots.0.token: Path `token` is invalid (tok (www)).', null, /Path `token` is invalid \(•••\)\./],
    ['E11000', duplicate('tokens: "tok-multi"'), { $push: { tokens: 'tok-multi' } }, /tokens: ••• \}/],
    ['ValidationError', 'Guild validation failed: tokens.0.value: no tok-in-list', { tokens: [{ value: 'tok-in-list' }] }, /value: no •••/],
    ['E11000', duplicate('guildId: "g1"'), { guildId: 'g1' }, /\{ guildId: "g1" \}/],
  ]) {
    const { prompt, view } = await failed(code, message, change), said = JSON.stringify([prompt, view]);
    assert.match(prompt, left);
    assert.ok(!/tok[ -,]|key: 5|password: 5/.test(said), said);
  }
});

test('an id beside the value that the document has otherwise: it is another document', async () => {
  // Mongoose gives a field that a document lacks its default, so the page shows what no document that was read holds.
  const page = (...docs) => bot().ask('page', 'GET /api').find('page', 6, docs).answer('page'), first = { _id: oid(G), guildId: 'g1', name: 'Ada' }, second = { _id: oid(H), guildId: 'g2', name: 'Bob', coins: 0, settings: { prefix: '!' } };
  assert.doesNotMatch(source(await page(first, second).card('0', { ids: ['page'], evidence: [json('page', 'coins', { guildId: 'g1' })] })), /guilds/);
  assert.doesNotMatch(source(await page(first, second).card('!', { ids: ['page'], evidence: [json('page', 'prefix', { guildId: 'g1' })] })), /guilds/);
  assert.match(source(await page(first, second).card('0', { ids: ['page'], evidence: [json('page', 'coins', { guildId: 'g2' })] })), new RegExp(`_id = ${H}, coins field`));
  assert.match(source(await page({ ...first, coins: 0 }, second).card('0', { ids: ['page'], evidence: [json('page', 'coins', { guildId: 'g1' })] })), new RegExp(`_id = ${G}, coins field`));
  // A field of this name in another place of the document can be the one beside it.
  const deep = { _id: oid(G), channelId: 'c1', welcome: { channelId: 'c2', text: 'Hi' } };
  assert.match(source(await page(deep).card('Hi', { ids: ['page'], evidence: [json('page', 'text', { channelId: 'c2' })] })), /welcome\.text field/);
  assert.match(source(await page(deep).card('Hi', { ids: ['page'], evidence: [json('page', 'text', { userId: 'c3' })] })), /welcome\.text field/);
});

test('a setting called otp hides a number too, but only in its own element', async () => {
  const steps = bot().ask('page', 'GET /api').find('page', 6, [{ _id: oid(G), settings: [{ key: 'otp', value: 735129 }, { key: 'size', value: 123 }] }]);
  for (const text of ['735129', '123', 'missing']) {
    const card = await steps.card(text, { ids: ['page'] });
    assert.doesNotMatch(JSON.stringify(card), /735129/);
    if (text === '123') assert.equal(card.text, text);
  }
});

// A link has the token without its name. Only what the query asked for tells what it is.
const TOKEN = 'quiet-river-lamp', LINK = `/invite/${TOKEN}`;
for (const [name, asked] of [
  ['a filter', { inviteToken: TOKEN }],
  ['$eq', { inviteToken: { $eq: TOKEN } }],
  ['$in', { inviteToken: { $in: [TOKEN, 'another-one'] } }],
  ['$and and $or', { $and: [{ open: true }, { $or: [{ code: 'x1' }, { inviteToken: TOKEN }] }] }],
  ['a field of a subdocument', { 'invite.token': TOKEN }],
  ['an element of a list', { invites: { $elemMatch: { token: TOKEN } } }],
  ['a list of tokens', { tokens: TOKEN }],
]) test(`a token from a link stays out of the card: ${name}`, async () => {
  const open = (found, more) => bot().ask('page', `GET /api${LINK}`).find('page', 6, found, { asked: [doc(asked)], ...more }).answer('page');
  const hides = (answer) => assert.ok(!JSON.stringify(answer).includes('quiet-river'), JSON.stringify(answer));
  // Nothing came back, the app left the field out, and the database refused it.
  hides(await open([]).card('404', { ids: ['page'], page: LINK }));
  hides(await open([{ _id: oid(G), coins: 50 }], { shape: 'part' }).card('50', { ids: ['page'], page: LINK, evidence: [json('page', 'coins', { _id: G })] }));
  hides(await bot().ask('page', `POST /api${LINK}`, 'Join').find('page', 6, [], { asked: [doc(asked)], error: { code: '50', message: 'time is over' } }).answer('page', 500).last(['page']));
});

test('a token in the filter of a write, or one that the request has just made, stays out of the card', async () => {
  for (const write of [{ does: 'update', filter: { inviteToken: TOKEN }, change: { $inc: { uses: 1 } }, matched: 0, changed: 0 }, { does: 'delete', filter: { inviteToken: TOKEN }, removed: 0 },
    { does: 'insert', row: oid(H), rowIsNew: true, change: { _id: oid(H), inviteToken: TOKEN } }, { does: 'update', row: oid(H), rowIsNew: false, filter: { _id: oid(H) }, change: { $set: { inviteToken: TOKEN } }, matched: 1, changed: 1 }]) {
    const last = await bot().ask('page', `POST /api${LINK}`, 'Join').write('page', 6, write).answer('page', 404).last(['page']);
    assert.ok(!JSON.stringify(last).includes('quiet-river'), JSON.stringify(last));
  }
});

test('what a filter asks for beside a secret stays readable', async () => {
  for (const [asked, path] of [[{ key: 'theme' }, '/settings/theme'], [{ inviteToken: { $type: 'string' } }, '/string'], [{ inviteToken: { $exists: true } }, '/true'], [{ sessionId: 120 }, '/visits/120'],
    [{ tokens: 1234 }, '/used/1234'], [{ guildId: 'g20', token: 'ab' }, '/guilds/g20/ab']]) {
    const card = await bot().ask('page', `GET ${path}`).find('page', 6, [{ _id: oid(G), coins: 50 }], { asked: [doc(asked)] }).card('50', { ids: ['page'], page: path, evidence: [json('page', 'coins', { _id: G })] });
    assert.equal(card.page, path);
  }
  const keys = await bot().ask('page', `GET ${LINK}`).find('page', 6, [], { asked: [doc({ 'apiKeys.key': TOKEN })] }).card('404', { ids: ['page'], page: LINK });
  assert.equal(keys.page, '/invite/•••');
});

test('of other documents no long number goes to the AI, also when it is stored as one', async () => {
  const { prompt } = await bot().ask('page', 'GET /api/guilds').find('page', 6, [guild({ phone: 5321234567, account: { is: 'long', as: '9007199254740993' } })]).answer('page')
    .card('77', { ids: ['page'], evidence: [json('page', 'total', { total: 77 })] });
  assert.match(prompt, /phone = …/);
  assert.match(prompt, /account = …/);
  assert.match(prompt, /coins = 50/);
  assert.doesNotMatch(prompt, /5321234567|9007199254740993/);
});

test('a secret that the driver leaves out of a document, as bytes: what has no source is hidden', async () => {
  const cardOf = (more, text = 'q83vASNFZ4k=') => bot().ask('page', 'GET /api/guild').find('page', 6, [guild(more)]).answer('page').card(text, { ids: ['page'], evidence: [] });
  assert.match((await cardOf({ auth: { passwordHash: { omitted: true } } })).prompt, /^Value on screen: ••• /m);
  assert.match((await cardOf({ keys: [{ apiKey: { omitted: true } }] })).prompt, /^Value on screen: ••• /m);
  assert.match((await cardOf({ picture: { omitted: true } })).prompt, /^Value on screen: q83vASNFZ4k= /m);
});
