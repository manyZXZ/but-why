import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { wallets } from '@/lib/schema';

const PRICE = 30;

// Stands for the receipt service, which takes a moment.
const sendReceipt = () => new Promise((resolve) => setTimeout(resolve, 1500));

export async function POST() {
  const [wallet] = await db.select().from(wallets).where(eq(wallets.id, 'm1'));
  if (!wallet || wallet.coins < PRICE) return Response.json({ error: 'Not enough coins' }, { status: 400 });

  await sendReceipt();

  await db.update(wallets).set({ coins: wallet.coins - PRICE }).where(eq(wallets.id, 'm1')); // WRITE:wallet-buy
  return Response.json({ ok: true });
}
