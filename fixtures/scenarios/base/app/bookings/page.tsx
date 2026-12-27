'use client';

import { FormEvent, useCallback, useEffect, useState } from 'react';

type Booking = { id: number; guest: string; day: string; seats: number };

export default function Bookings() {
  const [bookings, setBookings] = useState<Booking[]>([]);

  const load = useCallback(async () => {
    const response = await fetch('/api/bookings');
    setBookings(await response.json());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function book(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    await fetch('/api/bookings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(Object.fromEntries(new FormData(form))),
    });
    form.reset();
    await load();
  }

  return (
    <main>
      <h1>Book a table</h1>
      <form onSubmit={book}>
        <input name="guest" placeholder="Your name" required />{' '}
        <input name="day" type="date" required />{' '}
        <input name="seats" type="number" min="1" max="8" defaultValue="2" />{' '}
        <button>Book</button>
      </form>
      <h2>Upcoming <span data-testid="count">({bookings.length})</span></h2>
      <ul>
        {bookings.map((booking) => (
          <li key={booking.id}>{booking.guest}, {booking.day}, {booking.seats} seats</li>
        ))}
      </ul>
    </main>
  );
}
