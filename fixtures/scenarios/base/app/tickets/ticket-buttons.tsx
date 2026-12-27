'use client';

import { useRouter } from 'next/navigation';

export function TicketButtons() {
  const router = useRouter();

  async function post(path: string) {
    await fetch(path, { method: 'POST' });
    router.refresh();
  }

  return (
    <p>
      <button onClick={() => post('/api/tickets/book')}>Book 2 seats</button>{' '}
      <button onClick={() => post('/api/tickets/release')}>Release 1 seat</button>
    </p>
  );
}
