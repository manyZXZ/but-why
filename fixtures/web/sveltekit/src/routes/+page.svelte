<script>
  import { onMount } from 'svelte';

  let user = $state(null);

  async function load() {
    user = await (await fetch('/api/me')).json();
  }
  async function post(what) {
    await fetch(`/api/${what}`, { method: 'POST' });
    await load();
  }
  onMount(load);
</script>

{#if user}
  <h1>{user.name}</h1>
  <p>Coins <strong id="coins">{user.coins}</strong></p>
{/if}
<button onclick={() => post('buy')}>Buy</button>
<button onclick={() => post('daily')}>Daily reward</button>
