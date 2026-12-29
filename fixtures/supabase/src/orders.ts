import { supabase } from './supabase';

// Nobody may change an order: the policies of the table only let people read. The database says nothing about that.
export async function markPaid(id: number) {
  await supabase.from('orders').update({ status: 'paid' }).eq('id', id); // WRITE:paid
}

export async function removeOrder(id: number) {
  await supabase.from('orders').delete().eq('id', id); // WRITE:remove
}

export async function addOrder(player: number, total: number) {
  await supabase.from('orders').insert({ player_id: player, total, status: 'open' }); // WRITE:add
}
