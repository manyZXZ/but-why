import { asc } from 'drizzle-orm';
import { db } from '@/lib/db';
import { cartItems } from '@/lib/schema';

export async function GET() {
  const items = await db.select().from(cartItems).orderBy(asc(cartItems.id)); // READ:cart
  const totalCents = items.reduce((sum, item) => sum + item.priceCents * item.quantity, 0);
  return Response.json({ items, totalCents });
}
