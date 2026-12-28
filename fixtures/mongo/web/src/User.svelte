<script lang="ts">
  import { from, get, post } from './api';

  interface User { name: string; coins: number; level: number; title: string }

  const id = from('user', 'u1');
  let user = $state<User>();

  const load = async () => { user = await get(`user?user=${id}`); };
  const act = async (what: string, body?: object) => { await post(`user/${what}?user=${id}`, body); await load(); };
  // The bug: the page still shows the level from before.
  const levelUp = () => post(`user/level?user=${id}`);
  load();
</script>

{#if user}
  <h1>{user.name}</h1>
  <p>Coins <strong data-testid="coins">{user.coins}</strong>
    <button onclick={() => act('buy')}>Buy</button> <button onclick={() => act('daily')}>Daily reward</button> <button onclick={() => act('tip')}>Tip</button>
    <button onclick={() => act('gift', { to: 'nobody' })}>Send gift</button></p>
  <p>Level <strong data-testid="level">{user.level}</strong> <button onclick={levelUp}>Level up</button></p>
  <p>Title <strong data-testid="title">{user.title}</strong> <button onclick={() => act('title', { title: 'Newcomer' })}>Reset title</button></p>
{/if}
