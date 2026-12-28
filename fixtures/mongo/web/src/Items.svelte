<script lang="ts">
  import { get } from './api';

  interface Item { _id: string; name: string; price: number; stock: number; rarity: string }

  let items = $state<Item[]>([]), worth = $state<number>();
  get<Item[]>('items').then((all) => { items = all; });
  get<{ total: number }>('items/worth').then(({ total }) => { worth = total; });
</script>

<h1>Items</h1>
<p>Worth <strong data-testid="worth">{worth}</strong></p>
<table>
  <thead><tr><th>Name</th><th>Price</th><th>Stock</th><th>Rarity</th></tr></thead>
  <tbody>
    {#each items as item (item._id)}
      <tr><td>{item.name}</td><td>{item.price}</td><td>{item.stock}</td><td>{item.rarity}</td></tr>
    {/each}
  </tbody>
</table>
