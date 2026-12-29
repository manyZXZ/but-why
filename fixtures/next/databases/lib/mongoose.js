import mongoose from 'mongoose';

const db = globalThis.db ??= mongoose.createConnection(process.env.DATABASE_URL);
const User = db.models.User ?? db.model('User', new mongoose.Schema({ _id: String, name: String, coins: Number }));
const Product = db.models.Product ?? db.model('Product', new mongoose.Schema({ _id: Number, name: String, price: Number, stock: Number }));

function me() {
  return User.findById('u1').lean(); // READ:me
}

async function buy() {
  const user = await User.findById('u1').lean(); // READ:buy
  console.log('Buy has read');
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const coins = user.coins - 30;
  await User.updateOne({ _id: 'u1' }, { coins }); // WRITE:buy
  return { coins };
}

async function daily() {
  const { coins } = await User.findByIdAndUpdate('u1', { $inc: { coins: 100 } }, { returnDocument: 'after' }).lean(); // WRITE:daily
  return { coins };
}

async function products() {
  const rows = await Product.find().sort({ _id: 1 }).lean(); // READ:products
  return rows.map(({ _id, ...row }) => ({ id: _id, ...row }));
}

async function take(id) {
  const { stock } = await Product.findByIdAndUpdate(id, { $inc: { stock: -1 } }, { returnDocument: 'after' }).lean(); // WRITE:take
  return { id, stock };
}

async function failing(id) {
  const session = await db.startSession();
  try {
    session.startTransaction();
    await Product.updateOne({ _id: id }, { $inc: { stock: -1 } }, { session }); // WRITE:failing
    await session.abortTransaction();
  } finally {
    await session.endSession();
  }
  return { ok: true };
}

export default { me, buy, daily, products, take, failing };
