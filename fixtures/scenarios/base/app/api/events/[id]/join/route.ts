import { eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { events } from '@/lib/schema';

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [event] = await db
    .update(events)
    .set({ going: sql`${events.going} + 1` }) // WRITE:join
    .where(eq(events.id, Number(id)))
    .returning({ going: events.going });
  if (!event) return Response.json({ error: 'No such event' }, { status: 404 });
  return Response.json(event);
}
