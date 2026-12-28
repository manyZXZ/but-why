<script>
  import { onMount } from 'svelte';

  let products = $state([]);
  let isSorted = $state(false);
  const shown = $derived(isSorted ? products.toSorted((a, b) => a.price - b.price) : products);

  async function load() {
    products = await (await fetch('/api/products')).json();
  }
  async function post(what, id) {
    await fetch(`/api/${what}?id=${id}`, { method: 'POST' });
    await load();
  }
  onMount(load);
</script>

<h1>Shop</h1>
<button onclick={() => { isSorted = true; }}>Cheapest first</button>
<ul id="products">
  {#each shown as product (product.id)}
    <li data-product={product.id}>
      <b>{product.name}</b>
      <span>Price <i class="price">{product.price}</i></span>
      <span>Stock <i class="stock">{product.stock}</i></span>
      <button onclick={() => post('take', product.id)}>Take one</button>
      <button onclick={() => post('failing', product.id)}>Reserve</button>
    </li>
  {/each}
</ul>
