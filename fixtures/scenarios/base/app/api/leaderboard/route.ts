import { asc } from 'drizzle-orm';
import { db } from '@/lib/db';
import { scores } from '@/lib/schema';

export async function GET() {
  const rows = await db.select().from(scores).orderBy(asc(scores.name)); // READ:scores
  return Response.json(rows);
}
