'use client';

import { FormEvent, useCallback, useEffect, useState } from 'react';

type Balance = { id: string; name: string; points: number };

export default function Gift() {
  const [balances, setBalances] = useState<Balance[]>([]);
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    const response = await fetch('/api/gift');
    setBalances(await response.json());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const amount = Number(new FormData(event.currentTarget).get('amount'));
    const response = await fetch('/api/gift', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ recipientId: 'm2', amount }),
    });
    const body = await response.json();
    setMessage(response.ok ? 'Sent!' : body.error);
    await load();
  }

  return (
    <main>
      <h1>Gift points</h1>
      <ul>
        {balances.map((balance) => (
          <li key={balance.id}>{balance.name}: <strong data-testid={`points-${balance.id}`}>{balance.points}</strong> points</li>
        ))}
      </ul>
      <form onSubmit={send}>
        <input name="amount" type="number" min="1" defaultValue="60" aria-label="Amount" />{' '}
        <button>Send to Bruno</button>
      </form>
      <p role="status">{message}</p>
    </main>
  );
}
