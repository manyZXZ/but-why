import { one, type User } from '@/lib/users';

export async function POST(request: Request) {
  const id = new URL(request.url).searchParams.get('id') ?? 'u1';
  const user = await one<Pick<User, 'coins'>>('UPDATE users SET coins = coins + 100 WHERE id = $1 RETURNING coins', [id]); // WRITE:daily
  if (!user) return Response.json({ error: 'Not found' }, { status: 404 });
  return Response.json(user);
}
