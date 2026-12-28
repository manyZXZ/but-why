import { Schema, model } from 'mongoose';

const userSchema = new Schema({
  userId: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  coins: { type: Number, default: 0 },
  level: { type: Number, default: 1 },
  title: { type: String, default: 'Newcomer' },
});

export const User = model('User', userSchema);
