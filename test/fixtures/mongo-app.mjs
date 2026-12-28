// A server with one path for each thing that `mongo.test.mjs` looks at. "// <name>" marks the line of a call. MONGODB: the name of the package.
import http from 'node:http';
const { Binary, BSONRegExp, Code, DBRef, Decimal128, Double, Int32, Long, MaxKey, MinKey, MongoClient, MongoServerError, ObjectId, Timestamp, UUID } = await import(process.env.MONGODB);

const client = new MongoClient(process.env.DATABASE_URL, { maxPoolSize: 2 }), db = client.db(), users = db.collection('users'), numbers = db.collection('numbers');
await users.createIndex({ name: 1 }, { unique: true });
await users.createIndex({ email: 1 }, { unique: true, sparse: true });
await users.createIndex({ nick: 1 }, { unique: true, collation: { locale: 'en', strength: 2 }, partialFilterExpression: { nick: { $exists: true } } });
await numbers.insertMany(Array.from({ length: 300 }, (_, n) => ({ _id: n, text: 'x' })), { ordered: false }).catch(() => {}); // two of these apps can have one database
// Another way to call the same thing: no function of the app waits for the answer.
const later = (work) => new Promise((resolve, reject) => { setImmediate(() => { work().then(resolve, reject); }); });
let tries = 0;

const routes = {
  '/one': (id) => users.findOne({ name: id }), // one
  '/loop': async (id) => { let sum = 0; for await (const { _id } of numbers.find({ _id: { $lt: 30 } }, { batchSize: 10, comment: id })) sum += _id; return sum; }, // loop
  '/made': async (id) => { const cursor = numbers.find({ _id: 1 }).comment(id); await users.countDocuments({ name: id }); return later(() => cursor.toArray()); }, // made
  '/bulk': (id) => users.bulkWrite([{ insertOne: { document: { name: id } } }, { updateOne: { filter: { name: id }, update: { $inc: { n: 1 } } } }, { deleteOne: { filter: { name: id } } }]).then(({ deletedCount }) => deletedCount), // bulk
  '/chain': async (id) => { await users.updateOne({ name: id }, { $set: { a: 1 } }, { upsert: true }); await users.updateOne({ name: id }, { $set: { a: 2 } }); return (await users.deleteOne({ name: id })).deletedCount; }, // chain
  '/coins': async (id) => (await users.updateOne({ name: id }, { $inc: { coins: 1 } })).modifiedCount,
  '/new': async (id) => (await users.insertOne({ _id: `the id of ${id}`, name: id, coins: 0 })).acknowledged,
  '/many': async () => (await numbers.find().toArray()).length,
  '/asked': async () => {
    const invites = db.collection('invites'), token = { inviteToken: 'quiet-river-lamp' };
    await invites.findOne(token);
    await invites.find({ ...token, _id: { $in: Array.from({ length: 300 }, (_, n) => n) } }).toArray();
    await invites.find().toArray();
    await invites.aggregate([{ $match: token }, { $sort: { _id: 1 } }, { $match: { open: true } }]).toArray();
    await invites.countDocuments(token);
    await invites.estimatedDocumentCount();
    return await invites.distinct('name', token);
  },
  '/more than 200 writes': async () => (await db.collection('many').insertMany(Array.from({ length: 201 }, (_, n) => ({ _id: n })))).insertedCount,

  '/values': async () => {
    const all = db.collection('values'), date = new Date('2026-01-02T03:04:05.006Z');
    await all.insertOne({ _id: new ObjectId('66f000000000000000000001'), int: new Int32(5), double: new Double(2), half: 0.5, nan: NaN, minus: -Infinity, long: Long.fromString('9007199254740993'), short: Long.fromNumber(7), decimal: Decimal128.fromString('1.10'),
      date, early: new Date(-62135596800001), uuid: new UUID('c32b2dc9-2c44-48b6-abe8-64b379f2eaee'), bytes: new Binary(Buffer.from('ab')), buffer: Buffer.from('ab'), regex: /a.b/im, bson: new BSONRegExp('a', 'x'), code: new Code('1'), time: new Timestamp({ t: 1, i: 2 }), min: new MinKey(), max: new MaxKey(),
      ref: new DBRef('users', new ObjectId('66f000000000000000000002')), yes: true, nothing: null, gone: undefined, map: new Map([['a', new Map([['b', 1]])]]), list: [1, [2], { a: undefined }], is: 'a field', __proto__: null, ['__proto__']: 1, empty: {}, none: [], long1: 'x'.repeat(2_000), long2: 'x'.repeat(2_001), emoji: 'şı😀' });
    let deep = 'end';
    for (let n = 0; n < 30; n++) deep = { deep };
    await all.insertOne({ _id: 'deep', deep });
    await all.insertOne({ _id: 'large', list: Array.from({ length: 50_000 }, (_, n) => n), after: 1 });
    return (await all.find().toArray()).length;
  },

  // What each write says about its document. The answer is what the app gets.
  '/rows': async () => {
    await users.insertMany([{ _id: 1, name: 'a', email: 'A', nick: 'A' }, { _id: 2, name: 'b' }]);
    await users.updateOne({ name: 'a' }, { $set: { coins: 1 } });                                            // by a unique index
    await users.updateOne({ _id: 2 }, { $set: { coins: 2 } });
    await users.updateOne({ _id: 2 }, { $set: { coins: 2 } });                                               // nothing new
    await users.updateOne({ _id: 9 }, { $set: { coins: 2 } });                                               // there is none
    await users.updateOne({ coins: 1 }, { $set: { coins: 3 } });                                             // no index
    await users.updateOne({ email: 'A' }, { $set: { coins: 4 } });                                           // a sparse index
    await users.updateOne({ nick: 'a' }, { $set: { coins: 5 } }, { collation: { locale: 'en', strength: 2 } });
    await users.updateOne({ name: 'A' }, { $set: { coins: 6 } }, { collation: { locale: 'en', strength: 2 } }); // finds 'a', the index does not
    await users.updateOne({ name: { $eq: 'a' }, coins: { $gt: 1 } }, { $set: { coins: 7 } });
    await users.updateOne({ $and: [{ name: 'a' }] }, { $set: { name: 'c' } });                               // changes its own key
    await users.updateMany({ name: 'c' }, { $set: { coins: 8 } });
    await users.updateMany({}, { $set: { all: 1 } });
    await users.replaceOne({ name: 'c' }, { name: 'c', coins: 9 });
    await users.updateOne({ name: 'd' }, { $set: { coins: 1 } }, { upsert: true });
    await users.findOneAndUpdate({ coins: 9 }, { $inc: { coins: 1 } });
    await users.findOneAndUpdate({ name: 'c' }, { $inc: { coins: 1 } }, { projection: { _id: 0, coins: 1 }, returnDocument: 'after' });
    await users.findOneAndDelete({ coins: 2 });
    await users.deleteOne({ name: 'c' });
    await users.deleteOne({ name: 'nobody' });
    await users.deleteMany({});
    return 'done';
  },

  '/commit': async () => client.withSession((session) => session.withTransaction(async () => {
    await users.insertOne({ _id: 't', name: 't' }, { session });
    await users.updateOne({ name: 't' }, { $set: { coins: 1 } }, { session });
    return users.findOne({ name: 't' }, { session });
  })),
  '/again': async () => {
    tries = 0;
    return client.withSession((session) => session.withTransaction(async () => {
      await users.updateOne({ name: 't' }, { $inc: { coins: 1 } }, { session });
      if (++tries < 3) throw new MongoServerError({ message: 'again', errorLabels: ['TransientTransactionError'] });
      return tries;
    }));
  },
  '/abort': async () => { const session = client.startSession(); try { session.startTransaction(); await users.updateOne({ name: 't' }, { $set: { coins: 100 } }, { session }); await session.abortTransaction(); return (await users.findOne({ name: 't' })).coins; } finally { await session.endSession(); } },
  // The end of a session takes its transaction back.
  '/left': async () => { const session = client.startSession(); session.startTransaction(); await users.updateOne({ name: 't' }, { $set: { coins: 100 } }, { session }); await session.endSession(); return (await users.findOne({ name: 't' })).coins; },
  '/refused': async () => {
    const session = client.startSession(), said = [];
    try {
      session.startTransaction();
      await users.updateOne({ name: 't' }, { $set: { coins: 100 } }, { session });
      await users.insertOne({ _id: 't' }, { session }).catch(({ code }) => { said.push(code); });
      await session.commitTransaction().catch(({ code }) => { said.push(code); });
      return said;
    } finally {
      await session.endSession();
    }
  },
  '/several': async () => { const session = client.startSession(); try { for (const coins of [1, 2]) { session.startTransaction(); await users.updateOne({ name: 't' }, { $set: { coins } }, { session }); await session.commitTransaction(); } await users.updateOne({ name: 't' }, { $set: { coins: 3 } }, { session }); return 3; } finally { await session.endSession(); } },
  // Two of them want the same document, and one has to begin again.
  '/conflict': async () => {
    const add = () => client.withSession((session) => session.withTransaction(async () => { const { coins } = await users.findOne({ name: 't' }, { session }); await new Promise((resolve) => { setTimeout(resolve, 30); }); await users.updateOne({ name: 't' }, { $set: { coins: coins + 1 } }, { session }); }));
    await users.updateOne({ name: 't' }, { $set: { coins: 0 } });
    await Promise.all([add(), add()]);
    return (await users.findOne({ name: 't' })).coins;
  },
};

http.createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://a');
  try {
    response.end(JSON.stringify(await routes[decodeURIComponent(pathname)](searchParams.get('id'))));
  } catch (error) {
    response.writeHead(500).end(error.stack);
  }
}).listen(process.env.PORT, '127.0.0.1');
