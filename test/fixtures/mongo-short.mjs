// A script that changes one document, reads it and ends by itself. It prints when it had nothing more to do.
const { MongoClient } = await import(process.env.MONGODB);
const client = new MongoClient(process.env.DATABASE_URL), users = client.db().collection('users');
await users.updateOne({ name: 'a' }, { $inc: { coins: 1 } });
const { coins } = await users.findOne({ name: 'a' });
await client.close();
console.log(JSON.stringify({ coins, end: Date.now() }));
