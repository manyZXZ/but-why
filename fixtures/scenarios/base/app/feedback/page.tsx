'use client';

import { FormEvent, useState } from 'react';

type Entry = { id: number; author: string; rating: number; comment: string };
type Stats = { responses: number; average_rating: number };

export default function Feedback() {
  const [entry, setEntry] = useState<Entry | null>(null);
  const [stats, setStats] = useState<Stats | 'unavailable' | null>(null);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const response = await fetch('/api/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))),
    });
    if (!response.ok) return;
    setEntry(await response.json());

    const summary = await fetch('/api/feedback/stats');
    setStats(summary.ok ? await summary.json() : 'unavailable');
  }

  return (
    <main>
      <h1>How was your visit?</h1>
      <form onSubmit={send}>
        <input name="author" placeholder="Your name" required />{' '}
        <input name="rating" type="number" min="1" max="5" defaultValue="5" aria-label="Rating" />{' '}
        <input name="comment" placeholder="Comment" required />{' '}
        <button>Send</button>
      </form>
      {entry && (
        <p>
          Thanks, {entry.author}! You gave us <strong data-testid="rating">{entry.rating}</strong>:{' '}
          <q data-testid="comment">{entry.comment}</q>
        </p>
      )}
      {stats === 'unavailable' && <p>Statistics are not available right now.</p>}
      {stats && stats !== 'unavailable' && <p>{stats.responses} responses, average {stats.average_rating}</p>}
    </main>
  );
}
