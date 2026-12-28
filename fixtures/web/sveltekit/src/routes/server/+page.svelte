<script>
  // Drawn on the server. After a click it still shows what it showed before.
  let { data } = $props();
  const post = (what, id) => fetch(`/api/${what}?id=${id}`, { method: 'POST' });
</script>

<h1>From the server</h1>
<ul id="products">
  {#each data.products as product (product.id)}
    <li data-product={product.id}>
      <b>{product.name}</b>
      <span>Price <i class="price">{product.price}</i></span>
      <span>Stock <i class="stock">{product.stock}</i></span>
      <button onclick={() => post('take', product.id)}>Take one</button>
      <button onclick={() => post('failing', product.id)}>Reserve</button>
    </li>
  {/each}
</ul>
