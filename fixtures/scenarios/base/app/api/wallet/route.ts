import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { wallets } from '@/lib/schema';

export async function GET() {
  const [wallet] = await db.select().from(wallets).where(eq(wallets.id, 'm1')); // READ:wallet
  return Response.json(wallet);
}
