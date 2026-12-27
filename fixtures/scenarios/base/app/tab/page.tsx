'use client';

import { useEffect, useState } from 'react';
import { euros } from '@/lib/money';

type Tab = { id: string; table_name: string; cups: number; total_cents: number };

export default function TableTab() {
  const [tab, setTab] = useState<Tab | null>(null);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    fetch('/api/tab').then((response) => response.json()).then(setTab);
  }, []);

  async function addCoffee() {
    const response = await fetch('/api/tab', { method: 'POST' });
    setNotice(response.ok ? 'Coffee added to the tab' : 'Could not add the coffee');
  }

  if (!tab) return <p>Loading…</p>;

  return (
    <main>
      <h1>{tab.table_name}</h1>
      <p>Coffees: <strong data-testid="cups">{tab.cups}</strong></p>
      <p>Total: <strong data-testid="total">{euros(tab.total_cents)}</strong></p>
      <button onClick={addCoffee}>Add a coffee</button>
      <p role="status">{notice}</p>
    </main>
  );
}
