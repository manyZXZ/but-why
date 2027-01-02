from flask import Flask, request

import pages
import shop_sqlite3 as db

app = Flask(__name__)


@app.get('/')
def home():
    return pages.home()


@app.get('/shop')
def shop():
    return pages.shop()


@app.get('/server')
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
def take():
    return db.take(request.args.get('id', type=int))


@app.post('/api/failing')
def failing():
    return db.failing(request.args.get('id', type=int))
