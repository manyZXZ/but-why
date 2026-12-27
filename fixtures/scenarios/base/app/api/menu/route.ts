import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { menuItems } from '@/lib/schema';

export async function POST(request: Request) {
  const form = await request.formData();
  const priceCents = Math.round(Number(form.get('price')) * 100);
  if (!Number.isFinite(priceCents) || priceCents <= 0) return new Response('Invalid price', { status: 400 });

  await db.update(menuItems).set({ priceCents }).where(eq(menuItems.id, Number(form.get('id')))); // WRITE:price
  return new Response(null, { status: 303, headers: { location: '/menu?saved=1' } });
}
