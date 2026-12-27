'use client';

import { FormEvent, useCallback, useEffect, useState } from 'react';

type Account = { id: string; nickname: string; points: number };

export default function AccountPage() {
  const [account, setAccount] = useState<Account | null>(null);

  const load = useCallback(async () => {
    const response = await fetch('/api/account');
    setAccount(await response.json());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await fetch('/api/account', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))),
    });
    await load();
  }

  async function claimBonus() {
    await fetch('/api/account/bonus', { method: 'POST' });
    await load();
  }

  if (!account) return <p>Loading…</p>;

  return (
    <main>
      <h1>Account</h1>
      <p>Nickname: <strong data-testid="nickname">{account.nickname}</strong></p>
      <p>Points: <strong data-testid="points">{account.points}</strong></p>
      <form onSubmit={rename}>
        <input name="nickname" defaultValue={account.nickname} aria-label="Nickname" />{' '}
        <button>Save</button>
      </form>
      <button onClick={claimBonus}>Claim bonus</button>
    </main>
  );
}
