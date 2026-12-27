'use client';

import { useEffect, useState } from 'react';

type Player = { id: string; name: string; level: number };

const ids = Array.from({ length: 20 }, (_, index) => `p${index + 1}`);

export default function Players() {
  const [players, setPlayers] = useState<Player[]>([]);

  useEffect(() => {
    Promise.all(ids.map((id) => fetch(`/api/players/${id}`).then((response) => response.json()))).then(setPlayers);
  }, []);

  return (
    <main>
      <h1>Players</h1>
      <ul>
        {players.map((player) => (
          <li key={player.id}>{player.name}, level <strong data-testid={`level-${player.id}`}>{player.level}</strong></li>
        ))}
      </ul>
    </main>
  );
}
