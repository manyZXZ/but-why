import { client } from '@/bot/gateway';
import { Guild } from '@/models/guild';

const defaults = { prefix: '!', language: 'en', modules: { welcome: { enabled: false, channel: 'general' }, leveling: { enabled: true, rate: 15 } } };

client.on('guildUpdate', async (guild: { id: string; name: string }) => {
  // The bug: every rename of the server puts its settings back.
  await Guild.findOneAndUpdate({ guildId: guild.id }, { $set: { name: guild.name, settings: defaults } }, { upsert: true }); // WRITE:guildUpdate
});

client.on('guildCreate', async (guild: { id: string; name: string }) => {
  await Guild.findOneAndUpdate({ guildId: guild.id }, { $setOnInsert: { name: guild.name, memberCount: 3 } }, { upsert: true, setDefaultsOnInsert: true }); // WRITE:guildCreate
});

client.on('guildDelete', async (guild: { id: string }) => {
  await Guild.deleteOne({ guildId: guild.id }); // WRITE:guildDelete
});

client.on('guildMemberAdd', async (member: { guildId: string }) => {
  await Guild.updateOne({ guildId: member.guildId }, { $inc: { memberCount: 1 } }); // WRITE:guildMemberAdd
});
