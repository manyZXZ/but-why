import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { users } from '@/lib/schema';

export const dynamic = 'force-dynamic';

export default async function Balance() {
  const [user] = await db
    .select()
    .from(users) // READ:me
    .where(eq(users.id, 'u1'));
  if (!user) return <p>No such player.</p>;

  return (
    <main>
      <h1>{user.name}</h1>
      <p>Coins <strong data-testid="coins">{user.coins}</strong></p>
    </main>
  );
}
