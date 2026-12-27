import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { users } from '@/lib/schema';

export async function GET(request: Request) {
  const id = new URL(request.url).searchParams.get('id') ?? 'u1';
  const [user] = await db.select().from(users).where(eq(users.id, id)); // READ:me
  if (!user) return Response.json({ error: 'Not found' }, { status: 404 });
  return Response.json(user);
}
