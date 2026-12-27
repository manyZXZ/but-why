import { one, type User } from '@/lib/users';

export async function GET(request: Request) {
  const id = new URL(request.url).searchParams.get('id') ?? 'u1';
  const user = await one<User>('SELECT id, name, coins FROM users WHERE id = $1', [id]); // READ:me
  if (!user) return Response.json({ error: 'Not found' }, { status: 404 });
  return Response.json(user);
}
