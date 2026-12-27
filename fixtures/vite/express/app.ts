import express from 'express';
import { pool } from './db';

const PRICE = 30;
const app = express();
const player = (value: unknown) => (typeof value === 'string' ? value : 'u1');

app.get('/api/me', async (req, res) => {
  const { rows } = await pool.query('SELECT id, name, coins FROM users WHERE id = $1', [player(req.query.id)]); // READ:me
  if (!rows[0]) return void res.status(404).json({ error: 'Not found' });
  res.json(rows[0]);
});

app.post('/api/buy', async (req, res) => {
  const id = player(req.query.id);
  const { rows } = await pool.query('SELECT coins FROM users WHERE id = $1', [id]); // READ:buy
  if (!rows[0] || rows[0].coins < PRICE) return void res.status(400).json({ error: 'Not enough coins' });
  const coins: number = rows[0].coins - PRICE;
  await pool.query('UPDATE users SET coins = $1 WHERE id = $2', [coins, id]); // WRITE:buy
  res.json({ coins });
});

app.post('/api/daily', async (req, res) => {
  const { rows } = await pool.query('UPDATE users SET coins = coins + 100 WHERE id = $1 RETURNING coins', [player(req.query.id)]); // WRITE:daily
  if (!rows[0]) return void res.status(404).json({ error: 'Not found' });
  res.json(rows[0]);
});

const port = Number(process.env.PORT ?? 3001);
app.listen(port, '127.0.0.1', () => console.log('API is ready'));
