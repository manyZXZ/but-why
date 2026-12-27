import { pool } from '@/lib/pool';

// Stands for the confirmation email.
const sendConfirmation = () => new Promise((resolve) => setTimeout(resolve, 1500));

export async function POST() {
  const { rows } = await pool.query('SELECT seats_left FROM shows WHERE id = $1', ['quiz']);
  const seatsLeft: number = rows[0].seats_left;
  if (seatsLeft < 2) return Response.json({ error: 'Sold out' }, { status: 400 });

  await sendConfirmation();

  await pool.query('UPDATE shows SET seats_left = $1 WHERE id = $2', [seatsLeft - 2, 'quiz']); // WRITE:book
  return Response.json({ ok: true });
}
