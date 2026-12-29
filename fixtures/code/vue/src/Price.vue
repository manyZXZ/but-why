<script setup>
defineProps({ amount: Number });
</script>

<template>
  <span class="price">{{ amount.toLocaleString('tr') }} TL</span>
</template>
