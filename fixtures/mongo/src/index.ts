import Fastify from 'fastify';
import mongoose from 'mongoose';
import { arrives, settled } from '@/bot/gateway';
import '@/bot/events';
import { guildRoutes } from '@/routes/guild';
import { itemRoutes } from '@/routes/items';
import { pollRoutes } from '@/routes/polls';
import { userRoutes } from '@/routes/user';
import { seed } from '@/seed';

async function start(): Promise<void> {
  await mongoose.connect(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017/panel');
  await seed();
  const app = Fastify();
  for (const routes of [guildRoutes, userRoutes, itemRoutes, pollRoutes]) app.register(routes, { prefix: '/api' });
  app.post<{ Body: { name: string; payload: unknown } }>('/gateway', async ({ body }) => { arrives(body.name, body.payload); return { ok: true }; });
  app.get('/gateway/settled', async () => { await settled(); return { ok: true }; });
  await app.listen({ port: Number(process.env.PORT ?? 3001), host: '127.0.0.1' });
  console.log('API is ready');
}

start().catch((error) => {
  console.error(error);
  process.exit(1);
});
