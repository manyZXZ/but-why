import { prisma } from '@/lib/db';

export const dynamic = 'force-dynamic';

export default async function Balance() {
  const user = await prisma.user.findUnique({ where: { id: 'u1' } }); // READ:me
  if (!user) return <p>No such player.</p>;

  return (
    <main>
      <h1>{user.name}</h1>
      <p>Coins <strong data-testid="coins">{user.coins}</strong></p>
    </main>
  );
}
