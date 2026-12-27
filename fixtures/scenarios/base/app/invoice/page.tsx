'use client';

import { FormEvent, useCallback, useEffect, useState } from 'react';

type Invoice = { id: string; seats: number; seatPrice: string; issuedOn: string };

export default function InvoicePage() {
  const [invoice, setInvoice] = useState<Invoice | null>(null);

  const load = useCallback(async () => {
    const response = await fetch('/api/invoice');
    setInvoice(await response.json());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const seats = Number(new FormData(event.currentTarget).get('seats'));
    await fetch('/api/invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seats }),
    });
    await load();
  }

  if (!invoice) return <p>Loading…</p>;

  return (
    <main>
      <h1>Invoice {invoice.id}</h1>
      <p>Issued on <span data-testid="issued">{new Date(invoice.issuedOn).toLocaleDateString('en-GB', { timeZone: 'UTC' })}</span></p>
      <p>Seats: <strong data-testid="seats">{invoice.seats}</strong></p>
      <p>Price per seat: <strong data-testid="price">€{Number(invoice.seatPrice).toFixed(2)}</strong></p>
      <p>Payment due within 30 days.</p>
      <form onSubmit={save}>
        <input name="seats" type="number" min="1" defaultValue={invoice.seats} aria-label="Seats" />{' '}
        <button>Save</button>
      </form>
    </main>
  );
}
