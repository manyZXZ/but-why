import { useCallback, useEffect, useState } from 'react';

type User = { id: string; name: string; coins: number };

export function App() {
  const [user, setUser] = useState<User | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const response = await fetch('/api/me');
    setUser(await response.json());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function post(url: string) {
    setError('');
    const response = await fetch(url, { method: 'POST' });
    if (!response.ok) setError('Something went wrong.');
    await load();
  }

  if (!user) return <p>Loading…</p>;

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', margin: '2rem' }}>
      <h1>{user.name}</h1>
      <p>Coins <strong data-testid="coins">{user.coins}</strong></p>
      <button onClick={() => post('/api/buy')}>Buy</button>{' '}
      <button onClick={() => post('/api/daily')}>Daily reward</button>
      {error && <p role="alert">{error}</p>}
    </main>
  );
}
