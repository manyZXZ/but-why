'use client';

import { useEffect, useState } from 'react';

type Card = { id: string; holder: string; stamps: number };

export default function Stamps() {
  const [card, setCard] = useState<Card | null>(null);

  useEffect(() => {
    fetch('/api/stamps').then((response) => response.json()).then(setCard);
  }, []);

  async function post(path: string) {
    const response = await fetch(path, { method: 'POST' });
    if (response.ok) setCard(await response.json());
  }

  if (!card) return <p>Loading…</p>;

  return (
    <main>
      <h1>{card.holder}&apos;s stamp card</h1>
      <p>Stamps: <strong data-testid="stamps">{card.stamps}</strong></p>
      <button onClick={() => post('/api/stamps/redeem')}>Redeem a free coffee</button>{' '}
      <button onClick={() => post('/api/stamps')}>Add a stamp</button>
    </main>
  );
}
