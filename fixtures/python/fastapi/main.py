from fastapi import FastAPI
from fastapi.responses import HTMLResponse

import pages
import shop_sqlite3 as db

app = FastAPI()


@app.get('/', response_class=HTMLResponse)
def home():
    return pages.home()


@app.get('/shop', response_class=HTMLResponse)
def shop():
    return pages.shop()


@app.get('/server', response_class=HTMLResponse)
def server():
    return pages.server(db.products())


@app.get('/api/me')
def me():
    return db.me()


@app.get('/api/products')
def products():
    return db.products()


@app.post('/api/buy')
def buy():
    return db.buy()


@app.post('/api/daily')
def daily():
    return db.daily()


@app.post('/api/take')
def take(id: int):
    return db.take(id)


@app.post('/api/failing')
def failing(id: int):
    return db.failing(id)
