import { asc } from 'drizzle-orm';
import { db } from '@/lib/db';
import { bookings } from '@/lib/schema';

export async function GET() {
  const rows = await db
    .select({ id: bookings.id, guest: bookings.guest, day: bookings.day, seats: bookings.seats })
    .from(bookings) // READ:bookings
    .orderBy(asc(bookings.day), asc(bookings.id));
  return Response.json(rows);
}

export async function POST(request: Request) {
  const body = await request.json();
  if (!body.guest || !body.day) return Response.json({ error: 'Name and day are required' }, { status: 400 });

  const [booking] = await db
    .insert(bookings)
    .values({ guest: body.guest, day: body.day, seats: Number(body.seats), phone: body.phone }) // WRITE:booking
    .returning();
  return Response.json(booking, { status: 201 });
}
