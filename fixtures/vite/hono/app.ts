import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import pg from 'pg';

const PRICE = 30;
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const app = new Hono();

app.get('/api/me', async (c) => {
  const { rows } = await pool.query('SELECT id, name, coins FROM users WHERE id = $1', [c.req.query('id') ?? 'u1']); // READ:me
  if (!rows[0]) return c.json({ error: 'Not found' }, 404);
  return c.json(rows[0]);
});

app.post('/api/buy', async (c) => {
  const id = c.req.query('id') ?? 'u1';
  const { rows } = await pool.query('SELECT coins FROM users WHERE id = $1', [id]); // READ:buy
  if (!rows[0] || rows[0].coins < PRICE) return c.json({ error: 'Not enough coins' }, 400);
  const coins: number = rows[0].coins - PRICE;
  await pool.query('UPDATE users SET coins = $1 WHERE id = $2', [coins, id]); // WRITE:buy
  return c.json({ coins });
});

app.post('/api/daily', async (c) => {
  const { rows } = await pool.query('UPDATE users SET coins = coins + 100 WHERE id = $1 RETURNING coins', [c.req.query('id') ?? 'u1']); // WRITE:daily
  if (!rows[0]) return c.json({ error: 'Not found' }, 404);
  return c.json(rows[0]);
});

serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3001), hostname: '127.0.0.1' }, () => console.log('API is ready'));
