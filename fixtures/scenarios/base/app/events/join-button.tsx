'use client';

import { useState } from 'react';

export function JoinButton({ eventId }: { eventId: number }) {
  const [state, setState] = useState<'idle' | 'sending' | 'joined'>('idle');

  async function join() {
    setState('sending');
    const response = await fetch(`/api/events/${eventId}/join`, { method: 'POST' });
    setState(response.ok ? 'joined' : 'idle');
  }

  return (
    <button onClick={join} disabled={state !== 'idle'}>
      {state === 'joined' ? "You're in" : 'Join'}
    </button>
  );
}
