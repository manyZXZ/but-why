'use client';

import { useEffect, useState } from 'react';
import Products from '../products';

export default function Shop() {
  const [rows, setRows] = useState([]);
  async function load() {
    setRows(await (await fetch('/api/products')).json());
  }
  useEffect(() => { void load(); }, []);
  return <main>
    <h1>Shop</h1>
    <button onClick={() => setRows([...rows].sort((a, b) => a.price - b.price))}>Cheapest first</button>
    <Products rows={rows} reload={load} />
    <a href="/server">Server</a>
  </main>;
}
