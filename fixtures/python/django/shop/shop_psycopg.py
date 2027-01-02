import time

from django.db import connection, transaction
from django.db.models import F

from .models import Product, User


def me():
    return User.objects.values('id', 'name', 'coins').get(id='u1')  # READ:me


def buy():
    """Loses what somebody else wrote while it waits."""
    user = User.objects.get(id='u1')  # READ:buy
    print('Buy has read', flush=True)
    time.sleep(3)
    user.coins -= 30
    user.save(update_fields=['coins'])  # WRITE:buy
    return {'coins': user.coins}


def daily():
    with connection.cursor() as cursor:
        cursor.execute("UPDATE users SET coins = coins + 100 WHERE id = 'u1' RETURNING coins")  # WRITE:daily
        coins, = cursor.fetchone()
    return {'coins': coins}


def products():
    return list(Product.objects.order_by('id').values('id', 'name', 'price', 'stock'))  # READ:products


def take(id):
    with connection.cursor() as cursor:
        cursor.execute('UPDATE products SET stock = stock - 1 WHERE id = %s RETURNING stock', [id])  # WRITE:take
        stock, = cursor.fetchone()
    return {'id': id, 'stock': stock}


def failing(id):
    """Says that it went well, but its transaction was rolled back."""
    with transaction.atomic():
        Product.objects.filter(id=id).update(stock=F('stock') - 1)  # WRITE:failing
        transaction.set_rollback(True)
    return {'ok': True}
