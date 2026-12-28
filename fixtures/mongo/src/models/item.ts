import { Schema, model } from 'mongoose';

const itemSchema = new Schema({
  name: { type: String, required: true },
  price: { type: Number, required: true },
  stock: { type: Number, default: 0 },
  rarity: { type: String, default: 'common' },
});

export const Item = model('Item', itemSchema);
