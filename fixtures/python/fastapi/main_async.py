from fastapi import FastAPI
from fastapi.responses import HTMLResponse

import pages
import shop_sqlalchemy as db

app = FastAPI()


@app.get('/', response_class=HTMLResponse)
async def home():
    return pages.home()


@app.get('/shop', response_class=HTMLResponse)
async def shop():
    return pages.shop()


@app.get('/server', response_class=HTMLResponse)
async def server():
    return pages.server(await db.products())


@app.get('/api/me')
async def me():
    return await db.me()


@app.get('/api/products')
async def products():
    return await db.products()


@app.post('/api/buy')
async def buy():
    return await db.buy()


@app.post('/api/daily')
async def daily():
    return await db.daily()


@app.post('/api/take')
async def take(id: int):
    return await db.take(id)


@app.post('/api/failing')
async def failing(id: int):
    return await db.failing(id)
