import Fastify from 'fastify';
import pg from 'pg';

const PRICE = 30;
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const app = Fastify();

type Query = { Querystring: { id?: string } };

app.get<Query>('/api/me', async (request, reply) => {
  const { rows } = await pool.query('SELECT id, name, coins FROM users WHERE id = $1', [request.query.id ?? 'u1']); // READ:me
  if (!rows[0]) return reply.code(404).send({ error: 'Not found' });
  return rows[0];
});

app.post<Query>('/api/buy', async (request, reply) => {
  const id = request.query.id ?? 'u1';
  const { rows } = await pool.query('SELECT coins FROM users WHERE id = $1', [id]); // READ:buy
  if (!rows[0] || rows[0].coins < PRICE) return reply.code(400).send({ error: 'Not enough coins' });
  const coins: number = rows[0].coins - PRICE;
  await pool.query('UPDATE users SET coins = $1 WHERE id = $2', [coins, id]); // WRITE:buy
  return { coins };
});

app.post<Query>('/api/daily', async (request, reply) => {
  const { rows } = await pool.query('UPDATE users SET coins = coins + 100 WHERE id = $1 RETURNING coins', [request.query.id ?? 'u1']); // WRITE:daily
  if (!rows[0]) return reply.code(404).send({ error: 'Not found' });
  return rows[0];
});

await app.listen({ port: Number(process.env.PORT ?? 3001), host: '127.0.0.1' });
console.log('API is ready');
