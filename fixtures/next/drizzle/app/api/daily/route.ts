import { eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { users } from '@/lib/schema';

export async function POST(request: Request) {
  const id = new URL(request.url).searchParams.get('id') ?? 'u1';
  const [user] = await db
    .update(users)
    .set({ coins: sql`${users.coins} + 100` }) // WRITE:daily
    .where(eq(users.id, id))
    .returning({ coins: users.coins });
  if (!user) return Response.json({ error: 'Not found' }, { status: 404 });
  return Response.json(user);
}
