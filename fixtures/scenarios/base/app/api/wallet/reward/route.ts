import { eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { wallets } from '@/lib/schema';

export async function POST() {
  await db
    .update(wallets)
    .set({ coins: sql`${wallets.coins} + 100` }) // WRITE:wallet-reward
    .where(eq(wallets.id, 'm1'));
  return Response.json({ ok: true });
}
