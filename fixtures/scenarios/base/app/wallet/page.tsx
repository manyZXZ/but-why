'use client';

import { useCallback, useEffect, useState } from 'react';

type Wallet = { id: string; owner: string; coins: number };

export default function WalletPage() {
  const [wallet, setWallet] = useState<Wallet | null>(null);

  const load = useCallback(async () => {
    const response = await fetch('/api/wallet');
    setWallet(await response.json());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function post(path: string) {
    await fetch(path, { method: 'POST' });
    await load();
  }

  if (!wallet) return <p>Loading…</p>;

  return (
    <main>
      <h1>{wallet.owner}&apos;s wallet</h1>
      <p>Coins <strong data-testid="coins">{wallet.coins}</strong></p>
      <button onClick={() => post('/api/wallet/buy')}>Buy</button>{' '}
      <button onClick={() => post('/api/wallet/reward')}>Daily reward</button>
    </main>
  );
}
