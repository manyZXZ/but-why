'use client';

import { useEffect, useState } from 'react';

type Score = { id: string; name: string; coins: number };

export default function Leaderboard() {
  const [scores, setScores] = useState<Score[]>([]);

  useEffect(() => {
    fetch('/api/leaderboard').then((response) => response.json()).then(setScores);
  }, []);

  return (
    <main>
      <h1>Leaderboard</h1>
      <table>
        <thead><tr><th>Player</th><th>Coins</th></tr></thead>
        <tbody>
          {scores.map((score) => (
            <tr key={score.id}>
              <td>{score.name}</td>
              <td data-testid={`coins-${score.id}`}>{score.coins}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
