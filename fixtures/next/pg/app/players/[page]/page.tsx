import { query } from '@/lib/db';
import type { User } from '@/lib/users';

type Props = { params: Promise<{ page: string }>; searchParams: Promise<{ size?: string }> };

export default async function Players({ params, searchParams }: Props) {
  const page = Number((await params).page);
  const size = Number((await searchParams).size ?? 10);
  const text = 'SELECT id, name, coins FROM users ORDER BY id LIMIT $1 OFFSET $2';
  const { rows } = await query<User>(text, [size, (page - 1) * size]); // READ:players

  return (
    <ul>
      {rows.map((player) => (
        <li key={player.id}>{player.name}: <strong>{player.coins}</strong> coins</li>
      ))}
    </ul>
  );
}
