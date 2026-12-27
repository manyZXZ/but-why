'use client';

import { useCallback, useEffect, useState } from 'react';
import { Game, GameRow } from './game-row';

export default function Library() {
  const [games, setGames] = useState<Game[]>([]);

  const load = useCallback(async () => {
    const response = await fetch('/api/games');
    setGames(await response.json());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <main>
      <h1>Game library</h1>
      <ul>
        {games.map((game) => (
          <GameRow key={game.id} game={game} onBorrowed={load} />
        ))}
      </ul>
    </main>
  );
}
