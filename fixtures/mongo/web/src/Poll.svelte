<script lang="ts">
  import { from, get, post } from './api';

  const id = from('poll', '7');
  let poll = $state<{ question: string; votes: number; state: string }>();

  const load = async () => { poll = await get(`poll?poll=${id}`); };
  const act = async (what: string) => { await post(`poll/${what}?poll=${id}`); await load(); };
  load();
</script>

{#if poll}
  <h1>{poll.question}</h1>
  <p>Votes <strong data-testid="votes">{poll.votes}</strong> <button onclick={() => act('vote')}>Vote</button></p>
  <p>State <strong data-testid="state">{poll.state}</strong> <button onclick={() => act('close')}>Close poll</button></p>
{/if}
