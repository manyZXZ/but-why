import os
import sqlite3
import time
from contextlib import closing


def connect():
    db = sqlite3.connect(os.environ['DATABASE_URL'], timeout=5)
    db.row_factory = sqlite3.Row
    return db


def me():
    with closing(connect()) as db:
        user = db.execute("SELECT id, name, coins FROM users WHERE id = 'u1'").fetchone()  # READ:me
    return dict(user)


def buy():
    """Loses what somebody else wrote while it waits."""
    with closing(connect()) as db:
        user = db.execute("SELECT coins FROM users WHERE id = 'u1'").fetchone()  # READ:buy
        print('Buy has read', flush=True)
        time.sleep(3)
        coins = user['coins'] - 30
        db.execute("UPDATE users SET coins = ? WHERE id = 'u1'", (coins,))  # WRITE:buy
        db.commit()
    return {'coins': coins}


def daily():
    with closing(connect()) as db:
        user = db.execute("UPDATE users SET coins = coins + 100 WHERE id = 'u1' RETURNING coins").fetchone()  # WRITE:daily
        db.commit()
    return dict(user)


def products():
    with closing(connect()) as db:
        rows = db.execute('SELECT id, name, price, stock FROM products ORDER BY id').fetchall()  # READ:products
    return [dict(row) for row in rows]


def take(id):
    with closing(connect()) as db:
        product = db.execute('UPDATE products SET stock = stock - 1 WHERE id = ? RETURNING id, stock', (id,)).fetchone()  # WRITE:take
        db.commit()
    return dict(product)


def failing(id):
    """Says that it went well, but its transaction was rolled back."""
    with closing(connect()) as db:
        db.execute('UPDATE products SET stock = stock - 1 WHERE id = ?', (id,))  # WRITE:failing
        db.rollback()
    return {'ok': True}
