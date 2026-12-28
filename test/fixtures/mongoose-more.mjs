// Uses more of Mongoose, in ways that lean on its hooks, its connections and its sessions, and prints all that an app can see of it.
// The test compares a run with the tool to one without. MONGOOSE: the name of the package. It needs two empty databases, the second is called like the first with `-b`.
import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
const { default: mongoose } = await import(process.env.MONGOOSE);

const { Schema } = mongoose, id = (n) => new mongoose.Types.ObjectId(String(n).padStart(24, '0')), url = process.env.DATABASE_URL, second = url.replace('?', '-b?');
const seen = { unhandled: [], hooks: [], commands: [], pool: [] };
process.on('unhandledRejection', (error) => seen.unhandled.push(error.message));
const context = new AsyncLocalStorage();
const steady = (value) => JSON.parse(JSON.stringify(value, (name, each) => (['$clusterTime', 'operationTime', 'opTime', 'electionId', 'signature', 'connectionGeneration', 'lastUpdateTime', 'createdAt', 'updatedAt', '_data'].includes(name) ? 0 : typeof each === 'bigint' ? `${each}n` : each)) ?? 'null');
const shown = (value) => ({ value: steady(value), type: value?.constructor?.name });
const stackOf = ({ stack }) => stack.replace(/(node_modules[^\n]*:\d+):\d+/g, '$1');
const shownError = (error) => ({ ...steady(error), own: Object.getOwnPropertyNames(error).sort(), type: error.constructor.name, message: error.message, stack: stackOf(error), cause: error.cause?.message });
const failed = (promise) => promise.then(() => 'no error', shownError);
const does = async (name, run) => { seen[name] = await run().then(shown, shownError); };

mongoose.plugin((schema) => { schema.pre('save', function plugin() { seen.hooks.push(['plugin', this.constructor.modelName, context.getStore() ?? null]); }); });
const part = new Schema({ kind: String, amount: { type: Number, set: (value) => Math.round(value) } }, { _id: false });
const shopSchema = new Schema({
  _id: Schema.Types.ObjectId, name: { type: String, unique: true, set: (value) => value.trim(), get: (value) => value && `<${value}>` }, tags: [String], parts: [part], prices: { type: Map, of: new Schema({ net: Number }, { _id: false }) },
  secret: { type: String, select: false }, big: Schema.Types.Decimal128, bytes: Buffer, long: BigInt, owner: { type: Schema.Types.ObjectId, ref: 'Person' }, people: [{ type: Schema.Types.ObjectId, ref: 'Person' }],
}, { timestamps: true, toJSON: { virtuals: true, getters: true, versionKey: false } });
shopSchema.virtual('count').get(function count() { return this.tags?.length; });
shopSchema.virtual('staff', { ref: 'Person', localField: '_id', foreignField: 'shop' });
shopSchema.pre('findOneAndUpdate', async function before() { seen.hooks.push(['before', JSON.stringify(this.getUpdate()).replace(/"\d{4}-[^"]*"/g, '0')]); this.set({ tags: ['by a hook'] }); await Person.countDocuments(); }); // hook
shopSchema.post('findOneAndUpdate', async function after(found) { seen.hooks.push(['after', found?.name]); await Person.updateOne({ name: 'nobody' }, { age: 1 }); }); // hook after
shopSchema.post('save', function after(document, next) { setTimeout(() => { seen.hooks.push(['saved', document.name]); next(); }, 5); });
shopSchema.post('save', (error, _document, next) => { seen.hooks.push(['error', error.name]); next(error.code === 11000 ? new Error('there already') : error); });
shopSchema.pre('deleteOne', { document: true, query: false }, async function before() { await Person.deleteMany({ shop: this._id }); }); // hook of delete
shopSchema.pre('aggregate', function before() { this.pipeline().push({ $limit: 1 }); });
shopSchema.pre('insertMany', async function before() { await Person.findOne(); }); // hook of insertMany
shopSchema.post('insertMany', (documents) => { if (documents[0].name === '<thrown>') throw new Error('too late'); });
const personSchema = new Schema({ _id: Schema.Types.ObjectId, name: String, age: Number, shop: { type: Schema.Types.ObjectId, ref: 'Shop' }, boss: { type: Schema.Types.ObjectId, ref: 'Person' } }, { discriminatorKey: 'kind' });
personSchema.post('findOne', async (found) => { if (found?.name === 'refused') throw new Error('not for you'); });
personSchema.pre('updateOne', async function before() { if (this.getUpdate().$set?.name === 'refused') throw new Error('not so'); });

await does('without buffering', async () => { const own = mongoose.createConnection(); const Early = own.model('Early', new Schema({ n: Number }, { bufferCommands: false, autoCreate: false, autoIndex: false })); return Early.findOne(); });
await does('buffering that ends', async () => { const own = mongoose.createConnection(); const Early = own.model('Early', new Schema({ n: Number }, { bufferTimeoutMS: 50, autoCreate: false, autoIndex: false })); return [await failed(Early.findOne()), await failed(Early.create({ n: 1 })), await failed(Early.collection.insertOne({}))]; });

const connection = await mongoose.connect(url, { monitorCommands: true, maxPoolSize: 3, autoIndex: false }).then(() => mongoose.connection), client = connection.getClient();
for (const name of ['commandStarted', 'commandSucceeded', 'commandFailed']) client.on(name, ({ commandName }) => { if (!/^(?:hello|isMaster|create|createIndexes|killCursors|getMore)$/i.test(commandName)) seen.commands.push(`${name} ${commandName}`); });
for (const name of ['connectionCheckOutStarted', 'connectionCheckOutFailed']) client.on(name, () => { seen.pool.push(name); });
const Shop = mongoose.model('Shop', shopSchema), Person = mongoose.model('Person', personSchema), Worker = Person.discriminator('Worker', new Schema({ job: String }));
await Shop.createIndexes();

await does('create', () => context.run('mine', () => Shop.create({ _id: id(1), name: ' one ', tags: ['a'], parts: [{ kind: 'x', amount: 1.6 }], prices: { eur: { net: 1 } }, secret: 'hidden', big: '1.10', bytes: Buffer.from('abc'), long: 9007199254740993n })));
await does('the same name', () => Shop.create({ _id: id(2), name: 'one' }));
await does('people', () => Person.create([{ _id: id(10), name: 'ann', shop: id(1), age: 40 }, { _id: id(11), name: 'bob', shop: id(1), boss: id(10), age: 20 }], { ordered: true }));
await does('a discriminator', async () => { const worker = await Worker.create({ _id: id(12), name: 'cem', job: 'cook', boss: id(11), age: 30 }); worker.job = 'baker'; await worker.save(); return [worker, (await Person.findOne({ name: 'cem' })).constructor.modelName, await Worker.updateOne({ name: 'cem' }, { job: 'none' }), await Worker.countDocuments()]; });
await does('links', () => Shop.updateOne({ _id: id(1) }, { owner: id(11), people: [id(10), id(11), id(12), id(99)] }));
await does('toJSON', async () => { const shop = await Shop.findOne({ name: 'one' }).select('+secret'); return [shop.toJSON(), shop.toObject(), shop.name, shop.count, shop.prices.get('eur').net, shop.big.toString(), shop.bytes.toString(), String(shop.long), shop.isModified(), shop.secret]; });
await does('lean', async () => { const shop = await Shop.findOne({ name: 'one' }).lean(); return [Object.keys(shop), shop.name, shop.big.toString(), shop.bytes.constructor.name, String(shop.long)]; });
await does('populate, deep', () => Shop.findOne().populate({ path: 'owner', select: 'name boss', populate: { path: 'boss', select: 'name' } }).populate({ path: 'people', match: { age: { $gt: 25 } }, options: { sort: { age: -1 } } }).populate('staff'));
await does('populate, lean', () => Shop.find().populate({ path: 'staff', match: { age: { $lt: 30 } }, perDocumentLimit: 1 }).populate('owner').lean());
await does('subdocuments', async () => { const shop = await Shop.findById(id(1)); shop.parts.push({ kind: 'y', amount: 2.2 }); shop.parts[0].amount = 9.9; shop.prices.set('usd', { net: 2 }); shop.prices.delete('eur'); shop.tags.pull('a'); shop.markModified('tags'); const paths = shop.modifiedPaths(); await shop.save(); return [paths, shop, await Shop.findById(id(1)).lean()]; });
await does('a hook that changes the update', () => Shop.findOneAndUpdate({ name: 'one' }, { $set: { 'parts.0.kind': 'z' } }, { new: true }));
await does('rawResult', async () => { const all = await Shop.findOneAndUpdate({ name: 'one' }, { $inc: { __v: 1 } }, { includeResultMetadata: true }); return [Object.keys(all).sort(), all.lastErrorObject, all.value.name]; });
await does('a hook that refuses an answer', async () => { await Person.create({ _id: id(13), name: 'refused' }); return Person.findOne({ name: 'refused' }); });
await does('a hook that refuses an update', () => Person.updateOne({ name: 'ann' }, { $set: { name: 'refused' } }));
await does('a hook after insertMany', () => Shop.insertMany([{ _id: id(3), name: 'thrown' }]));
await does('strict', async () => [await Person.updateOne({ name: 'ann' }, { nope: 1 }), await failed(Person.updateOne({ name: 'ann' }, { nope: 1 }, { strict: 'throw' })), await failed(Person.findOne({ age: 'old' })), await Person.updateOne({ age: '40' }, { age: '41' }), await Person.updateOne({}, {})]);
await does('aggregate with a hook', async () => [(await Shop.aggregate([{ $match: {} }, { $project: { name: 1 } }])).length, await Shop.aggregate([{ $match: {} }]).explain().then(() => 'explained')]);
await does('a document that is deleted', async () => { const shop = await Shop.findById(id(3)); return [await shop.deleteOne(), shop.$isDeleted?.() ?? null, await failed(shop.updateOne({ name: 'x' }).exec())]; });

const Note = mongoose.model('Note', new Schema({ _id: Schema.Types.ObjectId, n: { type: Number, required: true } })), noted = new Schema({ _id: Schema.Types.ObjectId, name: String });
for (const when of ['pre', 'post']) noted[when]('save', async function hook() { if (this.name === when) await Note.create({ _id: id(900) }); }); // hook with a note
const Noted = mongoose.model('Noted', noted);
await does('a hook before the save whose own document is wrong', () => Noted.create({ _id: id(1), name: 'pre' }));
await does('a hook after the save whose own document is wrong', () => Noted.create({ _id: id(2), name: 'post' }));

// Sessions.
let tries = 0;
await does('withTransaction again', async () => { const session = await mongoose.startSession(); const done = await session.withTransaction(async () => {
  const ann = await Person.findOne({ name: 'ann' }).session(session);
  ann.age++;
  await ann.save(); // in withTransaction
  if (++tries < 3) throw Object.assign(new mongoose.mongo.MongoServerError({ message: 'again' }), { errorLabelSet: new Set(['TransientTransactionError']), hasErrorLabel: (name) => name === 'TransientTransactionError' });
  return ann.age;
}); await session.endSession(); return [done, tries, session.hasEnded, (await Person.findOne({ name: 'ann' })).age]; });
await does('connection.transaction', async () => { const ann = await Person.findOne({ name: 'ann' }); const error = await failed(connection.transaction(async (session) => { ann.age = 1; await ann.save({ session }); throw new Error('no'); })); return [error, ann.age, ann.isModified('age'), (await ann.save()).age]; });
await does('two that meet', async () => { const [a, b] = [await connection.startSession(), await connection.startSession()]; a.startTransaction(); b.startTransaction(); await Person.updateOne({ name: 'ann' }, { age: 5 }, { session: a }); const late = await Person.updateOne({ name: 'ann' }, { age: 6 }, { session: b }).catch(({ code, name, errorLabelSet }) => [code, name, [...errorLabelSet]]); await a.commitTransaction(); await b.abortTransaction().catch(() => {}); await a.endSession(); await b.endSession(); return [late, (await Person.findOne({ name: 'ann' })).age]; });
if (mongoose.version.startsWith('9') || mongoose.version.startsWith('8')) await does('sessions of the context', async () => { mongoose.set('transactionAsyncLocalStorage', true); await connection.transaction(async () => { await Person.updateOne({ name: 'bob' }, { age: 21 }); }); mongoose.set('transactionAsyncLocalStorage', false); return (await Person.findOne({ name: 'bob' })).age; });

// Several databases.
await does('another connection', async () => { const other = await mongoose.createConnection(second, { bufferCommands: false }).asPromise(); const There = other.model('Person', new Schema({ name: String })); await There.deleteMany(); await There.create({ name: 'over there' }); const got = [other.name, await There.countDocuments(), await Person.countDocuments()]; await other.close(); return [...got, await failed(There.countDocuments())]; });
await does('useDb', async () => { const other = connection.useDb(`${connection.name}-b`, { useCache: true }), There = other.model('Person', new Schema({ name: String })); return [(await There.find()).map(({ name }) => name), other === connection.useDb(`${connection.name}-b`, { useCache: true })]; });
await does('a model that is made again', async () => { const again = await failed((async () => mongoose.model('Person', new Schema({ name: String })))()); connection.deleteModel('Person'); const Again = mongoose.model('Person', personSchema); mongoose.models.Person; return [again, (await Again.findOne({ name: 'bob' })).name, mongoose.models.Person === Again]; });

// Cursors.
await Person.insertMany(Array.from({ length: 50 }, (_, n) => ({ _id: id(1000 + n), name: 'many', age: n })));
await does('a cursor that is left early', async () => { const got = [], cursor = Person.find({ name: 'many' }).sort('age').cursor({ batchSize: 5 }); for await (const { age } of cursor) if (got.push(age) === 7) break; return [got, cursor.destroyed, cursor.closed ?? null]; });
await does('a cursor that is closed', async () => { const cursor = Person.find({ name: 'many' }).sort('age').lean().cursor({ batchSize: 5 }); const first = await cursor.next(); await cursor.close(); return [first, await failed(cursor.next())]; });
await does('for await over a query', async () => { const got = []; for await (const { age } of Person.find({ name: 'many' }).sort('age').limit(3)) got.push(age); return got; });
await does('an aggregate that is left early', async () => { const got = []; for await (const { age } of Person.aggregate([{ $match: { name: 'many' } }, { $sort: { age: 1 } }]).cursor({ batchSize: 5 })) if (got.push(age) === 6) break; return got; });
await does('watch', async () => {
  const stream = Person.watch([{ $match: { operationType: 'insert' } }]), changed = once(stream, 'change');
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  await Person.create({ _id: id(2000), name: 'watched' });
  const [{ operationType, fullDocument }] = await changed;
  await stream.close();
  return { operationType, fullDocument };
});
await does('maxTimeMS', async () => { const { name, code, codeName } = await failed(Person.find({ $where: 'sleep(50) || true' }).maxTimeMS(20)); return { name, code, codeName }; });
await does('a signal', async () => { const stop = new AbortController(), work = Person.collection.find({ $where: 'sleep(5) || true' }, { signal: stop.signal }).toArray(); setTimeout(() => stop.abort(new Error('enough')), 50); return work; });
seen.keys = [Object.keys(await Person.findOne()), Object.getOwnPropertySymbols(await Person.findOne()).map(String), Object.keys(Person.findOne()), Object.getOwnPropertySymbols(Person.findOne()).map(String)];
await does('closed in the middle', async () => { const work = failed(Person.find({ $where: 'sleep(20) || true' })); await new Promise((resolve) => { setTimeout(resolve, 60); }); await mongoose.disconnect(); const { name, type } = await work; return { name, type, state: connection.readyState }; });
await does('connected again', async () => { const waits = Person.findOne({ name: 'bob' }).lean(); const early = waits.then(({ name }) => name); await mongoose.connect(url); return [await early, connection.readyState]; });
await mongoose.disconnect();
console.log(JSON.stringify(seen));
