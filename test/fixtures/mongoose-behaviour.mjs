// Uses Mongoose in every way apps do and prints all they can see of it. The test compares a run with the tool to one without.
// MONGOOSE: the name of the package. It needs an empty database.
import { AsyncLocalStorage } from 'node:async_hooks';
const { default: mongoose } = await import(process.env.MONGOOSE);

const seen = { unhandled: [], queries: [], hooks: [] };
process.on('unhandledRejection', (error) => seen.unhandled.push(error.message));
const context = new AsyncLocalStorage();
context.run('start', () => {});
const { Schema } = mongoose, id = (n) => new mongoose.Types.ObjectId(String(n).padStart(24, '0'));
mongoose.set('debug', (collection, method) => { seen.queries.push(`${collection}.${method}`); });

const steady = (value) => JSON.parse(JSON.stringify(value, (name, each) => (['$clusterTime', 'operationTime', 'opTime', 'electionId', 'signature', 'connectionGeneration', 'lastUpdateTime'].includes(name) ? 0 : each)) ?? 'null');
const shown = (value) => ({ value: steady(value), type: value?.constructor?.name });
const stackOf = ({ stack }) => stack.replace(/(node_modules[^\n]*:\d+):\d+/g, '$1');
const shownError = (error) => ({ ...steady(error), own: Object.getOwnPropertyNames(error).sort(), type: error.constructor.name, message: error.message, stack: stackOf(error) });
const failed = (promise) => promise.then(() => 'no error', shownError);
const does = async (name, run) => { seen[name] = await run().then(shown, shownError); };

let read = 0;
const guildSchema = new Schema({
  _id: Schema.Types.ObjectId, guildId: { type: String, unique: true, required: true }, count: { type: Number, max: 100, get: (value) => { read++; return value; } },
  settings: { prefix: String, map: { type: Map, of: Number } }, warnings: [{ _id: Schema.Types.ObjectId, text: String, count: Number }], owner: { type: Schema.Types.ObjectId, ref: 'User' },
  even: { type: Number, validate: { validator: async (value) => { await null; return value % 2 === 0; }, message: '{VALUE} is odd' } }, any: Schema.Types.Mixed,
}, { toObject: { transform: () => { read += 1000; return { mine: true }; } }, optimisticConcurrency: true });
guildSchema.virtual('loud').get(function loud() { read += 100; return `${this.guildId}!`; });
guildSchema.methods.shout = function shout() { return this.guildId.toUpperCase(); };
for (const name of ['validate', 'save']) for (const when of ['pre', 'post']) guildSchema[when](name, async function hook() { seen.hooks.push([when, name, this.guildId]); await null; });
guildSchema.pre('save', async function look() { if (this.guildId === 'refused by a hook') throw new Error('not this one'); await User.findOne({ name: 'nobody' }); }); // hook of save
guildSchema.pre('findOne', function hook() { seen.hooks.push(['findOne', this.getFilter()]); });
guildSchema.pre('updateOne', async function hook() { seen.hooks.push(['updateOne', Object.keys(this.getUpdate())]); await User.countDocuments(); }); // hook of updateOne
guildSchema.post('find', (found) => { seen.hooks.push(['find', found.length]); });
const Guild = mongoose.model('Guild', guildSchema), User = mongoose.model('User', new Schema({ _id: Schema.Types.ObjectId, name: String }, { versionKey: false }));

// Mongoose lets an app ask before it is connected.
const early = [Guild.findOne({ guildId: 'early' }).exec(), User.create({ _id: id(1), name: 'early' }), User.collection.insertOne({ _id: id(2), name: 'by hand' }), Guild.find().cursor().next()].map((each) => each.then(shown, shownError)); // early
await new Promise((resolve) => { setTimeout(resolve, 20); });
await mongoose.connect(process.env.DATABASE_URL);
seen.early = await Promise.all(early);
await Guild.init();

const make = (n, more) => ({ _id: id(n), guildId: `g${n}`, count: n, ...more });
await does('create', () => Guild.create(make(10, { warnings: [{ _id: id(100), text: 'a', count: 1 }], owner: id(1), settings: { map: { a: 1 } } })));
await does('create several', () => Guild.create([make(11), make(12)], { ordered: true }));
await does('create of what is there', () => Guild.create(make(10)));
await does('create without what it needs', () => Guild.create({ _id: id(13) }));
await does('create several, one of them wrong', () => Guild.create([make(14), { _id: id(15), guildId: 'x', count: 'many' }]));
await does('insertMany', () => Guild.insertMany([make(20), make(21)]));
await does('insertMany with a wrong one', () => Guild.insertMany([make(22), make(23, { count: 1000 })]));
await does('insertMany that goes on', () => Guild.insertMany([make(24), make(25, { count: 1000 }), make(20)], { ordered: false }));
await does('insertMany, lean', () => Guild.insertMany([make(26)], { lean: true, rawResult: true }));
await does('save', async () => { const guild = await Guild.findOne({ guildId: 'g10' }); guild.warnings[0].count = 5; guild.settings.prefix = '?'; guild.settings.map.set('b', 2); const saved = await guild.save(); return [saved === guild, guild.isModified(), guild.get('warnings.0.count'), guild.shout()]; });
await does('save of nothing new', async () => { const guild = await Guild.findOne({ guildId: 'g10' }); return (await guild.save()) === guild; });
await does('save that is refused', async () => { const guild = await Guild.findOne({ guildId: 'g10' }); [guild.count, guild.even] = [1000, 3]; const error = await failed(guild.save()); return [error, guild.modifiedPaths(), Object.keys(guild.errors)]; });
await does('save that a hook refuses', () => new Guild({ _id: id(16), guildId: 'refused by a hook' }).save());
await does('two saves at once', async () => { const guild = await Guild.findOne({ guildId: 'g11' }); guild.count = 1; return Promise.all([failed(guild.save()), failed(guild.save())]); });
await does('save of an old version', async () => { const [a, b] = [await Guild.findOne({ guildId: 'g11' }), await Guild.findOne({ guildId: 'g11' })]; [a.count, b.count] = [2, 3]; await a.save(); return failed(b.save()); });
await does('save of what is gone', async () => { const user = await User.create({ _id: id(3), name: 'gone' }); await User.deleteOne({ _id: id(3) }); user.name = 'back'; return failed(user.save()); });
await does('a document that deletes itself', async () => { const user = await User.create({ _id: id(4), name: 'four' }); return user.deleteOne(); });
await does('find', () => Guild.find({ count: { $gt: 5 } }).sort('guildId').select('guildId count').limit(3));
await does('find, lean', () => Guild.find().sort({ guildId: 1 }).lean().then((all) => all.map(({ guildId }) => guildId)));
await does('findById', () => Guild.findById(id(10)));
await does('populate', async () => { const guild = await Guild.findOne({ guildId: 'g10' }).populate('owner'); return [guild.owner.name, (await Guild.findOne({ guildId: 'g10' }).then((other) => other.populate('owner'))).owner.name, (await Guild.populate([{ owner: id(2) }], 'owner'))[0].owner.name]; });
await does('updateOne', () => Guild.updateOne({ guildId: 'g10' }, { count: 7 }));
await does('updateOne that is refused', () => Guild.updateOne({ guildId: 'g10' }, { count: 1000 }, { runValidators: true }));
await does('updateOne of another type', () => Guild.updateOne({ guildId: 'g10' }, { count: 'many' }));
await does('updateMany', () => Guild.updateMany({ count: { $lt: 5 } }, { $inc: { count: 1 } }));
await does('findOneAndUpdate', () => Guild.findOneAndUpdate({ guildId: 'g30' }, { $set: { count: 3 }, $setOnInsert: { _id: id(30) } }, { upsert: true, returnDocument: 'after' }));
await does('findOneAndDelete', () => Guild.findOneAndDelete({ guildId: 'g30' }));
await does('replaceOne', () => User.replaceOne({ _id: id(2) }, { name: 'other' }));
await does('bulkWrite', async () => { const { result, insertedCount, modifiedCount } = await Guild.bulkWrite([{ updateOne: { filter: { guildId: 'g10' }, update: { count: 9 } } }, { insertOne: { document: make(40) } }]); return { insertedCount, modifiedCount, ok: result?.ok }; });
await does('bulkWrite that is refused', () => Guild.bulkWrite([{ insertOne: { document: make(41, { count: 1000 }) } }]));
await does('bulkWrite that goes on', async () => { const { insertedCount, mongoose: more } = await Guild.bulkWrite([{ insertOne: { document: make(42, { count: 1000 }) } }, { insertOne: { document: make(43) } }], { ordered: false }); return { insertedCount, wrong: more?.validationErrors.map(shownError) }; });
await does('bulkSave', async () => { const guilds = await Guild.find({ guildId: { $in: ['g20', 'g21'] } }); for (const guild of guilds) guild.count = 50; return (await Guild.bulkSave(guilds)).modifiedCount; });
await does('exists', async () => [await Guild.exists({ guildId: 'g10' }), await Guild.exists({ guildId: 'no' }), await Guild.countDocuments(), await Guild.estimatedDocumentCount(), await Guild.distinct('count')]);
await does('aggregate', () => Guild.aggregate([{ $match: { guildId: 'g10' } }]).project({ guildId: 1 }));
await does('a wrong aggregate', () => Guild.aggregate([{ $nope: 1 }]));
await does('an empty aggregate', () => Guild.aggregate());
await does('a cursor', async () => { const got = []; for await (const { guildId } of Guild.find().sort('guildId').cursor({ batchSize: 2 })) got.push(guildId); return got; });
await does('a cursor of an aggregate', async () => { const got = []; for await (const { guildId } of Guild.aggregate([{ $sort: { guildId: 1 } }]).cursor()) got.push(guildId); return got; });
await does('eachAsync', async () => { const got = []; await Guild.find().sort('guildId').cursor().eachAsync(({ guildId }) => { got.push(guildId); }, { parallel: 2 }); return got.sort(); });
await does('a query twice', async () => { const query = User.findOne(); await query; return failed(query.exec()).then(({ originalStack, ...error }) => error); });
await does('a wrong query', () => User.findOne({ $nope: 1 }));
await does('a wrong id', () => User.findById('nope'));
await does('orFail', () => User.findOne({ name: 'nobody' }).orFail());
await does('a transaction', () => mongoose.connection.transaction(async (session) => { await User.create([{ _id: id(60), name: 'sixty' }], { session }); await Guild.updateOne({ guildId: 'g10' }, { count: 60 }, { session }); return session.inTransaction(); }));
await does('a transaction taken back', async () => [await failed(mongoose.connection.transaction(async (session) => { const guild = await Guild.findOne({ guildId: 'g10' }).session(session); guild.count = 61; await guild.save(); throw new Error('no'); })), (await Guild.findOne({ guildId: 'g10' })).count]);
await does('the native collection', async () => [await User.collection.findOne({ _id: id(1) }), await mongoose.connection.db.collection('users').countDocuments(), await User.collection.find().toArray().then(({ length }) => length)]);
await does('validate', () => new Guild({ _id: id(70) }).validate());
seen['validateSync'] = shownError(new Guild({ _id: id(71) }).validateSync());
await does('the context of the app', () => context.run('mine', async () => [context.getStore(), (await User.findOne({ _id: id(1) }), context.getStore()), (await new User({ _id: id(72) }).save(), context.getStore())]));
void Guild.create(make(10)).then(() => {}); // create without catch
void Guild.findOne({ $nope: 1 }).then(() => {}); // findOne without catch
void new Guild({ _id: id(80) }).save(); // save without catch
seen.functions = [Guild.create, Guild.insertMany, Guild.bulkWrite, Guild.prototype.save, Guild.prototype.$save, mongoose.Query, mongoose.Aggregate, mongoose.Query.prototype.exec].map(({ name, length }) => [name, length]);
seen.read = read;
await new Promise((resolve) => { setTimeout(resolve, 100); });
await mongoose.disconnect();
console.log(JSON.stringify(seen));
