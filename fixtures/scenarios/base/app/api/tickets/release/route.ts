import { pool } from '@/lib/pool';

export async function POST() {
  await pool.query('UPDATE shows SET seats_left = seats_left + 1 WHERE id = $1', ['quiz']); // WRITE:release
  return Response.json({ ok: true });
}
