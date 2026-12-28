// A server with one path for each way to work with Mongoose. "// <name>" marks the line of a call. MONGOOSE: the name of the package.
import http from 'node:http';
const { default: mongoose } = await import(process.env.MONGOOSE);
const { Schema } = mongoose;

const Log = mongoose.model('Log', new Schema({ of: String, what: String }));
const guildSchema = new Schema({ guildId: { type: String, unique: true }, coins: { type: Number, max: 100 }, owner: { type: Schema.Types.ObjectId, ref: 'User' }, warnings: [{ text: String, count: Number }] });
guildSchema.pre('save', async function hook() { await Log.create({ of: this.guildId, what: 'save' }); }); // hook
const Guild = mongoose.model('Guild', guildSchema), User = mongoose.model('User', new Schema({ name: String }));

// The app listens before it is connected, and what is asked until then waits.
const connected = new Promise((resolve) => { setTimeout(resolve, 1_000); }).then(() => mongoose.connect(process.env.DATABASE_URL, { maxPoolSize: 2 }));
const findGuild = (guildId) => Guild.findOne({ guildId }); // made in a function

const routes = {
  '/early': (id) => Guild.findOne({ guildId: id }).lean(), // early
  '/save': async (id) => {
    const guild = new Guild({ guildId: id, coins: 1, warnings: [{ text: id, count: 0 }] });
    await guild.save(); // save
    guild.warnings[0].count = 5;
    guild.coins = 2;
    return (await guild.save()).coins; // save again
  },
  '/create': async (id) => {
    const owner = await User.create({ name: id }); // create
    await Guild.create([{ guildId: `${id}a`, owner }, { guildId: `${id}b`, owner }], { ordered: true }); // create two
    const { owner: { name } } = await findGuild(`${id}a`).populate('owner');
    return name;
  },
  '/chain': async (id) => {
    await Guild.updateOne({ guildId: id }, { coins: 3 }, { upsert: true }); // upsert
    const query = Guild.find({ guildId: id }); // query
    const [guild] = await query.sort('coins').lean();
    await Guild.findOneAndUpdate({ guildId: id }, { $inc: { coins: 1 } }); // findOneAndUpdate
    await Guild.bulkWrite([{ updateOne: { filter: { guildId: id }, update: { $inc: { coins: 1 } } } }, { deleteOne: { filter: { guildId: id } } }]); // bulkWrite
    return guild.coins;
  },
  '/refused': async (id) => {
    const guild = await Guild.create({ guildId: id }), said = []; // ok
    guild.coins = 101;
    await guild.save().catch(({ name }) => { said.push(name); }); // refused save
    await Guild.create({ guildId: `${id}2`, coins: 'many' }).catch(({ name }) => { said.push(name); }); // refused create
    await Guild.updateOne({ guildId: id }, { coins: 102 }, { runValidators: true }).catch(({ name }) => { said.push(name); }); // refused update
    await Guild.init();                                      // Mongoose makes its unique index while the first requests already run
    await Guild.create({ guildId: id }).catch(({ code }) => { said.push(code); }); // the same key
    return said;
  },
};

http.createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://a');
  try {
    response.end(JSON.stringify(await routes[pathname](searchParams.get('id'))));
  } catch (error) {
    response.writeHead(500).end(error.stack);
  }
}).listen(process.env.PORT, '127.0.0.1');
await connected;
