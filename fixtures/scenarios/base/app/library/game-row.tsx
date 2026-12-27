'use client';

import { useState } from 'react';

export type Game = { id: number; title: string; copies: number };

export function GameRow({ game, onBorrowed }: { game: Game; onBorrowed: () => Promise<void> }) {
  const [item] = useState(game);
  const [busy, setBusy] = useState(false);

  async function borrow() {
    setBusy(true);
    await fetch(`/api/games/${item.id}/borrow`, { method: 'POST' });
    await onBorrowed();
    setBusy(false);
  }

  return (
    <li>
      {item.title}: <strong data-testid={`copies-${item.id}`}>{item.copies}</strong> on the shelf{' '}
      <button onClick={borrow} disabled={busy}>Borrow</button>
    </li>
  );
}
