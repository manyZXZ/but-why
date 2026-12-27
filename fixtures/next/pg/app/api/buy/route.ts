import { query } from '@/lib/db';
import { one, type User } from '@/lib/users';

const PRICE = 30;

export async function POST(request: Request) {
  const params = new URL(request.url).searchParams;
  const id = params.get('id') ?? 'u1';
  const user = await one<User>('SELECT id, name, coins FROM users WHERE id = $1', [id]); // READ:buy
  if (!user || user.coins < PRICE) return Response.json({ error: 'Not enough coins' }, { status: 400 });

  // Stands for the call to the payment provider.
  await new Promise((resolve) => setTimeout(resolve, Number(params.get('wait') ?? 0)));

  const coins = user.coins - PRICE;
  await query('UPDATE users SET coins = $1 WHERE id = $2', [coins, id]); // WRITE:buy
  return Response.json({ coins });
}
