import { Schema, model } from 'mongoose';

const guildSchema = new Schema({
  guildId: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  memberCount: { type: Number, default: 0 },
  settings: {
    prefix: { type: String, default: '!', maxlength: [3, 'A prefix has at most 3 characters'] },
    language: { type: String, default: 'en' },
    modules: {
      welcome: { enabled: { type: Boolean, default: false }, channel: { type: String, default: 'general' } },
      leveling: { enabled: { type: Boolean, default: true }, rate: { type: Number, default: 15 } },
    },
  },
  warnings: [{ userId: { type: String, required: true }, count: { type: Number, default: 1 }, at: { type: Date, default: Date.now } }],
  tags: [String],
  premiumUntil: Date,
}, { timestamps: true });

export const Guild = model('Guild', guildSchema);
