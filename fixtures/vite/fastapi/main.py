import os
import sqlite3
from contextlib import closing

from fastapi import FastAPI
from fastapi.responses import JSONResponse

PRICE = 30
app = FastAPI()


def connect():
    db = sqlite3.connect(os.environ['DATABASE_URL'], timeout=5)
    db.row_factory = sqlite3.Row
    return db


@app.get('/api/me')
def me(id: str = 'u1'):
    with closing(connect()) as db:
        user = db.execute('SELECT id, name, coins FROM users WHERE id = ?', (id,)).fetchone()  # READ:me
    if not user:
        return JSONResponse({'error': 'Not found'}, 404)
    return dict(user)


@app.post('/api/buy')
def buy(id: str = 'u1'):
    with closing(connect()) as db:
        user = db.execute('SELECT coins FROM users WHERE id = ?', (id,)).fetchone()  # READ:buy
        if not user or user['coins'] < PRICE:
            return JSONResponse({'error': 'Not enough coins'}, 400)
        coins = user['coins'] - PRICE
        db.execute('UPDATE users SET coins = ? WHERE id = ?', (coins, id))  # WRITE:buy
        db.commit()
    return {'coins': coins}


@app.post('/api/daily')
def daily(id: str = 'u1'):
    with closing(connect()) as db:
        user = db.execute('UPDATE users SET coins = coins + 100 WHERE id = ? RETURNING coins', (id,)).fetchone()  # WRITE:daily
        db.commit()
    if not user:
        return JSONResponse({'error': 'Not found'}, 404)
    return dict(user)
