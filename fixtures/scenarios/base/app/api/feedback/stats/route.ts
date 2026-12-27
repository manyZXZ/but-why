import { pool } from '@/lib/pool';

export async function GET() {
  // feedback_summary is a view that the nightly report job creates.
  const { rows } = await pool.query('SELECT responses, average_rating FROM feedback_summary');
  return Response.json(rows[0]);
}
