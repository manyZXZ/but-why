import { pool } from '@/lib/pool';

export async function GET() {
  const { rows } = await pool.query('SELECT id, label, coins FROM jars WHERE id = $1', ['tips']); // READ:jar
  return Response.json(rows[0]);
}

export async function POST() {
  await pool.query('UPDATE jars SET coins = coins + 100 WHERE id = $1', ['tips']); // WRITE:tip
  return Response.json({ ok: true });
}
