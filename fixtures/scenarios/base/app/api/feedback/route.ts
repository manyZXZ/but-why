import { pool } from '@/lib/pool';

export async function POST(request: Request) {
  const { author, rating, comment } = await request.json();
  if (!author || !comment) return Response.json({ error: 'Name and comment are required' }, { status: 400 });

  const { rows } = await pool.query(
    'INSERT INTO feedback (author, rating, comment) VALUES ($1, $2, $3) RETURNING id, author, rating, comment', // WRITE:feedback
    [author, Number(rating), comment],
  );
  return Response.json(rows[0], { status: 201 });
}
