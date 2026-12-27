import { asc } from 'drizzle-orm';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { db } from '@/lib/db';

const items = pgTable('items', { id: integer().primaryKey(), name: text().notNull(), price: integer().notNull() });

export async function GET() {
  return Response.json(await db.select().from(items).orderBy(asc(items.id)));
}
