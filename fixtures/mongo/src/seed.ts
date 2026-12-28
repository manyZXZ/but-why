import { Guild } from '@/models/guild';
import { Item } from '@/models/item';
import { User } from '@/models/user';

const numbers = Array.from({ length: 20 }, (_, index) => index + 1);
const items: [name: string, price: number, stock: number, rarity: string][] = [
  ['Copper key', 40, 12, 'common'], ['Silver key', 90, 12, 'common'], ['Gold key', 250, 3, 'rare'], ['Lucky coin', 40, 25, 'common'], ['Fishing rod', 90, 12, 'common'],
  ['Old map', 65, 25, 'common'], ['Torch', 15, 60, 'common'], ['Rope', 15, 60, 'common'], ['Red potion', 40, 25, 'common'], ['Blue potion', 40, 25, 'common'],
  ['Crown', 900, 1, 'legendary'], ['Shield', 250, 12, 'rare'], ['Lantern', 65, 12, 'common'], ['Compass', 90, 25, 'rare'],
];

/** Fills an empty database, so that `npm run dev` shows something at once. */
export async function seed(): Promise<void> {
  if (await Guild.exists({})) return;
  await Guild.create(numbers.map((n) => ({ // WRITE:seed-guilds
    guildId: `g${n}`, name: `Server ${n}`, memberCount: 120, tags: ['games', 'music'], premiumUntil: new Date('2027-03-01T12:30:00Z'),
    warnings: [{ userId: 'u1', count: 2 }, { userId: 'u2', count: 41 }, { userId: 'u3', count: 41 }],
  })));
  await User.insertMany(numbers.map((n) => ({ userId: `u${n}`, name: `Player ${n}`, coins: 50, level: 14 }))); // WRITE:seed-users
  await Item.insertMany(items.map(([name, price, stock, rarity]) => ({ name, price, stock, rarity }))); // WRITE:seed-items
}
