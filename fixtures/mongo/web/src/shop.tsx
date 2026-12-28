import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { get, post } from './api';

interface Item { _id: string; name: string; price: number; stock: number; rarity: string }

function Row({ item }: { item: Item }) {
  // The bug: the row still shows the stock from before.
  const restock = () => post('items/restock', { item: item._id });
  return <tr><td>{item.name}</td><td>{item.price}</td><td>{item.stock}</td><td>{item.rarity}</td><td><button onClick={restock}>Restock</button></td></tr>;
}

function Shop() {
  const [items, setItems] = useState<Item[]>([]), [worth, setWorth] = useState<number>();
  useEffect(() => {
    void get<Item[]>('items').then(setItems);
    void get<{ total: number }>('items/worth').then(({ total }) => setWorth(total));
  }, []);
  return (
    <main>
      <h1>Shop</h1>
      <p>Worth <strong data-testid="worth">{worth}</strong></p>
      <table>
        <thead><tr><th>Name</th><th>Price</th><th>Stock</th><th>Rarity</th><th /></tr></thead>
        <tbody>{items.map((item) => <Row key={item._id} item={item} />)}</tbody>
      </table>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Shop />);
