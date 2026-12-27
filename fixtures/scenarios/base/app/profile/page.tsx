'use client';

import { FormEvent, useCallback, useEffect, useState } from 'react';

type Member = { id: string; handle: string; name: string; city: string };

export default function Profile() {
  const [member, setMember] = useState<Member | null>(null);
  const [status, setStatus] = useState('');

  const load = useCallback(async () => {
    const response = await fetch('/api/profile');
    setMember(await response.json());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const response = await fetch('/api/profile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))),
    });
    setStatus(response.ok ? 'Saved' : 'Could not save');
    await load();
  }

  if (!member) return <p>Loading…</p>;

  return (
    <main>
      <h1>Your profile</h1>
      <p>Name: <strong data-testid="name">{member.name}</strong></p>
      <p>City: <strong data-testid="city">{member.city}</strong></p>
      <form onSubmit={save}>
        <input name="name" defaultValue={member.name} aria-label="Name" />{' '}
        <input name="city" defaultValue={member.city} aria-label="City" />{' '}
        <button>Save</button>
      </form>
      <p role="status">{status}</p>
    </main>
  );
}
