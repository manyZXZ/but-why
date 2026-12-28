<script lang="ts">
  import { from, get } from './api';

  let stats = $state<{ name: string; memberCount: number }>();
  get<typeof stats>(`summary?guild=${from('guild', 'g1')}`).then((answer) => { stats = answer; });
</script>

{#if stats}
  <h1>{stats.name}</h1>
  <p>Members <strong data-testid="members">{stats.memberCount}</strong></p>
{/if}
