import { setTimeout as wait } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import mongoose from 'mongoose';
import { User } from '@/models/user';

const PRICE = 30, GIFT = 20;
type OfUser<Body = undefined> = { Querystring: { user: string }; Body: Body };

export async function userRoutes(app: FastifyInstance): Promise<void> {
  app.get<OfUser>('/user', async ({ query }) => {
    const user = await User.findOne({ userId: query.user }); // READ:user
    return user;
  });

  // The bug: a reward that comes while the shop is asked is lost.
  app.post<OfUser>('/user/buy', async ({ query }, reply) => {
    const user = await User.findOne({ userId: query.user }); // READ:buy
    if (!user || user.coins < PRICE) return reply.code(400).send({ error: 'Not enough coins' });
    await askShop();
    user.coins -= PRICE;
    await user.save(); // WRITE:buy
    return { coins: user.coins };
  });

  app.post<OfUser>('/user/daily', async ({ query }) => {
    const user = await User.findOneAndUpdate({ userId: query.user }, { $inc: { coins: 100 } }, { returnDocument: 'after' }); // WRITE:daily
    return { coins: user!.coins };
  });

  app.post<OfUser>('/user/tip', async ({ query }) => {
    await User.updateOne({ userId: query.user }, { $inc: { coins: 5 } }); // WRITE:tip
    return { ok: true };
  });

  // The bug: nobody has the id of the friend, the gift is taken back, and the answer is still "ok".
  app.post<OfUser<{ to: string }>>('/user/gift', async ({ query, body }) => {
    const session = await mongoose.startSession();
    try {
      session.startTransaction();
      await User.updateOne({ userId: query.user }, { $inc: { coins: -GIFT } }, { session }); // WRITE:gift
      const friend = await User.findOne({ userId: body.to }).session(session);
      if (!friend) {
        await session.abortTransaction(); // ABORT:gift
        return { ok: true };
      }
      friend.coins += GIFT;
      await friend.save();
      await session.commitTransaction();
      return { ok: true };
    } finally {
      await session.endSession();
    }
  });

  // The page does not load again after this one: its bug is in User.svelte.
  app.post<OfUser>('/user/level', async ({ query }) => {
    await User.updateOne({ userId: query.user }, { $inc: { level: 1 } }); // WRITE:level
    return { ok: true };
  });

  app.post<OfUser<{ title: string }>>('/user/title', async ({ query, body }) => {
    const { modifiedCount } = await User.updateOne({ userId: query.user }, { $set: { title: body.title } }); // WRITE:title
    return { changed: modifiedCount };
  });
}

const askShop = (): Promise<void> => wait(1500);
