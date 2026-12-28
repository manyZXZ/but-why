import type { FastifyInstance } from 'fastify';
import { MongoClient } from 'mongodb';

interface Poll { _id: number; question: string; votes: number; state: string }

/** The polls are older than the rest and use the driver by itself. */
const client = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017/panel');
const polls = client.db().collection<Poll>('polls');
type OfPoll = { Querystring: { poll: string } };

export async function pollRoutes(app: FastifyInstance): Promise<void> {
  await polls.updateOne({ _id: 7 }, { $setOnInsert: { question: 'Which game next?', votes: 31, state: 'open' } }, { upsert: true }); // WRITE:seed-polls
  app.addHook('onClose', () => client.close());

  app.get<OfPoll>('/poll', async ({ query }) => polls.findOne({ _id: Number(query.poll) })); // READ:poll

  app.post<OfPoll>('/poll/vote', async ({ query }) => {
    await polls.findOneAndUpdate({ _id: Number(query.poll) }, { $inc: { votes: 1 } }, { returnDocument: 'after' }); // WRITE:vote
    return { ok: true };
  });

  // The bug: the id in the address is a text, the one in the database a number.
  app.post<OfPoll>('/poll/close', async ({ query }) => {
    await polls.updateOne({ _id: query.poll as never }, { $set: { state: 'closed' } }); // WRITE:close
    return { ok: true };
  });
}
