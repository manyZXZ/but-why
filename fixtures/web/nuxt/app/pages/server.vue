<script setup>
// Drawn on the server. After a click it still shows what it showed before.
const { data: products } = await useFetch('/api/products');
const post = (what, id) => fetch(`/api/${what}?id=${id}`, { method: 'POST' });
</script>

<template>
  <div>
    <h1>From the server</h1>
    <table>
      <thead><tr><th>Product</th><th>Price</th><th>Stock</th><th></th></tr></thead>
      <tbody id="products">
        <tr v-for="product in products" :key="product.id" :data-product="product.id">
          <td>{{ product.name }}</td>
          <td class="price">{{ product.price }}</td>
          <td class="stock">{{ product.stock }}</td>
          <td><button @click="post('take', product.id)">Take one</button> <button @click="post('failing', product.id)">Reserve</button></td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
