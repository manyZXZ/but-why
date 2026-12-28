<script lang="ts">
  import Guild from './Guild.svelte';
  import Leveling from './Leveling.svelte';
  import Items from './Items.svelte';
  import Poll from './Poll.svelte';
  import Stats from './Stats.svelte';
  import User from './User.svelte';

  const pages: Record<string, typeof Guild> = { '/': Guild, '/user': User, '/items': Items, '/stats': Stats, '/leveling': Leveling, '/poll': Poll };
  const Page = pages[location.pathname] ?? Guild;
</script>

<nav><a href="/">Server</a> <a href="/user">Player</a> <a href="/items">Items</a> <a href="/stats">Stats</a> <a href="/leveling">Leveling</a> <a href="/poll">Poll</a> <a href="/shop.html">Shop</a></nav>
<main><Page /></main>

<style>
  :global(body) { font-family: system-ui, sans-serif; margin: 2rem; line-height: 1.8; }
</style>
