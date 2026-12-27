import { eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { cartItems } from '@/lib/schema';

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  await db
    .update(cartItems)
    .set({ quantity: sql`${cartItems.quantity} + 1` }) // WRITE:quantity
    .where(eq(cartItems.id, Number(id)));
  return Response.json({ ok: true });
}
