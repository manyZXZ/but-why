'use client';

import { useCallback, useEffect, useState } from 'react';
import { euros } from '@/lib/money';

type Item = { id: number; name: string; priceCents: number; quantity: number };
type Cart = { items: Item[]; totalCents: number };

export default function CartPage() {
  const [cart, setCart] = useState<Cart | null>(null);

  const load = useCallback(async () => {
    const response = await fetch('/api/cart');
    setCart(await response.json());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function addOne(id: number) {
    await fetch(`/api/cart/${id}`, { method: 'POST' });
    await load();
  }

  if (!cart) return <p>Loading…</p>;

  return (
    <main>
      <h1>Your cart</h1>
      <ul>
        {cart.items.map((item) => (
          <li key={item.id}>
            {item.name}, {euros(item.priceCents)} × <span data-testid={`quantity-${item.id}`}>{item.quantity}</span>{' '}
            <button onClick={() => addOne(item.id)} aria-label={`One more ${item.name}`}>+</button>
          </li>
        ))}
      </ul>
      <p>Total <strong data-testid="total">{euros(cart.totalCents)}</strong></p>
    </main>
  );
}
