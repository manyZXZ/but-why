import { asc } from 'drizzle-orm';
import { db } from '@/lib/db';
import { events } from '@/lib/schema';
import { JoinButton } from './join-button';

export const dynamic = 'force-dynamic';

export default async function Events() {
  const rows = await db.select().from(events).orderBy(asc(events.id)); // READ:events

  return (
    <main>
      <h1>Events</h1>
      <ul>
        {rows.map((event) => (
          <li key={event.id}>
            {event.title}: <strong data-testid={`going-${event.id}`}>{event.going}</strong> going{' '}
            <JoinButton eventId={event.id} />
          </li>
        ))}
      </ul>
    </main>
  );
}
