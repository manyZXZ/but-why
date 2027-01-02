import os
import time
from urllib.parse import urlsplit

import pymysql
from pymysql.cursors import DictCursor

url = urlsplit(os.environ['DATABASE_URL'])


def connect():
    return pymysql.connect(host=url.hostname, port=url.port or 3306, user=url.username, password=url.password or '', database=url.path[1:], cursorclass=DictCursor)


def me():
    with connect() as db, db.cursor() as cursor:
        cursor.execute("SELECT id, name, coins FROM users WHERE id = 'u1'")  # READ:me
        return cursor.fetchone()


def buy():
    """Loses what somebody else wrote while it waits."""
    with connect() as db, db.cursor() as cursor:
        cursor.execute("SELECT coins FROM users WHERE id = 'u1'")  # READ:buy
        user = cursor.fetchone()
        print('Buy has read', flush=True)
        time.sleep(3)
        coins = user['coins'] - 30
        cursor.execute("UPDATE users SET coins = %s WHERE id = 'u1'", (coins,))  # WRITE:buy
        db.commit()
    return {'coins': coins}


def daily():
    with connect() as db, db.cursor() as cursor:
        cursor.execute("UPDATE users SET coins = coins + 100 WHERE id = 'u1'")  # WRITE:daily
        cursor.execute("SELECT coins FROM users WHERE id = 'u1'")
        user = cursor.fetchone()
        db.commit()
    return user


def products():
    with connect() as db, db.cursor() as cursor:
        cursor.execute('SELECT id, name, price, stock FROM products ORDER BY id')  # READ:products
        return cursor.fetchall()


def take(id):
    with connect() as db, db.cursor() as cursor:
        cursor.execute('UPDATE products SET stock = stock - 1 WHERE id = %s', (id,))  # WRITE:take
        cursor.execute('SELECT id, stock FROM products WHERE id = %s', (id,))
        product = cursor.fetchone()
        db.commit()
    return product


def failing(id):
    """Says that it went well, but its transaction was rolled back."""
    with connect() as db, db.cursor() as cursor:
        cursor.execute('UPDATE products SET stock = stock - 1 WHERE id = %s', (id,))  # WRITE:failing
        db.rollback()
    return {'ok': True}
