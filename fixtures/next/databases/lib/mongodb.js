import { MongoClient } from 'mongodb';

const client = globalThis.client ??= new MongoClient(process.env.DATABASE_URL);
const users = client.db().collection('users'), items = client.db().collection('products');

async function me() {
  return users.findOne({ _id: 'u1' }); // READ:me
}

async function buy() {
  const user = await users.findOne({ _id: 'u1' }); // READ:buy
  console.log('Buy has read');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const coins = user.coins - 30;
  await users.updateOne({ _id: 'u1' }, { $set: { coins } }); // WRITE:buy
  return { coins };
}

async function daily() {
  const { coins } = await users.findOneAndUpdate({ _id: 'u1' }, { $inc: { coins: 100 } }, { returnDocument: 'after' }); // WRITE:daily
  return { coins };
}

async function products() {
  const rows = await items.find().sort({ _id: 1 }).toArray(); // READ:products
  return rows.map(({ _id, ...row }) => ({ id: _id, ...row }));
}

async function take(id) {
  const { stock } = await items.findOneAndUpdate({ _id: id }, { $inc: { stock: -1 } }, { returnDocument: 'after' }); // WRITE:take
  return { id, stock };
}

async function failing(id) {
  const session = client.startSession();
  try {
    session.startTransaction();
    await items.updateOne({ _id: id }, { $inc: { stock: -1 } }, { session }); // WRITE:failing
    await session.abortTransaction();
  } finally {
    await session.endSession();
  }
  return { ok: true };
}

export default { me, buy, daily, products, take, failing };
