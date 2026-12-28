<script setup>
const products = ref([]);
const isSorted = ref(false);
const shown = computed(() => (isSorted.value ? products.value.toSorted((a, b) => a.price - b.price) : products.value));

async function load() {
  products.value = await (await fetch('/api/products')).json();
}
async function post(what, id) {
  await fetch(`/api/${what}?id=${id}`, { method: 'POST' });
  await load();
}
onMounted(load);
</script>

<template>
  <div>
    <h1>Shop</h1>
    <button @click="isSorted = true">Cheapest first</button>
    <table>
      <thead><tr><th>Product</th><th>Price</th><th>Stock</th><th></th></tr></thead>
      <tbody id="products">
        <tr v-for="product in shown" :key="product.id" :data-product="product.id">
          <td>{{ product.name }}</td>
          <td class="price">{{ product.price }}</td>
          <td class="stock">{{ product.stock }}</td>
          <td><button @click="post('take', product.id)">Take one</button> <button @click="post('failing', product.id)">Reserve</button></td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
