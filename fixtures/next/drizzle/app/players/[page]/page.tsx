import { asc } from 'drizzle-orm';
import { db } from '@/lib/db';
import { users } from '@/lib/schema';

type Props = { params: Promise<{ page: string }>; searchParams: Promise<{ size?: string }> };

export default async function Players({ params, searchParams }: Props) {
  const page = Number((await params).page);
  const size = Number((await searchParams).size ?? 10);
  const players = await db
    .select()
    .from(users) // READ:players
    .orderBy(asc(users.id))
    .limit(size)
    .offset((page - 1) * size);

  return (
    <ul>
      {players.map((player) => (
        <li key={player.id}>{player.name}: <strong>{player.coins}</strong> coins</li>
      ))}
    </ul>
  );
}
