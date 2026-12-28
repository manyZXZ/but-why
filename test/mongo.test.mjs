import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { runScript, startApp, until } from './support/app.mjs';
import { byStep, visit, words } from './support/docs.mjs';
import { noMongo, startMongo } from './support/mongo.mjs';

const fixture = 'test/fixtures/mongo-app.mjs', oldest = '../../node_modules/mongoose-8/node_modules/mongodb/lib/index.js';
let mongo;

// What the tool says about each step of `mongo-behaviour.mjs`.
const SAID = {
  'insertOne': 'insert things | insert 1+',
  'insertOne without _id': 'insert things | insert new+',
  'insertMany': 'insert things | insert 2+, insert 3+',
  'the same key': 'insert things | insert 4+ | E11000',
  'insertMany that stops': 'insert things | insert 5+; insert things | insert 6+, insert 7+ | E11000',
  'insertMany that goes on': 'insert things | insert 8+, insert 10+; insert things | insert 9+ | E11000',
  'updateOne': 'update things | update 2: 1/1',
  'updateOne of nothing': 'update things | update ?: 0/0',
  upsert: 'update things | update 11+: 0/0',
  'updateMany': 'update things | update many ?: 8/8',
  'replaceOne': 'update things | replace 3: 1/1',
  'findOneAndUpdate': 'findAndModify things | update 3: 1/? after | 1 part',
  'findOneAndUpdate, all of it': 'findAndModify things | update 3: 1/? before | 1 whole',
  'findOneAndDelete': 'findAndModify things | delete 10: 1 before | 1 whole',
  'findOneAndReplace': 'findAndModify things | replace ?: 0/0',
  'deleteOne': 'delete things | delete 8: 1',
  'deleteMany': 'delete things | delete many ?: 1',
  'bulkWrite': 'insert things | insert 20+; update things | update 20: 1/1; delete things | delete 20: 1; update things | update 21+: 0/0',
  'bulkWrite that stops': 'insert things | insert 22+; insert things | insert 23+ | E11000',
  'bulkWrite of the client': 'bulkWrite things | insert 30+; bulkWrite others | insert 1+',
  'bulkWrite of the client that stops': 'bulkWrite things | insert 31+ | E11000',
  'without an answer': 'insert things | insert 40+; find things | 1 whole',
  'findOne': 'find things | 1 whole',
  'findOne with options': '8 x find things | 1 whole',
  count: 'aggregate things | 1 computed; count things | 1 computed; aggregate things | 1 computed',
  distinct: 'distinct things | 2 computed',
  'a wrong question': 'find things | 0 whole | BadValue',
  'a wrong pipeline': 'aggregate things | 0 computed | Location40324',
  'too slow': 'find things | 0 whole | MaxTimeMSExpired',
  'a command': 'find things | 1 whole',
  numbers: 'insert numbers | insert 0+, insert 1+, insert many ?(+)',
  'toArray': 'find numbers | 100 whole; find numbers | 100 and more whole',
  'for await that stops': '2 x find numbers | 10 whole',
  'a stream': 'find numbers | 100 whole; find numbers | 100 and more whole',
  'by hand': 'find numbers | 2 part; count numbers | 1 computed; find numbers | 2 part; find numbers | 5 part',
  'forEach': 'find numbers | 3 whole',
  aggregate: 'aggregate numbers | 1 computed',
  'aggregate into a collection': 'aggregate copies | update many ?(+): ?/?; find copies | 1 whole',
  'a cursor that is used twice': 'find numbers | 1 whole',
  'withTransaction': 'update things | update 2: 1/1; find things | 1 whole',
  'withTransaction again': '2 x update things | update 2: 1/1',
  'a transaction taken back': 'insert things | insert 50+; find things | 0 whole',
  'an error in a transaction': 'insert things | insert 51+; insert things | insert 52+ | E11000; find things | 0 whole | NoSuchTransaction',
  'the context of the app': 'find things | 1 whole; find numbers | 2 whole',
  order: 'find numbers | 1 whole',
  'nobody waits for it': 'insert things | insert 2+ | E11000',
  'nobody hears of it': 'find things | 0 whole | BadValue',
  watch: 'update things | update 2: 1/1',
  abort: 'find numbers | 0 whole',
};

describe('the driver of MongoDB', { skip: noMongo }, () => {
  before(async () => { mongo = await startMongo(); });
  after(() => mongo?.stop());

  for (const [version, MONGODB] of [['7.9', 'mongodb'], ['8.0', 'mongodb-8'], ['6.20', oldest]]) test(`${version}: the app sees the same with and without the tool, and every operation is told once`, async () => {
    const run = async (options) => {
      const name = `behaviour${version.replace('.', '')}`;
      await mongo.db(name).dropDatabase();
      return runScript('mongo-behaviour.mjs', { env: { MONGODB, DATABASE_URL: mongo.url(name) }, ...options });
    };
    const events = [], watched = await run({ watch: true, events }), plain = await run({});
    assert.deepEqual(watched, plain);
    assert.equal(plain.unhandled.length, 2);
    assert.match(plain['the same key'].stack, /mongo-behaviour\.mjs/);
    assert.deepEqual(byStep('mongo-behaviour.mjs', events), SAID);
    assert.deepEqual(events.filter(({ t }) => t === 'tx').map(({ state }) => state), ['commit', 'rollback', 'commit', 'rollback', 'rollback']);
    assert.deepEqual(events.filter(({ t }) => t === 'watching').map(({ name, known }) => [name.replace(/ .*/, ''), known]), [['MongoDB', true]]);
  });

  describe('an app with a server', () => {
    const apps = {};
    before(async () => { for (const MONGODB of ['mongodb', 'mongodb-8']) apps[MONGODB] = await startApp([process.execPath, fixture], { env: { MONGODB, DATABASE_URL: mongo.url(`app-${MONGODB}`) } }); });
    after(async () => { for (const app of Object.values(apps)) await app.stop(); });

    for (const name of ['mongodb', 'mongodb-8']) test(`${name}: 20 requests at once over two connections: every operation keeps its line and its request`, async () => {
      const app = apps[name], ways = { one: ['find'], loop: ['find', 'find', 'find'], made: ['aggregate', 'find'], bulk: ['insert', 'update', 'delete'], chain: ['update', 'update', 'delete'] }, all = Object.keys(ways);
      const visits = await Promise.all(Array.from({ length: 20 }, (_, n) => visit(app, `/${all[n % all.length]}?id=r${n}`).then((seen) => ({ ...seen, way: all[n % all.length] }))));
      for (const { id, way, docs } of visits) {
        assert.deepEqual(docs.map(({ does, site }) => [does, site]), ways[way].map((does) => [does, { file: fixture, line: app.lineOf(way) }]), `${way} ${id}`);
        for (const { writes } of docs) for (const { filter, change } of writes) assert.match(JSON.stringify([filter, change]), new RegExp(`"name":"${id}"`));
      }
    });

    test('which document a write has touched', async () => {
      const { docs } = await visit(apps.mongodb, '/rows');
      assert.deepEqual(docs.map(words), [
        'insert users | insert 1+, insert 2+',
        'update users | update 1: 1/1',
        'update users | update 2: 1/1',
        'update users | update 2: 1/0',
        'update users | update 9: 0/0',
        'update users | update ?: 1/1',
        'update users | update ?: 1/1',
        'update users | update ?: 1/1',
        'update users | update ?: 1/1',
        'update users | update 1: 1/1',
        'update users | update 1: 1/1',
        'update users | update many 1: 1/1',
        'update users | update many ?: 2/2',
        'update users | replace 1: 1/1',
        'update users | update new+: 0/0',
        'findAndModify users | update 1: 1/? before | 1 whole',
        'findAndModify users | update 1: 1/? after | 1 part',
        'findAndModify users | delete 2: 1 before | 1 whole',
        'delete users | delete 1: 1',
        'delete users | delete ?: 0',
        'delete users | delete many ?: 1',
      ]);
    });

    test('transactions: one name for each, and how it ended', async () => {
      const ends = async (address) => {
        const { json, docs, tx } = await visit(apps.mongodb, address), names = [...new Set([...tx, ...docs].map((event) => event.tx).filter(Boolean))];
        return [json, docs.map((event) => (event.tx ? names.indexOf(event.tx) : '-')).join(''), tx.map((event) => `${names.indexOf(event.tx)} ${event.state}`).join(', ')];
      };
      assert.deepEqual(await ends('/commit'), [{ _id: 't', name: 't', coins: 1 }, '000', '0 commit']);
      assert.deepEqual(await ends('/again'), [3, '012', '0 rollback, 1 rollback, 2 commit']);
      assert.deepEqual(await ends('/abort'), [2, '0-', '0 rollback']);
      assert.deepEqual(await ends('/left'), [2, '0-', '0 rollback']);
      assert.deepEqual(await ends('/refused'), [[11000, 251], '00', '0 rollback'], 'a commit after an error');
      assert.deepEqual(await ends('/several'), [3, '01-', '0 commit, 1 commit']);
      const [coins, , conflict] = await ends('/conflict');
      assert.deepEqual([coins, conflict.split(', ').map((each) => each.slice(2)).sort()], [2, ['commit', 'commit', 'rollback']]);
    });

    test('every kind of value', async () => {
      const { docs: [insert, , , { docs: [first, deep, large] }] } = await visit(apps.mongodb, '/values');
      const is = (is, as) => ({ is, as }), omitted = { omitted: true }, id = is('objectId', '66f000000000000000000001');
      const expected = { _id: id, int: 5, double: 2, half: 0.5, nan: is('double', 'NaN'), minus: is('double', '-Infinity'), long: is('long', '9007199254740993'), short: 7, decimal: is('decimal', '1.10'),
        date: is('date', '2026-01-02T03:04:05.006Z'), early: is('date', '0000-12-31T23:59:59.999Z'), uuid: is('uuid', 'c32b2dc9-2c44-48b6-abe8-64b379f2eaee'), bytes: omitted, buffer: omitted, regex: is('regex', '/a.b/im'),
        bson: is('regex', '/a/x'), code: omitted, time: is('timestamp', '4294967298'), min: omitted, max: omitted, ref: { doc: { $ref: 'users', $id: is('objectId', '66f000000000000000000002') } }, yes: true, nothing: null, gone: null,
        map: { doc: { a: { doc: { b: 1 } } } }, list: { list: [1, { list: [2] }, { doc: { a: null } }] }, is: 'a field', ['__proto__']: 1, empty: { doc: {} }, none: { list: [] }, long1: 'x'.repeat(2_000), long2: omitted, emoji: 'şı😀' };
      assert.deepEqual(first, { doc: expected });
      assert.deepEqual(insert.writes[0].change, { doc: expected }, 'as it was sent');
      assert.equal(JSON.stringify(deep).split('"deep"').length - 1, 13, 'one is the _id');
      assert.ok(JSON.stringify(deep).includes('{"omitted":true}'));
      assert.deepEqual(large, { doc: { _id: 'large', list: omitted, after: 1 } });
    });

    test('300 documents: 200 are kept, and so are 200 writes', async () => {
      const { json, docs } = await visit(apps.mongodb, '/many');
      assert.deepEqual([json, docs.map(words)], [300, ['find numbers | 101 whole', 'find numbers | 99 and more whole']]);
      const { docs: [{ writes }] } = await visit(apps.mongodb, '/more than 200 writes');
      assert.deepEqual([writes.length, writes.at(-2).row, writes.at(-1).row, writes.at(-1).many], [201, 199, null, true], 'the last one says that there were more');
    });

    test('at always grows inside a process', () => {
      const at = apps.mongodb.events.filter(({ t }) => t === 'docs' || t === 'tx').map((event) => event.at);
      assert.ok(at.length > 50);
      assert.deepEqual(at, [...new Set(at)].sort((a, b) => a - b));
    });
  });
});
