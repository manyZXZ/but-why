import { one, type User } from '@/lib/users';

export const dynamic = 'force-dynamic';

export default async function Balance() {
  const user = await one<User>('SELECT id, name, coins FROM users WHERE id = $1', ['u1']); // READ:me
  if (!user) return <p>No such player.</p>;

  return (
    <main>
      <h1>{user.name}</h1>
      <p>Coins <strong data-testid="coins">{user.coins}</strong></p>
    </main>
  );
}
