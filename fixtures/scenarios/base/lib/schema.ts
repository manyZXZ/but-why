import { date, integer, pgTable, serial, text } from 'drizzle-orm/pg-core';

export const bookings = pgTable('bookings', {
  id: serial('id').primaryKey(),
  guest: text('guest').notNull(),
  day: date('day').notNull(),
  seats: integer('seats').notNull(),
  phone: text('phone').notNull(),
});

export const events = pgTable('events', {
  id: integer('id').primaryKey(),
  title: text('title').notNull(),
  going: integer('going').notNull(),
});

export const menuItems = pgTable('menu_items', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  priceCents: integer('price_cents').notNull(),
});

export const wallets = pgTable('wallets', {
  id: text('id').primaryKey(),
  owner: text('owner').notNull(),
  coins: integer('coins').notNull(),
});

export const scores = pgTable('scores', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  coins: integer('coins').notNull(),
});

export const cartItems = pgTable('cart_items', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  priceCents: integer('price_cents').notNull(),
  quantity: integer('quantity').notNull(),
});
