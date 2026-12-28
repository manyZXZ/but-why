// Uses the driver `mongodb` in every way apps do and prints all they can see of it. The test compares a run with the tool to one without.
// MONGODB: the name of the package. It needs an empty database.
import { AsyncLocalStorage } from 'node:async_hooks';
const { MongoClient, ObjectId, Long, Decimal128, Double, UUID, Binary, Timestamp } = await import(process.env.MONGODB);

const seen = { unhandled: [], commands: [] };
process.on('unhandledRejection', (error) => seen.unhandled.push(error.message));
const context = new AsyncLocalStorage();
context.run('start', () => {});

const client = new MongoClient(process.env.DATABASE_URL, { monitorCommands: true });
client.on('commandStarted', ({ commandName, command }) => { if (!/^(?:hello|isMaster)$/i.test(commandName)) seen.commands.push([commandName, command.batchSize ?? null, command.limit ?? null, Object.keys(command)]); });
const db = client.db(), things = db.collection('things'), numbers = db.collection('numbers');
const id = (n) => new ObjectId(String(n).padStart(24, '0'));

const types = (value) => (value && typeof value === 'object' ? (value._bsontype ?? (Array.isArray(value) ? value.map(types) : value.constructor === Object ? Object.fromEntries(Object.entries(value).map(([name, each]) => [name, types(each)])) : value.constructor?.name)) : typeof value);
// What the server says about its clock is never the same twice.
const steady = (value) => JSON.parse(JSON.stringify(value, (name, each) => (['$clusterTime', 'operationTime', 'opTime', 'electionId', 'signature', 'connectionGeneration', 'cursorId', 'id', 'lastUpdateTime'].includes(name) ? 0 : typeof each === 'bigint' ? `${each}n` : each)) ?? 'null');
const shown = (value) => ({ value: steady(value), types: types(value), type: value?.constructor?.name });
// The place of a call within a line of the driver may be another one, the lines are the same.
const stackOf = ({ stack }) => stack.replace(/(node_modules[^\n]*:\d+):\d+/g, '$1');
const shownError = (error) => ({ ...steady(error), own: Object.getOwnPropertyNames(error).sort(), type: error.constructor.name, message: error.message, labels: error.errorLabels, stack: stackOf(error), cause: error.cause?.message });
const failed = (promise) => promise.then(() => 'no error', shownError);
const does = async (name, run) => { seen[name] = await run().then(shown, shownError); };

await things.createIndex({ name: 1 }, { unique: true });
let read = 0;
const odd = { _id: id(1), name: 'odd', get counted() { return ++read; }, made: { toBSON() { read += 100; return { at: new Date(5) }; } }, nothing: undefined, no: null, run() {}, list: [1, 'two', { three: 3 }], big: Long.fromString('9007199254740993'),
  exact: Decimal128.fromString('1.10'), double: new Double(2), uuid: new UUID('c32b2dc9-2c44-48b6-abe8-64b379f2eaee'), bytes: new Binary(Buffer.from('abc')), time: new Timestamp({ t: 1, i: 2 }), map: new Map([['a', 1]]), found: /a.b/i, long: 'x'.repeat(5_000) };
await does('insertOne', () => things.insertOne(odd));
seen.read = read;
seen['the document of the app'] = Object.keys(odd);
await does('insertOne without _id', async () => { const mine = { _id: undefined, name: 'none' }; const { acknowledged } = await things.insertOne(mine); return { acknowledged, hasId: '_id' in mine }; });
await does('insertMany', () => things.insertMany([{ _id: id(2), name: 'b' }, { _id: id(3), name: 'c' }]));
await does('the same key', () => things.insertOne({ _id: id(4), name: 'b' }));
await does('insertMany that stops', () => things.insertMany([{ _id: id(5), name: 'e' }, { _id: id(6), name: 'b' }, { _id: id(7), name: 'f' }]));
await does('insertMany that goes on', () => things.insertMany([{ _id: id(8), name: 'g' }, { _id: id(9), name: 'b' }, { _id: id(10), name: 'h' }], { ordered: false }));
await does('updateOne', () => things.updateOne({ name: 'b' }, { $set: { n: 1 } }));
await does('updateOne of nothing', () => things.updateOne({ name: 'nobody' }, { $set: { n: 1 } }));
await does('upsert', () => things.updateOne({ _id: id(11) }, { $set: { name: 'new' }, $setOnInsert: { n: 1 } }, { upsert: true }));
await does('updateMany', () => things.updateMany({}, [{ $set: { m: { $add: [1, 1] } } }]));
await does('updateOne without an operator', () => things.updateOne({ name: 'b' }, { n: 1 }));
await does('replaceOne', () => things.replaceOne({ name: 'c' }, { name: 'c', n: 3 }));
await does('findOneAndUpdate', () => things.findOneAndUpdate({ name: 'c' }, { $inc: { n: 1 } }, { returnDocument: 'after', projection: { _id: 0, n: 1 } }));
await does('findOneAndUpdate, all of it', async () => { const { value, ok, lastErrorObject } = await things.findOneAndUpdate({ name: 'c' }, { $inc: { n: 1 } }, { includeResultMetadata: true }); return { value, ok, lastErrorObject }; });
await does('findOneAndDelete', () => things.findOneAndDelete({ name: 'h' }));
await does('findOneAndReplace', () => things.findOneAndReplace({ name: 'nobody' }, { name: 'x' }));
await does('deleteOne', () => things.deleteOne({ name: 'g' }));
await does('deleteMany', () => things.deleteMany({ name: { $in: ['e', 'nobody'] } }));
await does('bulkWrite', () => things.bulkWrite([{ insertOne: { document: { _id: id(20), name: 't' } } }, { updateOne: { filter: { name: 't' }, update: { $set: { n: 2 } } } }, { deleteOne: { filter: { name: 't' } } },
  { updateOne: { filter: { _id: id(21) }, update: { $set: { name: 'up' } }, upsert: true } }]));
await does('bulkWrite that stops', () => things.bulkWrite([{ insertOne: { document: { _id: id(22), name: 'v' } } }, { insertOne: { document: { _id: id(23), name: 'b' } } }, { deleteOne: { filter: { name: 'v' } } }]));
await does('bulkWrite of the client', () => client.bulkWrite([{ namespace: `${db.databaseName}.things`, name: 'insertOne', document: { _id: id(30), name: '30' } }, { namespace: `${db.databaseName}.others`, name: 'insertOne', document: { _id: id(1) } }], { verboseResults: true }));
await does('bulkWrite of the client that stops', () => client.bulkWrite([{ namespace: `${db.databaseName}.things`, name: 'insertOne', document: { _id: id(31), name: 'b' } }]));
await does('without an answer', async () => { const result = await things.insertOne({ _id: id(40), name: '40' }, { writeConcern: { w: 0 } }); while (!await things.findOne({ _id: id(40) })) ; return result; });
await does('findOne', () => things.findOne({ _id: id(1) }));
for (const options of [{ promoteLongs: false }, { useBigInt64: true }, { promoteValues: false }, { promoteBuffers: true }, { raw: true }, { ignoreUndefined: true }, { serializeFunctions: true }, { bsonRegExp: true }])
  await does(`findOne with ${JSON.stringify(options)}`, () => things.findOne({ _id: id(1), missing: undefined }, { ...options })); // findOne with options
await does('count', async () => [await things.countDocuments(), await things.estimatedDocumentCount(), await things.countDocuments({ name: 'b' })]);
await does('distinct', () => things.distinct('n'));
await does('a wrong question', () => things.findOne({ $nope: 1 }));
await does('a wrong pipeline', () => things.aggregate([{ $nope: 1 }]).toArray());
// The server has two texts for it.
await does('too slow', async () => { const { code, type, stack } = await failed(things.findOne({ $where: 'sleep(200) || true' }, { maxTimeMS: 20 })); return { code, type, stack: stack.replace(/.*?\n/, '') }; });
await does('explain', async () => Object.keys(await things.find({ name: 'b' }).explain()).filter((name) => name !== '$clusterTime'));
await does('explain a write', async () => Object.keys(await things.updateOne({ name: 'b' }, { $set: { n: 7 } }, { explain: true })));
await does('a command', async () => (await db.command({ find: 'things', filter: { name: 'b' } })).cursor.firstBatch);

// Cursors. The commands above and below also tell how many documents were asked for, and when.
await numbers.insertMany(Array.from({ length: 250 }, (_, n) => ({ _id: n, n }))); // numbers
const nOf = ({ n }) => n;
await does('toArray', async () => (await numbers.find({}, { batchSize: 100 }).toArray()).map(nOf));
await does('for await that stops', async () => { const got = []; for await (const { n } of numbers.find({}, { batchSize: 10 })) if (got.push(n) === 15) break; return got; });
await does('a stream', async () => { const got = []; for await (const { n } of numbers.find({}, { batchSize: 100 }).stream({ transform: ({ n }) => ({ n: n + 1 }) })) got.push(n); return got.length; });
await does('by hand', async () => {
  const cursor = numbers.find().sort({ n: -1 }).skip(1).limit(5).project({ n: 1 }).map(nOf).batchSize(2), before = [cursor.id ?? null, cursor.closed, Object.keys(cursor).sort()];
  const got = [before, await cursor.hasNext(), await cursor.next(), await cursor.tryNext(), cursor.bufferedCount(), await cursor.count?.(), cursor.closed];
  await cursor.close();
  cursor.rewind();
  got.push(await cursor.next(), await cursor.clone().toArray());
  await cursor.close();
  return got;
});
await does('forEach', async () => { const got = []; await numbers.find().limit(3).forEach((each) => { got.push(each); }); return got; });
await does('aggregate', () => numbers.aggregate([{ $match: { n: { $lt: 5 } } }, { $group: { _id: null, sum: { $sum: '$n' } } }]).toArray());
await does('aggregate into a collection', async () => [await numbers.aggregate([{ $match: { n: 1 } }, { $out: 'copies' }]).toArray(), await db.collection('copies').find().toArray()]);
await does('a cursor that is used twice', async () => { const cursor = numbers.find().limit(1); await cursor.toArray(); return cursor.toArray(); });
await does('names', async () => [(await db.listCollections().toArray()).map(({ name }) => name).sort(), (await things.indexes()).map(({ name }) => name), await things.indexExists('name_1')]);

// Transactions.
await does('withTransaction', () => client.withSession((session) => session.withTransaction(async (own) => {
  await things.updateOne({ name: 'b' }, { $inc: { n: 1 } }, { session });
  return [own === session, session.inTransaction(), (await things.findOne({ name: 'b' }, { session })).n];
})));
let tries = 0;
await does('withTransaction again', () => client.withSession((session) => session.withTransaction(async () => {
  await things.updateOne({ name: 'b' }, { $inc: { n: 1 } }, { session });
  if (++tries === 1) throw Object.assign(new (await import(process.env.MONGODB)).MongoServerError({ message: 'again', errorLabels: ['TransientTransactionError'] }));
  return tries;
})));
await does('a transaction taken back', async () => {
  const session = client.startSession();
  session.startTransaction();
  await things.insertOne({ _id: id(50), name: '50' }, { session });
  await session.abortTransaction();
  const twice = await failed(session.commitTransaction());
  await session.endSession();
  return [twice, await things.findOne({ name: '50' })];
});
await does('an error in a transaction', async () => {
  const session = client.startSession();
  session.startTransaction();
  await things.insertOne({ _id: id(51), name: '51' }, { session });
  const got = [await failed(things.insertOne({ _id: id(52), name: 'b' }, { session })), await failed(things.findOne({}, { session })), await failed(session.commitTransaction())];
  await session.endSession();
  return got;
});
await does('a session that is over', async () => { const session = client.startSession(); await session.endSession(); return things.findOne({}, { session }); });

// What runs beside it.
await does('the context of the app', () => context.run('mine', async () => { const got = [context.getStore()]; await things.findOne(); got.push(context.getStore()); for await (const each of numbers.find().limit(2)) got.push(each.n, context.getStore()); return got; }));
await does('order', async () => {
  const order = [];
  await Promise.all([numbers.findOne({ _id: 1 }).then(() => order.push('first')), Promise.resolve().then(() => order.push('a')).then(() => order.push('b'))]);
  return order;
});
void things.insertOne({ _id: id(2) }); // nobody waits for it
await new Promise((resolve) => { setTimeout(resolve, 50); });
void things.find({ $nope: 1 }).toArray(); // nobody hears of it
await does('watch', async () => {
  const stream = things.watch([], { fullDocument: 'updateLookup' }), change = stream.next();
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  await things.updateOne({ name: 'b' }, { $set: { n: 77 } });
  const { operationType, fullDocument, updateDescription } = await change;
  await stream.close();
  return { operationType, fullDocument, updateDescription };
});
if (AbortSignal.any) await does('abort', async () => { const stop = new AbortController(), work = numbers.find({ $where: 'sleep(5) || true' }, { signal: stop.signal }).toArray(); setTimeout(() => stop.abort(new Error('enough')), 50); return work; });
seen['a call that throws'] = (() => { try { return things.find({}, { readPreference: 5 }) && 'nothing'; } catch (error) { return shownError(error); } })();
seen.functions = [things.insertOne, things.find, client.db, things.find().next].map(({ name, length }) => [name, length]);
await new Promise((resolve) => { setTimeout(resolve, 50); });
await client.close();
await does('closed', () => new MongoClient('mongodb://127.0.0.1:1/x', { serverSelectionTimeoutMS: 100 }).db().collection('a').findOne());
console.log(JSON.stringify(seen));
