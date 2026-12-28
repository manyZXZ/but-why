import { setTimeout as wait } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import { Guild } from '@/models/guild';

type InGuild<Body = undefined> = { Querystring: { guild: string }; Body: Body };

/** What the page `/stats` shows changes seldom, so it is only asked for once. */
const summaries = new Map<string, unknown>();

export async function guildRoutes(app: FastifyInstance): Promise<void> {
  app.get<InGuild>('/guild', async ({ query }) => Guild.findOne({ guildId: query.guild }).lean()); // READ:guild

  app.get<InGuild>('/summary', async ({ query }) => {
    if (!summaries.has(query.guild)) summaries.set(query.guild, await Guild.findOne({ guildId: query.guild }).select('name memberCount').lean()); // READ:summary
    return summaries.get(query.guild);
  });

  // What the page gets has no `_id` and other names than the document.
  app.get<InGuild>('/leveling', async ({ query }) => {
    const guild = await Guild.findOne({ guildId: query.guild }, 'settings.modules.leveling').lean(); // READ:leveling
    const { enabled, rate } = guild!.settings!.modules!.leveling!;
    return { leveling: enabled ? 'on' : 'off', xpPerMinute: rate };
  });

  app.post<InGuild<{ xpPerMinute: number }>>('/leveling', async ({ query, body }) => {
    await Guild.updateOne({ guildId: query.guild }, { 'settings.modules.leveling.rate': body.xpPerMinute }); // WRITE:leveling
    return { ok: true };
  });

  // The bug: what was imported in the meantime is lost.
  app.post<InGuild>('/guild/remove-bots', async ({ query }) => {
    const guild = await Guild.findOne({ guildId: query.guild }); // READ:remove-bots
    const bots = await countBots();
    await Guild.updateOne({ guildId: query.guild }, { $set: { memberCount: guild!.memberCount - bots } }); // WRITE:remove-bots
    return { ok: true };
  });

  app.post<InGuild>('/guild/import', async ({ query }) => {
    await Guild.updateOne({ guildId: query.guild }, { $set: { memberCount: 340 } }); // WRITE:import
    return { ok: true };
  });

  // The bug: the filter has the id of the document, so it matches nothing.
  app.post<InGuild<{ language: string }>>('/guild/language', async ({ query, body }) => {
    const guild = await Guild.findOne({ guildId: query.guild }).lean();
    await Guild.updateOne({ guildId: String(guild!._id) }, { $set: { 'settings.language': body.language } }); // WRITE:language
    return { ok: true };
  });

  // The bug: a prefix that is too long is refused, and nobody hears of it.
  app.post<InGuild<{ prefix: string }>>('/guild/prefix', async ({ query, body }) => {
    try {
      const guild = await Guild.findOne({ guildId: query.guild });
      guild!.settings!.prefix = body.prefix;
      await guild!.save(); // WRITE:prefix
    } catch {
      // Try again later.
    }
    return { ok: true };
  });

  app.post<InGuild<{ channel: string }>>('/guild/channel', async ({ query, body }) => {
    await Guild.updateOne({ guildId: query.guild }, { $set: { 'settings.modules.welcome.channel': body.channel } }); // WRITE:channel
    return { ok: true };
  });

  app.post<InGuild>('/guild/extend', async ({ query }) => {
    const guild = await Guild.findOne({ guildId: query.guild });
    guild!.premiumUntil = new Date(guild!.premiumUntil!.getTime() + 30 * 24 * 60 * 60 * 1000);
    await guild!.save(); // WRITE:extend
    return { ok: true };
  });

  app.post<InGuild<{ warning: string }>>('/guild/warn', async ({ query, body }) => {
    await Guild.findOneAndUpdate({ guildId: query.guild, 'warnings._id': body.warning }, { $inc: { 'warnings.$.count': 1 } }, { returnDocument: 'after' }); // WRITE:warn
    return { ok: true };
  });

  app.post<InGuild<{ warning: string }>>('/guild/remove', async ({ query, body }) => {
    await Guild.updateOne({ guildId: query.guild }, { $pull: { warnings: { _id: body.warning } } }); // WRITE:remove
    return { ok: true };
  });

  app.post<InGuild<{ warning: string }>>('/guild/forgive', async ({ query, body }) => {
    const guild = await Guild.findOne({ guildId: query.guild });
    guild!.warnings.id(body.warning)!.count = 1;
    await guild!.save(); // WRITE:forgive
    return { ok: true };
  });

  // The bug: save() names the place of the warning in the list, and another one may stand there by now.
  app.post<InGuild<{ warning: string }>>('/guild/appeal', async ({ query, body }) => {
    const guild = await Guild.findOne({ guildId: query.guild });
    const warning = guild!.warnings.id(body.warning)!;
    if (await moderatorsAgree()) warning.count = 1;
    await guild!.save(); // WRITE:appeal
    return { ok: true };
  });
}

/** Both ask Discord, which takes its time. */
const countBots = (): Promise<number> => wait(1500, 5);
const moderatorsAgree = (): Promise<boolean> => wait(1500, true);
