import { prisma } from '@/lib/db';

type Props = { params: Promise<{ page: string }>; searchParams: Promise<{ size?: string }> };

export default async function Players({ params, searchParams }: Props) {
  const page = Number((await params).page);
  const size = Number((await searchParams).size ?? 10);
  const players = await prisma.user.findMany({ orderBy: { id: 'asc' }, skip: (page - 1) * size, take: size }); // READ:players

  return (
    <ul>
      {players.map((player) => (
        <li key={player.id}>{player.name}: <strong>{player.coins}</strong> coins</li>
      ))}
    </ul>
  );
}
