'use client';

import { reserve } from './shop/actions';

export default function Buttons({ id, reload }) {
  async function take() {
    await fetch('/api/take?id=' + id, { method: 'POST' });
    await reload?.();
  }
  async function book() {
    const answer = await reserve(id);
    if (answer.ok) await reload?.();
  }
  return <><button onClick={take}>Take one</button> <button onClick={book}>Reserve</button></>;
}
