<script setup>
import Price from './Price.vue';
const total = 1499 * 2;
</script>

<template>
  <main>
    <h1>Plans</h1>
    <p>Setup <em>250 TL</em></p>
    <p>Pro <Price :amount="1499" /></p>
    <strong>{{ total }}</strong>
  </main>
</template>
