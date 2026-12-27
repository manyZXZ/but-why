import { pool } from '@/lib/pool';

const COFFEE_CENTS = 320;

export async function GET() {
  const { rows } = await pool.query('SELECT id, table_name, cups, total_cents FROM tabs WHERE id = $1', ['t4']); // READ:tab
  return Response.json(rows[0]);
}

export async function POST() {
  const { rows } = await pool.query('UPDATE tabs SET cups = cups + 1, total_cents = total_cents + $1 WHERE id = $2 RETURNING cups', [COFFEE_CENTS, 't4']); // WRITE:tab
  return Response.json(rows[0]);
}
