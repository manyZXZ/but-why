import mongoose from 'mongoose';
import { User } from '@/models/user';

/** Run by hand or once a night, as a command of its own: `npm run bonus u1`. */
async function bonus(userId: string): Promise<void> {
  await mongoose.connect(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017/panel');
  const user = await User.findOneAndUpdate({ userId }, { $inc: { coins: 10 } }, { returnDocument: 'after' }); // WRITE:bonus
  console.log(`${user!.name} has ${user!.coins} coins`);
  await mongoose.disconnect();
}

void bonus(process.argv[2] ?? 'u1');
