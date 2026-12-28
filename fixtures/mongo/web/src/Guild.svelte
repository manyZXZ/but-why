<script lang="ts">
  import { from, get, post } from './api';

  interface Warning { _id: string; userId: string; count: number }
  interface Guild { name: string; memberCount: number; premiumUntil?: string; tags: string[]; warnings: Warning[];
    settings: { prefix: string; language: string; modules: { welcome: { channel: string }; leveling: { rate: number } } } }

  const id = from('guild', 'g1');
  let guild = $state<Guild>();
  let prefix = $state(''), language = $state('tr'), channel = $state('');

  const load = async () => { guild = await get(`guild?guild=${id}`); };
  const save = async (what: string, body?: object) => { await post(`guild/${what}?guild=${id}`, body); await load(); };
  load();
</script>

{#if guild}
  <h1>{guild.name}</h1>
  <p>Members <strong data-testid="members">{guild.memberCount}</strong>
    <button onclick={() => save('remove-bots')}>Remove bots</button> <button onclick={() => save('import')}>Import members</button></p>
  <p>Prefix <strong data-testid="prefix">{guild.settings.prefix}</strong>
    <input aria-label="New prefix" bind:value={prefix} /> <button onclick={() => save('prefix', { prefix })}>Save prefix</button></p>
  <p>Language <strong data-testid="language">{guild.settings.language}</strong>
    <select aria-label="New language" bind:value={language}><option>en</option><option>tr</option><option>de</option></select> <button onclick={() => save('language', { language })}>Save language</button></p>
  <p>Welcome channel <strong data-testid="channel">{guild.settings.modules.welcome.channel}</strong>
    <input aria-label="New channel" bind:value={channel} /> <button onclick={() => save('channel', { channel })}>Save channel</button></p>
  <p>Leveling rate <strong data-testid="rate">{guild.settings.modules.leveling.rate}</strong></p>
  {#if guild.premiumUntil}
    <p>Premium until <strong data-testid="premium">{new Date(guild.premiumUntil).toLocaleString()}</strong> <button onclick={() => save('extend')}>Extend</button></p>
  {/if}
  <p>Tags {#each guild.tags as tag (tag)}<em>{tag}</em> {/each}</p>
  <h2>Warnings</h2>
  <ul>
    {#each guild.warnings as warning (warning._id)}
      <li data-testid={`warning-${warning.userId}`}>{warning.userId} <strong>{warning.count}</strong>
        <button onclick={() => save('warn', { warning: warning._id })}>Warn</button> <button onclick={() => save('forgive', { warning: warning._id })}>Forgive</button>
        <button onclick={() => save('remove', { warning: warning._id })}>Remove</button> <button onclick={() => save('appeal', { warning: warning._id })}>Appeal</button></li>
    {/each}
  </ul>
{/if}
