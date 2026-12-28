import express from 'express';
import { home, list, shop } from './pages.mjs';
import { buy, daily, failing, me, products, take } from './server/utils/db.mjs';

const app = express();

app.get('/', (req, res) => res.send(home()));
app.get('/shop', (req, res) => res.send(shop()));
app.get('/server', async (req, res) => res.send(list(await products())));

app.get('/api/me', async (req, res) => res.json(await me()));
app.get('/api/products', async (req, res) => res.json(await products()));
app.post('/api/buy', async (req, res) => res.json(await buy()));
app.post('/api/daily', async (req, res) => res.json(await daily()));
app.post('/api/take', async (req, res) => res.json(await take(Number(req.query.id))));
app.post('/api/failing', async (req, res) => res.json(await failing(Number(req.query.id))));

app.listen(Number(process.env.PORT ?? 3000), () => console.log('Express is ready'));
