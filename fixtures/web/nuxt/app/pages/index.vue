<script setup>
const user = ref(null);

async function load() {
  user.value = await (await fetch('/api/me')).json();
}
async function post(what) {
  await fetch(`/api/${what}`, { method: 'POST' });
  await load();
}
onMounted(load);
</script>

<template>
  <div>
    <template v-if="user">
      <h1>{{ user.name }}</h1>
      <p>Coins <strong id="coins">{{ user.coins }}</strong></p>
    </template>
    <button @click="post('buy')">Buy</button>
    <button @click="post('daily')">Daily reward</button>
  </div>
</template>
