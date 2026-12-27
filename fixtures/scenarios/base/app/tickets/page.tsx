import { pool } from '@/lib/pool';
import { TicketButtons } from './ticket-buttons';

export const dynamic = 'force-dynamic';

export default async function Tickets() {
  const { rows } = await pool.query('SELECT id, title, seats_left FROM shows WHERE id = $1', ['quiz']); // READ:show
  const show = rows[0];

  return (
    <main>
      <h1>{show.title}</h1>
      <p>Seats left: <strong data-testid="seats">{show.seats_left}</strong></p>
      <TicketButtons />
    </main>
  );
}
