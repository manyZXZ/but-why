'use client';

import { useCallback, useEffect, useState } from 'react';

type User = { id: string; name: string; coins: number };
type Item = { id: number; name: string; price: number };

const icons = ['🎩', '🧪', '🗺️'];

export default function Shop() {
  const [user, setUser] = useState<User | null>(null);
  const [items, setItems] = useState<Item[]>([]);

  const load = useCallback(async () => {
    const response = await fetch('/api/me');
    setUser(await response.json());
  }, []);

  useEffect(() => {
    void load();
    void fetch('/api/items').then(async (response) => setItems(await response.json()));
  }, [load]);

  async function post(url: string) {
    await fetch(url, { method: 'POST' });
    await load();
  }

  if (!user) return <p>Loading…</p>;

  return (
    <>
      <header><span>Little Quest Shop</span><span>Open all day</span></header>
      <main>
        <section className="panel">
          <h1>{user.name}</h1>
          <p className="coins">Coins <strong data-testid="coins">{user.coins}</strong></p>
          <button onClick={() => post('/api/buy')}>Buy</button>
          <button className="second" onClick={() => post('/api/daily')}>Daily reward</button>
        </section>
        <section>
          <h2>In the shop</h2>
          <ul>
            {items.map((item) => (
              <li key={item.id}><i>{icons[item.id - 1]}</i><b>{item.name}</b><span className="price">{item.price} coins</span></li>
            ))}
          </ul>
        </section>
      </main>
    </>
  );
}
