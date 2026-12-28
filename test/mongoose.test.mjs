import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { runScript, startApp, until } from './support/app.mjs';
import { byStep, visit, words } from './support/mongo-events.mjs';
import { noMongo, startMongo } from './support/mongo.mjs';

const fixture = 'test/fixtures/mongoose-app.mjs';
let mongo;

// What the tool says about each step of `mongoose-behaviour.mjs`.
const SAID = {
  early: '2 x find guilds | 0 whole; insert users | insert 1+; insert users | insert 2+',
  'hook of save': '14 x find users | 0 whole',
  create: 'insert guilds | insert 10+',
  'create several': 'insert guilds | insert 11+; insert guilds | insert 12+',
  'create of what is there': 'insert guilds | insert 10+ | E11000',
  'create without what it needs': 'insert guilds | insert 13+ | ValidationError',
  'create several, one of them wrong': 'insert guilds | insert 15+ | ValidationError; insert guilds | insert 14+',
  'insertMany': 'insert guilds | insert 20+, insert 21+',
  'insertMany with a wrong one': 'insert guilds | insert 23+ | ValidationError',
  'insertMany that goes on': 'insert guilds | insert 25+ | ValidationError; insert guilds | insert 24+; insert guilds | insert 20+ | E11000',
  'insertMany, lean': 'insert guilds | insert 26+',
  save: 'find guilds | 1 whole; update guilds | update 10: 1/1',
  'save of nothing new': 'find guilds | 1 whole; find guilds | 1 part',
  'save that is refused': 'find guilds | 1 whole; update guilds | update 10: ?/? | ValidationError',
  'two saves at once': 'find guilds | 1 whole; update guilds | update 11: 1/1',
  'save of an old version': '2 x find guilds | 1 whole; update guilds | update 11: 1/1; update guilds | update 11: 0/0',
  'save of what is gone': 'insert users | insert 3+; delete users | delete 3: 1; update users | update 3: 0/0',
  'a document that deletes itself': 'insert users | insert 4+; delete users | delete 4: 1',
  find: 'find guilds | 3 part',
  'find, lean': 'find guilds | 8 whole',
  'findById': 'find guilds | 1 whole',
  populate: 'find guilds | 1 whole; find users | 1 whole; find guilds | 1 whole; 2 x find users | 1 whole',
  'hook of updateOne': '4 x aggregate users | 1 computed',
  'updateOne': 'update guilds | update 10: 1/1',
  'updateOne that is refused': 'update guilds | update ?(+): ?/? | ValidationError',
  'updateOne of another type': 'update guilds | update ?(+): ?/? | CastError',
  'updateMany': 'update guilds | update many ?: 1/1',
  'findOneAndUpdate': 'findAndModify guilds | update 30+: 0/0 after | 1 whole',
  'findOneAndDelete': 'findAndModify guilds | delete 30: 1 before | 1 whole',
  'replaceOne': 'update users | replace 2: 1/1',
  'bulkWrite': 'update guilds | update 10: 1/1; insert guilds | insert 40+',
  'bulkWrite that goes on': 'insert guilds | insert 43+',
  'bulkSave': 'find guilds | 2 whole; update guilds | update 20: 1/1, update 21: 1/1',
  exists: 'find guilds | 1 part; find guilds | 0 part; aggregate guilds | 1 computed; count guilds | 1 computed; distinct guilds | 9 computed',
  aggregate: 'aggregate guilds | 1 part',
  'a wrong aggregate': 'aggregate guilds | 0 computed | Location40324',
  'a cursor': '5 x find guilds | 2 whole',
  'a cursor of an aggregate': 'aggregate guilds | 10 whole',
  'eachAsync': 'find guilds | 10 whole',
  'a query twice': 'find users | 1 whole',
  'a wrong query': 'find users | 0 whole | BadValue',
  'orFail': 'find users | 0 whole',
  'a transaction': 'insert users | insert 60+; update guilds | update 10: 1/1',
  'a transaction taken back': 'find guilds | 1 whole; update guilds | update 10: 1/1; find guilds | 1 whole',
  'the native collection': 'find users | 1 whole; aggregate users | 1 computed; find users | 3 whole',
  'the context of the app': 'find users | 1 whole; insert users | insert 72+',
  'save without catch': 'insert guilds | insert 80+ | ValidationError',
  'findOne without catch': 'find guilds | 0 whole | BadValue',
  'create without catch': 'insert guilds | insert 10+ | E11000',
};

// The same for `mongoose-more.mjs`.
const MORE = {
  create: 'insert shops | insert 1+',
  'the same name': 'insert shops | insert 2+ | E11000',
  people: 'insert people | insert 10+; insert people | insert 11+',
  'a discriminator': 'insert people | insert 12+; update people | update 12: 1/1; find people | 1 whole; update people | update ?: 1/1; aggregate people | 1 computed',
  links: 'update shops | update 1: 1/1',
  toJSON: 'find shops | 1 whole',
  lean: 'find shops | 1 part',
  'populate, deep': 'find shops | 1 part; find people | 2 whole; find people | 1 part; find people | 2 whole; find people | 1 part',
  'populate, lean': 'find shops | 1 part; 2 x find people | 1 whole',
  subdocuments: 'find shops | 1 part; update shops | update 1: 1/1; find shops | 1 part',
  hook: '2 x aggregate people | 1 computed',
  'a hook that changes the update': 'findAndModify shops | update 1: 1/? after | 1 part',
  'hook after': '2 x update people | update ?: 0/0',
  rawResult: 'findAndModify shops | update 1: 1/? before | 1 part',
  'a hook that refuses an answer': 'insert people | insert 13+; find people | 1 whole',
  'hook of insertMany': 'find people | 1 whole',
  'a hook after insertMany': 'insert shops | insert 3+',
  strict: 'update people | update ?(+): ?/? | StrictModeError; update people | update ?: 1/1',
  'aggregate with a hook': 'aggregate shops | 1 part',
  'a document that is deleted': 'find shops | 1 part; delete shops | delete 3: 1; update shops | update 3: 0/0',
  'hook of delete': 'delete people | delete many ?: 0',
  'hook with a note': '2 x insert notes | insert 900+ | ValidationError',
  'a hook after the save whose own document is wrong': 'insert noteds | insert 2+',
  'withTransaction again': Array(3).fill('find people | 1 whole; update people | update 10: 1/1').join('; '),
  'connection.transaction': 'find people | 1 whole; 2 x update people | update 10: 1/1',
  'two that meet': 'update people | update ?: 1/1; update people | update ?: ?/? | WriteConflict; find people | 1 whole',
  'sessions of the context': 'update people | update ?: 1/1; find people | 1 whole',
  'another connection': 'delete people | delete many ?: 0; insert people | insert new+; 2 x aggregate people | 1 computed',
  useDb: 'find people | 1 whole',
  'a model that is made again': 'find people | 1 whole',
  'a cursor that is left early': '2 x find people | 5 whole',
  'a cursor that is closed': 'find people | 5 whole',
  'for await over a query': 'find people | 3 whole',
  watch: 'insert people | insert 2000+',
  maxTimeMS: 'find people | 0 whole | MaxTimeMSExpired',
  'a signal': 'find people | 0 whole',
  'closed in the middle': 'find people | 0 whole',
};

/** What is said of calls that ran at the same time, in an order of its own. '2 x' is told only of neighbours. */
const inOrder = (all) => all.split('; ').flatMap((one) => { const [, times, what] = /^(?:(\d+) x )?(.*)$/.exec(one); return Array(Number(times ?? 1)).fill(what); }).sort();

describe('Mongoose', { skip: noMongo }, () => {
  before(async () => { mongo = await startMongo(); });
  after(() => mongo?.stop());

  for (const MONGOOSE of ['mongoose', 'mongoose-8']) describe(MONGOOSE, () => {
    test('the app sees the same with and without the tool, and every operation is told once', async () => {
      const run = async (options) => {
        await mongo.db(`behaviour-${MONGOOSE}`).dropDatabase();
        return runScript('mongoose-behaviour.mjs', { env: { MONGOOSE, DATABASE_URL: mongo.url(`behaviour-${MONGOOSE}`) }, ...options });
      };
      const events = [], watched = await run({ watch: true, events }), plain = await run({});
      assert.deepEqual(watched, plain);
      assert.equal(plain.unhandled.length, 3);
      assert.match(plain['save that is refused'].value[0].stack, /mongoose[^\\/]*[\\/]lib/);
      const said = byStep('mongoose-behaviour.mjs', events);
      const expected = { ...SAID, ...(MONGOOSE === 'mongoose-8' && { 'save of nothing new': '2 x find guilds | 1 whole' }) };
      assert.deepEqual({ ...said, early: inOrder(said.early) }, { ...expected, early: inOrder(expected.early) });
      assert.deepEqual(events.filter(({ t }) => t === 'tx').map(({ state }) => state), ['commit', 'rollback']);
    });

    test('hooks, plugins, sessions, several databases, cursors that end early: the app sees the same', async () => {
      const run = async (options) => {
        for (const name of [`more-${MONGOOSE}`, `more-${MONGOOSE}-b`]) await mongo.db(name).dropDatabase();
        return runScript('mongoose-more.mjs', { env: { MONGOOSE, DATABASE_URL: mongo.url(`more-${MONGOOSE}`) }, ...options });
      };
      const events = [], watched = await run({ watch: true, events }), plain = await run({});
      // Behind a call of the driver that has a `then` right after it, V8 finds another name for the function in it.
      for (const seen of [watched, plain]) seen.commands.sort();                 // several are on their way at once
      for (const seen of [watched, plain]) seen['a hook after insertMany'].stack = seen['a hook after insertMany'].stack.replace(/<computed>\.then|_this\.\$__collection\.insertMany\.then/, 'then');
      assert.deepEqual(watched, plain);
      // `populate` asks for several at once: `2 x …` is two of them in a row.
      const eachOnce = (all) => all.replace(/(\d) x ([^;]*)/g, (_, times, one) => Array(Number(times)).fill(one).join('; '));
      const said = byStep('mongoose-more.mjs', events);
      assert.deepEqual(Object.fromEntries(Object.keys(MORE).map((name) => [name, name === 'populate, deep' ? inOrder(eachOnce(said[name])) : said[name]])), { ...MORE, 'populate, deep': inOrder(eachOnce(MORE['populate, deep'])) });
      assert.deepEqual(events.filter(({ t }) => t === 'tx').map(({ state }) => state), ['rollback', 'rollback', 'commit', 'rollback', 'commit', 'rollback', 'commit']);
    });

    test('20 requests at once, also before the connection: every operation keeps its line and its request', async (t) => {
      const app = await startApp([process.execPath, fixture], { env: { MONGOOSE, DATABASE_URL: mongo.url(`app-${MONGOOSE}`) } });
      t.after(() => app.stop());
      const ways = {
        save: ['insert logs hook', 'insert guilds save', 'insert logs hook', 'update guilds save again'],
        create: ['insert users create', 'insert logs hook', 'insert guilds create two', 'insert logs hook', 'insert guilds create two', 'find guilds made in a function', 'find users made in a function'],
        chain: ['update guilds upsert', 'find guilds query', 'findAndModify guilds findOneAndUpdate', 'update guilds bulkWrite', 'delete guilds bulkWrite'],
        refused: ['insert logs hook', 'insert guilds ok', 'update guilds refused save', 'insert guilds refused create', 'update guilds refused update', 'insert logs hook', 'insert guilds the same key'],
        early: ['find guilds early'],
      }, all = Object.keys(ways);
      const visits = await Promise.all(Array.from({ length: 20 }, (_, n) => visit(app, `/${all[n % all.length]}?id=r${n}`).then((seen) => ({ ...seen, way: all[n % all.length] }))));
      assert.ok(app.events.findIndex(({ t }) => t === 'docs') > app.events.findLastIndex(({ t }) => t === 'request'), 'all of them had to wait');
      for (const { id, way, docs, json } of visits) {
        const lines = new Map(ways[way].map((each) => { const mark = each.split(' ').slice(2).join(' '); return [app.lineOf(mark), mark]; }));
        assert.deepEqual(docs.map(({ does, collection, site }) => `${does} ${collection} ${lines.get(site?.line)}`), ways[way], `${way} ${id}`);
        if (way === 'refused') {
          assert.deepEqual(json, ['ValidationError', 'ValidationError', 'ValidationError', 11000]);
          assert.deepEqual(docs.map(words).filter((each) => /Error|E11000/.test(each)), ['update guilds | update new: ?/? | ValidationError', 'insert guilds | insert new+ | ValidationError', 'update guilds | update ?(+): ?/? | ValidationError', 'insert guilds | insert new+ | E11000']);
          assert.deepEqual([docs[2].writes[0].row, docs[2].writes[0].change], [docs[1].writes[0].row, { doc: { $set: { doc: { coins: 101 } } } }]);
          assert.equal(docs[3].writes[0].change.doc.coins, 'many', 'what the app gave, though it does not fit');
        }
        if (way === 'save') assert.deepEqual(docs[3].writes[0].change.doc.$set, { doc: { 'warnings.0.count': 5, coins: 2 } });
      }
      assert.equal(app.events.filter(({ t, requestId }) => t === 'docs' && !requestId).length, 0);
      // Mongoose makes its unique index while the first requests already run. From then on the filter by it leads to the document.
      const expected = ['findAndModify guilds | update new: 1/? before | 1 whole', 'update guilds | update new: 1/1', 'delete guilds | delete new: 1'].join();
      await until(async () => (await visit(app, '/chain?id=later')).docs.map(words).slice(2).join() === expected, 'the documents of these writes');
    });
  });
});
