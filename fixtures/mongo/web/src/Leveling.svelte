<script lang="ts">
  import { from, get, post } from './api';

  const id = from('guild', 'g1');
  let leveling = $state<{ leveling: string; xpPerMinute: number }>();

  const load = async () => { leveling = await get(`leveling?guild=${id}`); };
  const faster = async () => { await post(`leveling?guild=${id}`, { xpPerMinute: leveling!.xpPerMinute + 10 }); await load(); };
  load();
</script>

{#if leveling}
  <h1>Leveling</h1>
  <p>Leveling is <strong data-testid="enabled">{leveling.leveling}</strong></p>
  <p>XP per minute <strong data-testid="rate">{leveling.xpPerMinute}</strong> <button onclick={faster}>Faster</button></p>
{/if}
