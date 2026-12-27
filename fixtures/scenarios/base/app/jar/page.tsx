'use client';

import { useCallback, useEffect, useState } from 'react';

type Jar = { id: string; label: string; coins: number };

export default function TipJar() {
  const [jar, setJar] = useState<Jar | null>(null);

  const load = useCallback(async () => {
    const response = await fetch('/api/jar');
    setJar(await response.json());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function tipTwice() {
    await Promise.all([fetch('/api/jar', { method: 'POST' }), fetch('/api/jar', { method: 'POST' })]);
    await load();
  }

  if (!jar) return <p>Loading…</p>;

  return (
    <main>
      <h1>{jar.label}</h1>
      <p>Coins <strong data-testid="coins">{jar.coins}</strong></p>
      <button onClick={tipTwice}>Tip for both of us</button>
    </main>
  );
}
