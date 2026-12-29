import { useEffect, useState } from 'react';
import { addOrder, markPaid, removeOrder } from './orders';
import { supabase } from './supabase';

type Order = { id: number; total: number; status: string };
type Player = { id: number; name: string; coins: number; orders: Order[] };

const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function coinsOf(id: number): Promise<number> {
  const { data } = await supabase.from('players').select('coins').eq('id', id).single(); // READ:coins
  return data!.coins;
}

export function App() {
  const [players, setPlayers] = useState<Player[]>([]);

  async function load() {
    const { data } = await supabase
      .from('players')
      .select('id, name, coins, orders(id, total, status)') // READ:list
      .order('id');
    setPlayers((data ?? []) as Player[]);
  }
  useEffect(() => { load(); }, []);

  // The shop is slow: it writes a balance that is old by then.
  async function buy() {
    const coins = await coinsOf(1);
    await wait(500);
    await supabase.from('players').update({ coins: coins - 30 }).eq('id', 1); // WRITE:buy
    await load();
  }

  async function daily() {
    const coins = await coinsOf(1);
    await supabase.from('players').update({ coins: coins + 100 }).eq('id', 1); // WRITE:daily
  }

  async function bonus() {
    await supabase.rpc('add_coins', { player: 1, amount: 5 }); // CALL:bonus
    await load();
  }

  return (
    <main>
      <ul>
        {players.map(({ id, name, coins, orders }) => (
          <li key={id}>
            <b>{name}</b> <span data-testid={`coins-${id}`}>{coins}</span>
            {orders.map((order) => <i key={order.id} data-testid={`order-${order.id}`}>{order.status}</i>)}
          </li>
        ))}
      </ul>
      <button onClick={buy}>Buy</button>
      <button onClick={daily}>Daily reward</button>
      <button onClick={bonus}>Bonus</button>
      <button onClick={load}>Reload</button>
      <button onClick={() => markPaid(10)}>Mark paid</button>
      <button onClick={() => removeOrder(10)}>Remove</button>
      <button onClick={() => addOrder(1, 5)}>Order</button>
    </main>
  );
}
