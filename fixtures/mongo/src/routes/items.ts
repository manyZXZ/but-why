import type { FastifyInstance } from 'fastify';
import { Item } from '@/models/item';

export async function itemRoutes(app: FastifyInstance): Promise<void> {
  app.get('/items', async () => Item.find().sort({ name: 1 }).lean()); // READ:items

  app.get('/items/worth', async () => {
    const [worth] = await Item.aggregate([{ $group: { _id: null, total: { $sum: { $multiply: ['$price', '$stock'] } } } }]); // READ:worth
    return worth;
  });

  // The page does not load again after this one: its bug is in Shop.tsx.
  app.post<{ Body: { item: string } }>('/items/restock', async ({ body }) => {
    await Item.findByIdAndUpdate(body.item, { $inc: { stock: 7 } }); // WRITE:restock
    return { ok: true };
  });
}
